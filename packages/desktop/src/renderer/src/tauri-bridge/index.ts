// Tauri bridge shim.
//
// Re-creates the exact `window.*` surface the Electron preload used to expose
// (`electron`, `fileUtils`, `path`, `process`, `commandExists`, `i18nUtils`,
// `ripgrep`, `uploader`, `fonts`, `rgPath`) but backed by Tauri `invoke` and
// the Tauri plugin APIs instead of Node + ipcRenderer. Keeping the signatures
// identical means the Vue renderer and muya run unchanged.
//
// `installTauriBridge()` MUST be awaited before the Vue app mounts: it performs
// the one-shot boot-info handshake that the old synchronous
// `ipcRenderer.sendSync('mt::boot-info')` provided.
//
// Scope note (phase 1): only the fs/shell/clipboard/paths/cmd/window/boot and
// PicGo upload channels are wired to real Rust commands. App-lifecycle, menu,
// watcher, ripgrep, fonts and updater channels are stubbed to degrade
// gracefully (warn + resolve) until their Rust handlers land.

import { invoke } from '@tauri-apps/api/core'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { writeText, readText } from '@tauri-apps/plugin-clipboard-manager'
import { openUrl, openPath, revealItemInDir } from '@tauri-apps/plugin-opener'
import pathe from 'pathe'

import type { BootInfo } from '@shared/types/ipc'
import { saveDocument, saveAndCloseTabs, type UnsavedFile } from './save'
import {
  initPreferenceStores,
  sendStoredPreferences,
  getStoredPreference,
  pickFolderPreference,
  sendStoredUserData,
  announcePreferences,
  announceUserData,
  setStoredPreferences,
  setStoredUserData
} from './preferences'
import { exportDocument, printDocument, type ExportPayload } from './export'
import { askForImagePath, moveOpenFileTo, renameOpenFile } from './files'
import { hydrateImageAccessFiles, imagePreviewSrc } from './image-access'
import { askForImageAutoPath } from './image-path'
import { pickPicgoCorePath, picgoCoreProbe, picgoCoreSessionStatus, picgoCoreTestUpload, picgoStatus, picgoTestUpload, uploadImage } from './upload'
import { askForImportFile, canImportWithPandoc, importWithPandoc } from './import'
import { getPrefKeybindings, sendKeybindings } from './keybindings'
import {
  installContextMenuStyles,
  popupContextMenu as showContextMenu
} from './context-menu'
import { handleDiskChange, trackOpenFile, untrackOpenFile } from './open-files'
import { loadMarkdownFile, type LoadedMarkdown } from './markdown-file'
import { runDocumentOperation } from './document-operations'
import { askForOpenProject, loadProjectTree } from './project'
import {
  initSessionStore,
  writeSessionSnapshot
} from './session'
import { broadcastLanguage, openSettingsWindow, sendCurrentLanguage } from './settings'
import { installTabShortcuts } from './shortcuts'
import { abandonCloseRequest, closeWindow, closeWindowConfirm, installCloseGuard, requestClose } from './window'
import { installFileDrop, installWindowEvents } from './window-events'
import { resolveInitialTheme } from './theme'
import { setLanguage, t } from '@/i18n'

// WebView2 refuses `file:` images from an HTTP document origin. Muya resolves
// local Markdown image paths to `file:` URLs for display; route authorized
// ones through the `foliraimg` custom protocol while leaving Markdown intact.
const installLocalImageResolver = (): void => {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return
  ;(window as unknown as {
    __FOLIRA_RESOLVE_IMAGE_SRC__?: (src: string) => string
  }).__FOLIRA_RESOLVE_IMAGE_SRC__ = (src: string): string => {
    try {
      const withoutScheme = src.replace(/^file:\/\//i, '')
      const decoded = decodeURIComponent(withoutScheme)
      const path = /^\/[A-Za-z]:\//.test(decoded) ? decoded.slice(1) : decoded
      // Only paths inside the current document/project, the configured image
      // folder, app data, or an explicit file selection are previewable. The
      // Rust protocol validates the same allowlist again before serving bytes.
      return imagePreviewSrc(path) ?? src
    } catch {
      return src
    }
  }
}
installLocalImageResolver()

// -----------------------------------------------------------------------------
// Invoke-channel → Rust command routing
// -----------------------------------------------------------------------------

type ArgMapper = (args: unknown[]) => Record<string, unknown>

interface CommandRoute {
  cmd: string
  map: ArgMapper
}

// Positional IPC args → named Tauri command args. Tauri converts these camelCase
// keys to the snake_case parameters declared in src-tauri/src/commands/*.
const INVOKE_ROUTES: Record<string, CommandRoute> = {
  'mt::fs::is-file': { cmd: 'is_file', map: ([path]) => ({ path }) },
  'mt::fs::is-directory': { cmd: 'is_directory', map: ([path]) => ({ path }) },
  'mt::fs::path-exists': { cmd: 'path_exists', map: ([path]) => ({ path }) },
  'mt::fs::is-executable': { cmd: 'is_executable', map: ([path]) => ({ path }) },
  'mt::fs::read-file': { cmd: 'read_file', map: ([path, encoding]) => ({ path, encoding }) },
  'mt::fs::write-file': { cmd: 'write_file', map: ([path, data]) => ({ path, data }) },
  'mt::fs::output-file': { cmd: 'output_file', map: ([path, data]) => ({ path, data }) },
  'mt::fs::ensure-dir': { cmd: 'ensure_dir', map: ([path]) => ({ path }) },
  'mt::fs::empty-dir': { cmd: 'empty_dir', map: ([path]) => ({ path }) },
  'mt::fs::copy': { cmd: 'copy_path', map: ([src, dest]) => ({ src, dest }) },
  'mt::fs::move': { cmd: 'move_path', map: ([src, dest]) => ({ src, dest }) },
  'mt::fs::unlink': { cmd: 'unlink', map: ([path]) => ({ path }) },
  'mt::fs::readdir': { cmd: 'readdir', map: ([path]) => ({ path }) },
  'mt::fs::stat': { cmd: 'stat', map: ([path]) => ({ path }) },
  'mt::paths::is-image': { cmd: 'is_image', map: ([path]) => ({ path }) },
  'mt::paths::is-same-sync': { cmd: 'is_same_path', map: ([a, b]) => ({ a, b }) },
  'mt::cmd::exists': { cmd: 'command_exists', map: ([name]) => ({ name }) },
  'mt::fs-trash-item': { cmd: 'trash_item', map: ([path]) => ({ path }) }
}

// Invoke channels the bridge answers itself rather than routing to Rust.
const LOCAL_INVOKES: Record<string, (args: unknown[]) => Promise<unknown>> = {
  'mt::ask-for-image-path': () => askForImagePath(),
  // Kept as a channel for compatibility, but the renderer now calls the
  // session module directly. Either way the bridge is what persists it.
  'update-buffer-state': async([snapshot]) => writeSessionSnapshot(snapshot),
  // The settings window destructures this reply as it mounts, so leaving it to
  // the unhandled-channel path — which resolves `undefined` — threw into a
  // `.catch` that only logs, and the Keybindings page came up empty.
  'mt::keybinding-get-pref-keybindings': async() => getPrefKeybindings(bootPlatform)
}

const routedInvoke = async(channel: string, args: unknown[]): Promise<unknown> => {
  const local = LOCAL_INVOKES[channel]
  if (local) {
    return local(args)
  }
  const route = INVOKE_ROUTES[channel]
  if (route) {
    if (channel === 'mt::fs::move') return runDocumentOperation(() => invoke(route.cmd, route.map(args)))
    return invoke(route.cmd, route.map(args))
  }
  // Not yet migrated (menu/app/updater/…). Resolve instead of throwing so the
  // UI keeps rendering while later phases fill these in.
  console.warn(`[tauri-bridge] unhandled invoke channel: ${channel}`)
  return undefined
}

// -----------------------------------------------------------------------------
// Window control (mt::win::*) via the Tauri window API
// -----------------------------------------------------------------------------

const win = () => getCurrentWindow()

// Fire-and-forget helper. The window/clipboard ops below are best-effort and
// have no caller waiting on them; swallow rejections so a failed native call
// can't surface as an unhandled promise rejection.
const fire = (op: Promise<unknown>): void => {
  op.catch((err) => console.warn('[tauri-bridge]', err))
}

/**
 * Read a document off disk and hand it to the renderer's `mt::open-new-tab`
 * listener. Under Electron the main process did this and pushed the result over
 * IPC; here the bridge plays that role so a click in the file tree / recent list
 * lands as another tab in the same window rather than opening a second window.
 */
/**
 * Tell the user a file could not be read.
 *
 * Upstream's main process raised these through `mt::show-notification`; with no
 * main process the bridge does. Only for an open the user asked for — the
 * watcher's own read failure stays quiet on purpose, because a file removed
 * between the change event and the read is the ordinary case and its unlink
 * event is already on the way.
 */
const notifyUnreadable = (pathname: string, reason: unknown): void => {
  const msg = reason instanceof Error ? reason.message : String(reason)
  console.warn(`[tauri-bridge] cannot read ${pathname}:`, msg)
  dispatchLocal('mt::show-notification', [
    {
      title: t('notifications.fileReadFailedTitle'),
      type: 'error',
      message: t('notifications.fileReadFailedMessage', { path: pathname, msg })
    }
  ])
}

export interface OpenFileAsTabOptions {
  /** Select the new tab immediately. Restore opens tabs in the background. */
  selected?: boolean
  /** Let a batch caller aggregate the failure instead of notifying per file. */
  silent?: boolean
}

/**
 * Read a document with the normal markdown loader and hand it to the tab
 * listener. Restore uses this too, so encoding, line endings and the file
 * watcher behave exactly as they do for a file opened from the sidebar.
 */
export const openFileAsTab = async(
  pathname: string,
  options: unknown,
  { selected = true, silent = false }: OpenFileAsTabOptions = {}
): Promise<boolean> => {
  if (!pathname) return false
  let document: LoadedMarkdown
  try {
    document = await loadMarkdownFile(pathname, bootPlatform)
  } catch (err) {
    // Gone, unreadable, or not permitted. A normal click says so; a startup
    // batch gathers the same failures and reports them once.
    if (!silent) notifyUnreadable(pathname, err)
    return false
  }
  trackOpenFile(pathname)
  // The whole document, not just its text: the encoding and line ending travel
  // with it onto the tab, where the save path reads them back.
  dispatchLocal('mt::open-new-tab', [document, options ?? {}, selected])
  return true
}

const handleFormatLinkClick = async(payload: unknown): Promise<void> => {
  const { data, dirname } = (payload ?? {}) as {
    data?: { href?: string; text?: string }
    dirname?: string
  }
  const rawUrl = data?.href || data?.text
  if (!rawUrl) return

  const urlCandidate = rawUrl.replace(/^<(.+)>$/, '$1')
  if (urlCandidate === rawUrl && /\s/.test(rawUrl)) {
    dispatchLocal('mt::show-notification', [{
      title: t('notifications.fileReadFailedTitle'),
      type: 'error',
      message: t('notifications.pathFailedMessage', {
        path: rawUrl,
        msg: t('notifications.fileReadFailedTitle')
      })
    }])
    return
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(urlCandidate)) {
    await openUrl(urlCandidate)
    return
  }

  const pathname = dirname && !pathe.isAbsolute(urlCandidate)
    ? pathe.join(dirname, urlCandidate)
    : urlCandidate
  const normalized = pathe.normalize(decodeURIComponent(pathname))
  if (hasMarkdownExtension(normalized)) {
    await openFileAsTab(normalized, {})
  } else {
    const executableSafeName = pathe.basename(normalized).replace(/[. ]+$/g, '')
    const extension = pathe.extname(executableSafeName).slice(1).toLowerCase()
    if (DANGEROUS_LINK_EXTENSIONS.has(extension)) {
      dispatchLocal('mt::show-notification', [{
        title: t('dialog.unsafeFileTitle'),
        type: 'error',
        message: t('dialog.unsafeFileMessage')
      }])
      return
    }
    await openPath(normalized)
  }
}

/** Prompt for a markdown file and open it as another tab in this window. */
const askForOpenFile = async(): Promise<void> => {
  const selected = await invoke<string | null>('pick_markdown_file')
  if (typeof selected === 'string') await openFileAsTab(selected, {})
}

/** Flip a boolean preference and let every window hear about it. */
const toggleBooleanPreference = async(key: string): Promise<void> => {
  const current = await getStoredPreference(key)
  const next = !current
  const at = await setStoredPreferences({ [key]: next })
  // Global, not local: a toggle from the editor's menu has to reach an open
  // settings window too, or its checkbox goes on showing the old value.
  announcePreferences({ [key]: next }, at)
}

/**
 * Scale the whole page, the way `webFrame.setZoomFactor` used to.
 *
 * Zoom is a preference, so a rejection here would otherwise leave the stored
 * value and the visible size disagreeing with nothing said about it.
 */
const setWebviewZoom = (factor: number): void => {
  if (!Number.isFinite(factor) || factor <= 0) return
  getCurrentWebview()
    .setZoom(factor)
    .catch((err) => console.warn('[tauri-bridge] cannot set zoom:', err))
}

// Boot values `handleSend` needs long after the handshake has run. `handleSend`
// is module-scoped and cannot take them as arguments without threading them
// through every call site.
let bootUserData = ''
let bootLocale = 'en'
let bootPlatform = 'linux'

/** Positional `mt::response-file-save(-as)` args → the `UnsavedFile` save.ts takes. */
const unsavedFileFromArgs = (args: unknown[]): UnsavedFile => ({
  id: String(args[0] ?? ''),
  filename: String(args[1] ?? ''),
  pathname: (args[2] as string) || undefined,
  markdown: String(args[3] ?? ''),
  options: args[4] as UnsavedFile['options'],
  defaultPath: (args[5] as string) || undefined
})

const handleSend = (channel: string, args: unknown[]): void => {
  switch (channel) {
    case 'mt::open-file':
      fire(openFileAsTab(String(args[0] ?? ''), args[1]))
      return
    // Quick Open sends the path along with the window it came from; there is
    // one window, so the id is dropped. Upstream consults
    // `openFilesInNewWindow` here and may spawn a second window — deliberately
    // not done: files open as tabs in this window, never as another one.
    case 'mt::open-file-by-window-id':
      fire(openFileAsTab(String(args[1] ?? ''), {}))
      return
    case 'mt::response-file-save':
      fire(saveDocument(unsavedFileFromArgs(args), dispatchLocal))
      return
    case 'mt::response-file-save-as':
      fire(saveDocument(unsavedFileFromArgs(args), dispatchLocal, true))
      return
    case 'mt::save-tabs':
      fire(
        Promise.all(
          ((args[0] as UnsavedFile[]) ?? []).map((file) => saveDocument(file, dispatchLocal))
        )
      )
      return
    case 'mt::save-and-close-tabs':
      fire(saveAndCloseTabs((args[0] as UnsavedFile[]) ?? [], dispatchLocal))
      return
    case 'mt::ask-for-user-preference':
      fire(sendStoredPreferences(dispatchLocal))
      return
    case 'mt::ask-for-user-data':
      fire(sendStoredUserData(dispatchLocal))
      return
    case 'mt::set-user-preference': {
      const patch = args[0] as Record<string, unknown> | undefined
      // Language is changed in the settings window but has to reach the editor.
      if (typeof patch?.language === 'string') broadcastLanguage(patch.language)
      fire(setStoredPreferences(patch).then((at) => announcePreferences(patch, at)))
      return
    }
    case 'mt::open-setting-window':
      fire(openSettingsWindow((args[0] as string) ?? null, bootUserData))
      return
    case 'mt::ask-for-image-auto-path':
      fire(askForImageAutoPath(args[0], dispatchLocal))
      return
    case 'mt::request-keybindings':
      sendKeybindings(dispatchLocal, bootPlatform)
      return
    case 'mt::get-current-language':
      fire(sendCurrentLanguage(dispatchLocal, bootLocale))
      return
    case 'mt::handle-renderer-error':
      // The main process wrote these to its log file; there is no such log
      // here, so the WebView console is where they go.
      console.error('[renderer]', ...args)
      return
    case 'mt::set-user-data':
      // `dataCenter.json` has its own cache in every window, so the change is
      // announced on its own channel instead of borrowing the preference one.
      fire(
        setStoredUserData(args[0]).then((at) =>
          announceUserData(args[0] as Record<string, unknown> | undefined, at)
        )
      )
      return
    case 'mt::app-try-quit':
      // One window per process here, so quitting and closing are the same
      // handshake: ask the renderer, then honour its answer.
      requestClose(dispatchLocal)
      return
    case 'mt::close-window':
      fire(closeWindow())
      return
    case 'mt::close-window-abort':
      // The editor could not work out what to ask about; drop the pending
      // question so the next close request asks again instead of being vetoed.
      abandonCloseRequest()
      return
    case 'mt::close-window-confirm':
      fire(closeWindowConfirm((args[0] as UnsavedFile[]) ?? [], dispatchLocal))
      return
    case 'mt::ask-for-open-project-in-sidebar':
    case 'mt::cmd-open-folder':
      fire(askForOpenProject(dispatchLocal))
      return
    case 'mt::cmd-import-file':
      fire(askForImportFile(dispatchLocal))
      return
    case 'mt::cmd-open-file':
      fire(askForOpenFile())
      return
    case 'mt::cmd-toggle-autosave':
      fire(toggleBooleanPreference('autoSave'))
      return
    case 'mt::cmd-close-window':
      requestClose(dispatchLocal)
      return
    case 'mt::cmd-new-editor-window':
      // This build is deliberately one window with many tabs, so "New Window"
      // gives a new tab. Opening a second window would contradict the whole
      // point of the single-instance handler.
      dispatchLocal('mt::open-new-tab', [null, {}, true])
      return
    case 'mt::rename':
      fire(renameOpenFile(args[0] as Parameters<typeof renameOpenFile>[0], dispatchLocal))
      return
    case 'mt::response-export':
      fire(exportDocument(args[0] as ExportPayload, dispatchLocal))
      return
    case 'mt::response-print':
      printDocument(dispatchLocal)
      return
    case 'mt::response-file-move-to':
      fire(moveOpenFileTo(args[0] as Parameters<typeof moveOpenFileTo>[0], dispatchLocal))
      return
    case 'mt::ask-for-modify-image-folder-path':
      fire(pickFolderPreference('imageFolderPath', dispatchLocal, args[0] as string | undefined))
      return
    case 'mt::select-default-directory-to-open':
      fire(pickFolderPreference('defaultDirectoryToOpen', dispatchLocal))
      return
    case 'mt::window-toggle-always-on-top':
      fire(win().isAlwaysOnTop().then((on) => win().setAlwaysOnTop(!on)))
      return
    case 'mt::window::drop':
      // Dropped paths arrive through the window's own drag-drop event (see
      // window-events.ts); the DOM drop event in a WebView carries no paths.
      return
    case 'mt::window-tab-closed':
      untrackOpenFile(args[0] as string)
      return
    case 'mt::window-initialized':
      // Main-process bookkeeping (window registry, file watchers) with no
      // counterpart here yet. Intentionally dropped, not missing.
      return
    case 'mt::editor-selection-changed':
    case 'mt::update-format-menu':
    case 'mt::update-line-ending-menu':
    case 'mt::update-sidebar-menu':
    case 'mt::view-layout-changed':
    case 'mt::set-editor-format-menus-enabled':
      // Menu state: Electron pushed these so the native menu could tick the
      // active format, line ending and layout. The Tauri menu does not reflect
      // state yet, so there is nothing to update — and `editor-selection-changed`
      // fires on every cursor move, so warning here would flood the console and
      // cost real time on a large document.
      return
    case 'mt::format-link-click':
      fire(handleFormatLinkClick(args[0]))
      return
    case 'mt::win::minimize':
      fire(win().minimize())
      return
    case 'mt::win::maximize':
      fire(win().maximize())
      return
    case 'mt::win::unmaximize':
      fire(win().unmaximize())
      return
    case 'mt::win::toggle-maximize':
      fire(win().toggleMaximize())
      return
    case 'mt::win::close':
      fire(win().close())
      return
    case 'mt::win::set-fullscreen':
      fire(win().setFullscreen(Boolean(args[0])))
      return
    case 'mt::win::toggle-fullscreen':
      fire(win().isFullscreen().then((f) => win().setFullscreen(!f)))
      return
    case 'mt::clipboard::write-text':
      fire(writeText(String(args[0] ?? '')))
      return
    case 'mt::shell::show-item':
      fire(revealItemInDir(String(args[0] ?? '')))
      return
    default:
      // Fire-and-forget app-lifecycle channels not yet migrated.
      console.warn(`[tauri-bridge] unhandled send channel: ${channel}`)
  }
}

// -----------------------------------------------------------------------------
// Push events (main → renderer). Bridged onto the Tauri event bus so future
// Rust `emit`s reach the same `.on(...)` call sites.
// -----------------------------------------------------------------------------

type Listener = (event: unknown, ...args: unknown[]) => void

// Channels the bridge itself drives, in place of the Electron main process
// (`mt::open-file` → `mt::open-new-tab`, …). Listeners register here as well as
// on the Tauri bus so a Rust `emit` and a bridge-side `dispatchLocal` are
// indistinguishable to the renderer.
const localListeners = new Map<string, Set<Listener>>()
const listenerDisposers = new Map<string, Set<() => void>>()

const dispatchLocal = (channel: string, args: unknown[]): number => {
  const listeners = localListeners.get(channel)
  if (!listeners) return 0
  // Copy first: a `once` listener removes itself from the live set.
  let delivered = 0
  for (const listener of [...listeners]) {
    listener({}, ...args)
    delivered += 1
  }
  return delivered
}

const registerEvent = (channel: string, listener: Listener, once: boolean): (() => void) => {
  let unlisten: UnlistenFn | undefined
  let disposed = false

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    localListeners.get(channel)?.delete(local)
    if (localListeners.get(channel)?.size === 0) localListeners.delete(channel)
    listenerDisposers.get(channel)?.delete(dispose)
    if (listenerDisposers.get(channel)?.size === 0) listenerDisposers.delete(channel)
    if (unlisten) unlisten()
  }

  const local: Listener = (event, ...args) => {
    listener(event, ...args)
    if (once) dispose()
  }
  const forChannel = localListeners.get(channel) ?? new Set<Listener>()
  forChannel.add(local)
  localListeners.set(channel, forChannel)
  const disposers = listenerDisposers.get(channel) ?? new Set<() => void>()
  disposers.add(dispose)
  listenerDisposers.set(channel, disposers)

  fire(
    listen(channel, (evt) => {
      const payload = evt.payload
      const args = Array.isArray(payload) ? payload : [payload]
      listener({}, ...args)
      if (once) dispose()
    }).then((fn) => {
      unlisten = fn
      if (disposed) fn()
    })
  )
  return dispose
}

const buildIpcWrapper = () => ({
  send: (channel: string, ...args: unknown[]) => handleSend(channel, args),
  sendSync: (channel: string, ..._args: unknown[]): unknown => {
    // Tauri has no synchronous invoke. The only sync caller is the
    // case-insensitive path fallback, which the shim already narrowed to a rare
    // branch; return false rather than block. boot-info is handled up front.
    if (channel === 'mt::paths::is-same-sync') return false
    console.warn(`[tauri-bridge] sendSync not supported for ${channel}`)
    return undefined
  },
  invoke: (channel: string, ...args: unknown[]) => routedInvoke(channel, args),
  on: (channel: string, listener: Listener) => registerEvent(channel, listener, false),
  once: (channel: string, listener: Listener) => registerEvent(channel, listener, true),
  removeAllListeners: (channel?: string) => {
    if (channel == null) {
      for (const disposers of [...listenerDisposers.values()]) {
        for (const dispose of [...disposers]) dispose()
      }
      return
    }
    for (const dispose of [...(listenerDisposers.get(channel) ?? [])]) dispose()
  }
})

// -----------------------------------------------------------------------------
// Pure path helpers (identical to the old preload implementations)
// -----------------------------------------------------------------------------

const MARKDOWN_EXTENSIONS = [
  'markdown',
  'mdown',
  'mkdn',
  'md',
  'mkd',
  'mdwn',
  'mdtxt',
  'mdtext',
  'mdx',
  'text',
  'txt'
] as const

const DANGEROUS_LINK_EXTENSIONS = new Set([
  'app',
  'appimage',
  'bat',
  'cmd',
  'com',
  'command',
  'cpl',
  'desktop',
  'exe',
  'gadget',
  'hta',
  'inf',
  'jar',
  'js',
  'jse',
  'jnlp',
  'lnk',
  'msc',
  'msi',
  'msp',
  'ps1',
  'ps1xml',
  'ps2',
  'ps2xml',
  'psc1',
  'psc2',
  'psd1',
  'psm1',
  'reg',
  'run',
  'scf',
  'scr',
  'sh',
  'vbe',
  'vbs',
  'wsc',
  'wsf',
  'wsh',
  'ws'
])

const hasMarkdownExtension = (filename: string): boolean => {
  if (!filename || typeof filename !== 'string') return false
  return MARKDOWN_EXTENSIONS.some((ext) => filename.toLowerCase().endsWith(`.${ext}`))
}

const isChildOfDirectory = (dir: string, child: string): boolean => {
  if (!dir || !child) return false
  const relative = pathe.relative(dir, child)
  return !!relative && !relative.startsWith('..') && !pathe.isAbsolute(relative)
}

const isSamePathSync = (pathA: string, pathB: string, isNormalized = false): boolean => {
  if (!pathA || !pathB) return false
  const a = isNormalized ? pathA : pathe.normalize(pathA)
  const b = isNormalized ? pathB : pathe.normalize(pathB)
  if (a.length !== b.length) return false
  if (a === b) return true
  // Case-insensitive filesystems: the async command exists, but this call site
  // needs a boolean now. Fall back to a case-insensitive compare in JS.
  return a.toLowerCase() === b.toLowerCase()
}

// -----------------------------------------------------------------------------
// Bridge installation
// -----------------------------------------------------------------------------

const buildGlobals = (boot: BootInfo, ipc: ReturnType<typeof buildIpcWrapper>) => {
  const electron = {
    ipcRenderer: ipc,
    shell: {
      openExternal: (url: string) => openUrl(url),
      showItemInFolder: (fullPath: string) => revealItemInDir(fullPath),
      openPath: (fullPath: string) => openPath(fullPath)
    },
    clipboard: {
      writeText: (text: string) => writeText(text),
      readText: () => readText(),
      guessFilePath: async() => null
    },
    webFrame: {
      setZoomFactor: (factor: number) => setWebviewZoom(factor),
      // Electron's zoom *level* is logarithmic — factor = 1.2^level — while
      // Tauri takes the factor directly.
      setZoomLevel: (level: number) => setWebviewZoom(1.2 ** level)
    },
    webUtils: {
      // Tauri exposes dropped-file paths via the drag-drop event, not File objs.
      getPathForFile: (_file: File) => ''
    },
    process: {
      platform: boot.platform,
      arch: boot.arch,
      versions: boot.versions || {},
      env: boot.env || {},
      resourcesPath: boot.paths?.resources,
      cwd: boot.paths?.cwd
    },
    paths: boot.paths || {},
    isUpdatable: !!boot.isUpdatable,
    windowControl: {
      minimize: () => handleSend('mt::win::minimize', []),
      maximize: () => handleSend('mt::win::maximize', []),
      unmaximize: () => handleSend('mt::win::unmaximize', []),
      toggleMaximize: () => handleSend('mt::win::toggle-maximize', []),
      close: () => handleSend('mt::win::close', []),
      setFullScreen: (flag: boolean) => handleSend('mt::win::set-fullscreen', [flag]),
      toggleFullScreen: () => handleSend('mt::win::toggle-fullscreen', []),
      isMaximized: () => win().isMaximized(),
      isFullScreen: () => win().isFullscreen(),
      // The application menu is a native Tauri menu set on the window (see
      // src-tauri/src/menu), plus the custom bar for frameless platforms.
      popupMenu: (template: unknown, position: unknown) =>
        showContextMenu(template, position, dispatchLocal),
      // The frameless title bar shows the menu itself; there is nothing to pop.
      popupApplicationMenu: () => {}
    }
  }

  const fileUtils = {
    isFile: (p: string) => routedInvoke('mt::fs::is-file', [p]),
    isDirectory: (p: string) => routedInvoke('mt::fs::is-directory', [p]),
    emptyDir: (p: string) => routedInvoke('mt::fs::empty-dir', [p]),
    copy: (src: string, dest: string) => routedInvoke('mt::fs::copy', [src, dest]),
    ensureDir: (p: string) => routedInvoke('mt::fs::ensure-dir', [p]),
    outputFile: (p: string, data: string | Uint8Array) =>
      routedInvoke('mt::fs::output-file', [p, data]),
    move: (src: string, dest: string) => routedInvoke('mt::fs::move', [src, dest]),
    stat: (p: string) => routedInvoke('mt::fs::stat', [p]),
    writeFile: (p: string, data: string | Uint8Array) => routedInvoke('mt::fs::write-file', [p, data]),
    readFile: (p: string, encoding?: string) => routedInvoke('mt::fs::read-file', [p, encoding]),
    pathExists: (p: string) => routedInvoke('mt::fs::path-exists', [p]),
    unlink: (p: string) => routedInvoke('mt::fs::unlink', [p]),
    readdir: (p: string) => routedInvoke('mt::fs::readdir', [p]),
    isExecutable: (p: string) => routedInvoke('mt::fs::is-executable', [p]),
    isChildOfDirectory,
    hasMarkdownExtension,
    isSamePathSync,
    isImageFile: (p: string) => routedInvoke('mt::paths::is-image', [p]),
    copyImageAttachment: (src: string, directory: string) =>
      invoke<string>('copy_image_attachment', { src, directory }),
    MARKDOWN_INCLUSIONS: boot.MARKDOWN_INCLUSIONS || []
  }

  const path = {
    basename: (...a: Parameters<typeof pathe.basename>) => pathe.basename(...a),
    dirname: (...a: Parameters<typeof pathe.dirname>) => pathe.dirname(...a),
    extname: (...a: Parameters<typeof pathe.extname>) => pathe.extname(...a),
    join: (...a: string[]) => pathe.join(...a),
    resolve: (...a: string[]) => pathe.resolve(...a),
    relative: (...a: Parameters<typeof pathe.relative>) => pathe.relative(...a),
    isAbsolute: (...a: Parameters<typeof pathe.isAbsolute>) => pathe.isAbsolute(...a),
    normalize: (...a: Parameters<typeof pathe.normalize>) => pathe.normalize(...a),
    parse: (...a: Parameters<typeof pathe.parse>) => pathe.parse(...a),
    format: (...a: Parameters<typeof pathe.format>) => pathe.format(...a),
    sep: pathe.sep,
    delimiter: pathe.delimiter
  }

  const processShim = {
    platform: boot.platform,
    arch: boot.arch,
    versions: boot.versions || {},
    env: boot.env || {},
    resourcesPath: boot.paths?.resources,
    cwd: () => boot.paths?.cwd,
    nextTick: (fn: (...a: unknown[]) => void, ...a: unknown[]) =>
      Promise.resolve().then(() => fn(...a))
  }

  return { electron, fileUtils, path, processShim, boot }
}

// Search results stream back on the same `mt::rg::*` events the Electron
// bridge used, each carrying the `searchId` the caller filters on, so
// `renderer/src/node/ripgrepSearcher.ts` is unchanged.
const buildRipgrep = () => {
  type Handler = (payload: unknown) => void
  const subscribe = (channel: string) => (handler: Handler) =>
    registerEvent(channel, (_event, payload) => handler(payload), false)

  return {
    start: (req: unknown) => invoke('rg_start', { req }),
    cancel: (searchId: string) => {
      fire(invoke('rg_cancel', { searchId }))
    },
    onMatch: subscribe('mt::rg::match'),
    onProgress: subscribe('mt::rg::progress'),
    onDone: subscribe('mt::rg::done'),
    onError: subscribe('mt::rg::error'),
    onCancelled: subscribe('mt::rg::cancelled')
  }
}

// Channels that still need a Rust home; stubbed so imports resolve and the app
// boots.
const stubbedExtras = () => ({
  commandExists: { exists: (name: string) => routedInvoke('mt::cmd::exists', [name]) },
  i18nUtils: {
    loadTranslations: (language: string) =>
      invoke('load_locale', { lang: language }).then((v) => (v as Record<string, unknown>) ?? {})
  },
  ripgrep: buildRipgrep(),
  // PicGo's local server and the PicGo-Core command line are the two uploaders
  // the Tauri build implements. `upload.ts` normalizes the renderer payload into
  // the request the Rust commands take, routes it to the uploader the task
  // snapshotted, and turns their `{code, detail}` failures into the message the
  // editor shows. The retired CLI-script uploader is refused there with a
  // localized reason rather than resolving with a value the caller would insert
  // as an image path.
  uploader: { uploadImage, picgoStatus, picgoTestUpload, pickPicgoCorePath, picgoCoreProbe, picgoCoreSessionStatus, picgoCoreTestUpload },
  // Empty, not stubbed-and-forgotten: a WebView cannot enumerate installed
  // fonts, and deriving family names from font *filenames* would produce names
  // that do not exist ("msyh.ttc" is Microsoft YaHei). The picker falls back to
  // the bundled families and stays a free-text field, so a font can still be
  // named — it just cannot be offered.
  fonts: { list: async() => [] as string[] }
})

let installed = false

/**
 * The Electron main process opened editor windows at `index.html?type=editor&
 * wid=1&udp=<userData>&…`; `bootstrap.ts` parses those query args and throws on
 * a missing `wid` (and the router only routes to /editor when `type=editor`).
 * The Tauri window loads `index.html` bare, so reconstruct the minimum args from
 * boot-info before `bootstrapRenderer()` runs. Preserves any real query string.
 */
function synthesizeEditorUrlArgs(boot: BootInfo): void {
  const params = new URLSearchParams(window.location.search)
  if (params.get('type')) return
  params.set('type', 'editor')
  params.set('wid', '1')
  params.set('udp', boot.paths?.userData || '/tmp')
  // Honor the saved theme on first paint; the preferences file cannot be read
  // before this frame.
  params.set('th', resolveInitialTheme())
  params.set('debug', '0')
  params.set('hsb', '0')
  params.set('tbs', 'custom')
  const search = params.toString()
  window.history.replaceState(null, '', `${window.location.pathname}?${search}${window.location.hash}`)
}

function applyGlobals(boot: BootInfo): void {
  bootUserData = boot.paths?.userData ?? ''
  bootLocale = boot.locale || 'en'
  bootPlatform = boot.platform
  const ipc = buildIpcWrapper()
  const { electron, fileUtils, path, processShim } = buildGlobals(boot, ipc)
  const extras = stubbedExtras()

  const w = window as unknown as Record<string, unknown>
  w.electron = electron
  w.process = processShim
  w.rgPath = boot.paths?.ripgrepBinary || ''
  w.fileUtils = fileUtils
  w.path = path
  w.commandExists = extras.commandExists
  w.i18nUtils = extras.i18nUtils
  w.ripgrep = extras.ripgrep
  w.uploader = extras.uploader
  w.fonts = extras.fonts
  // Consumed after the editor has installed its listeners, so opening a large
  // CLI/associated file cannot block the first usable frame.
  w.__MT_INITIAL_PATHS__ = boot.initialPaths ?? []
  w.__MT_RESTORE_SESSION__ = boot.restoreSession === true
}

/**
 * Synchronous boot defaults used before the async `boot_info` handshake
 * resolves. The only value read at module-init time is `window.path.sep`
 * (config.ts), which comes from bundled `pathe` and is correct regardless — the
 * rest (real userData path, platform) is refined by `installTauriBridge()`.
 */
function defaultBoot(): BootInfo {
  const ua = navigator.userAgent
  const platform = /Win/i.test(ua) ? 'win32' : /Mac/i.test(ua) ? 'darwin' : 'linux'
  return {
    platform: platform as NodeJS.Platform,
    arch: 'x64',
    versions: {},
    env: {},
    paths: { resources: '', userData: '', cwd: '', ripgrepBinary: '' },
    isUpdatable: false,
    MARKDOWN_INCLUSIONS: [...MARKDOWN_EXTENSIONS]
  }
}

let syncInstalled = false

/**
 * Install the `window.*` bridge SYNCHRONOUSLY with default boot values. Must run
 * before any other renderer module executes its top-level code, because several
 * modules read preload-provided globals at import time (e.g.
 * `config.ts`'s `window.path.sep`). Under Electron the preload already provided
 * these, so this is Tauri-only and imported for its side effect by
 * `tauri-bridge/preload-sync`.
 */
export function installTauriBridgeSync(): void {
  if (syncInstalled || installed) return
  syncInstalled = true
  applyGlobals(defaultBoot())
}

/**
 * Refine the bridge with real boot-info (userData path, platform) and rebuild
 * the editor URL args before `bootstrapRenderer()` runs. Awaited once in
 * main.ts after the synchronous install.
 */
let imageAccessRestore: Promise<void> = Promise.resolve()

/** Resolves once native grants are hydrated; session restore waits on it. */
export const waitForImageAccessRestore = (): Promise<void> => imageAccessRestore

const announceImageAccessMismatch = (
  dispatch: (channel: string, args: unknown[]) => number
): void => {
  if ((window as unknown as { __FOLIRA_EDITOR_MOUNTED__?: boolean }).__FOLIRA_EDITOR_MOUNTED__) {
    dispatch('mt::show-notification', [{
      title: t('notifications.imageAccessReauthTitle'),
      type: 'warning',
      message: t('notifications.imageAccessReauthMessage')
    }])
    return
  }
  ;(window as unknown as { __FOLIRA_IMAGE_ACCESS_MISMATCH__?: boolean })
    .__FOLIRA_IMAGE_ACCESS_MISMATCH__ = true
}

export async function installTauriBridge(): Promise<void> {
  if (installed) return
  installed = true

  // Read before boot info: only the editor takes the files this launch was
  // started with, and the settings window must not consume them first.
  const windowType = new URLSearchParams(window.location.search).get('type') ?? 'editor'
  const boot = (await invoke('boot_info', { windowType })) as BootInfo
  synthesizeEditorUrlArgs(boot)
  applyGlobals(boot)
  initPreferenceStores(boot.paths?.userData ?? '')
  initSessionStore(boot.paths?.userData ?? '')
  // `synthesizeEditorUrlArgs` has already defaulted this to `editor` for the
  // main window; the settings window carries its own `type`.
  installCloseGuard(dispatchLocal, windowType)
  installContextMenuStyles()

  // Load the OS-language translations before the app mounts so the UI (menu bar,
  // dialogs, …) renders localized from the first paint. English is bundled.
  // Both windows need this, so it happens before the editor-only block below.
  if (boot.locale && boot.locale !== 'en') {
    await setLanguage(boot.locale)
  }

  // The rest belongs to the editor. The settings window shares this bundle, and
  // menu events reach every window, so installing them there too meant Ctrl+Tab
  // swallowed for no one, dropped files vanishing into a window with no tabs,
  // and — the expensive one — a second full project scan running alongside the
  // editor's whenever a folder was opened.
  if (windowType !== 'editor') return

  imageAccessRestore = (async() => {
    const accessReady = await invoke<boolean>('image_access_wait_ready')
      .then((ready) => ready !== false)
      .catch(() => false)
    if (accessReady) {
      await hydrateImageAccessFiles()
      const mismatch = await invoke<boolean>('image_access_startup_mismatch').catch(() => false)
      if (mismatch) announceImageAccessMismatch(dispatchLocal)
    } else {
      // Fail closed: hydrating an empty grant list would leave every restored
      // image broken, with no notice. Reuse the re-authorization warning.
      console.warn('[tauri-bridge] image access restore did not become ready')
      announceImageAccessMismatch(dispatchLocal)
    }
  })().catch(() => undefined)
  installTabShortcuts(dispatchLocal, boot.platform)
  installWindowEvents(dispatchLocal)
  registerEvent(
    'mt::file-changed-on-disk',
    (_event, payload) => fire(handleDiskChange(payload, dispatchLocal, bootPlatform)),
    false
  )
  installFileDrop(async(path, position) => {
    // Capture the active tab synchronously, before the async image-file check.
    // A tab switch during that check must not turn the drop into an insertion
    // in the newly active document.
    const dropTarget = (window as unknown as {
      __FOLIRA_GET_DROP_TARGET__?: () => { tabId: string | null; editor: unknown } | null
    }).__FOLIRA_GET_DROP_TARGET__?.() ?? null
    // Tauri reports the dropped path here, not on the DOM drop event, so this
    // is the only place an image dropped from Explorer can reach the editor.
    // The editor owns the insertion target; forward the path plus the physical
    // drop point so it can place the caret instead of reusing a stale cursor.
    if (await window.fileUtils.isImageFile(path)) {
      window.dispatchEvent(new CustomEvent('folira:image-drop', {
        detail: { path, position, dropTarget }
      }))
      return
    }
    // Dropping a .docx is an import, not an open; anything else is neither.
    if (hasMarkdownExtension(path)) {
      await openFileAsTab(path, {})
      return
    }
    if (canImportWithPandoc(path)) return importWithPandoc(path, dispatchLocal)
  })

  // Whoever announces an opened folder — the sidebar button or the native Open
  // Folder menu — the tree is filled in from here.
  registerEvent(
    'mt::open-directory',
    (_event, pathname) => fire(loadProjectTree(String(pathname), dispatchLocal)),
    false
  )
}

/** Normal project-tree scan, with failures returned instead of notified. */
export const loadProjectTreeForRestore = async(
  pathname: string,
  { silent = false, isCurrent }: { silent?: boolean; isCurrent?: () => boolean } = {}
): Promise<boolean> => loadProjectTree(pathname, dispatchLocal, { silent, isCurrent })

// Re-exported so existing `import { isTauri } from '@/tauri-bridge'` callers
// keep working; it lives in `@/util/isTauri` so a consumer that only needs the
// predicate does not have to pull in the bridge (and, through it, `@/i18n`).
export { isTauri } from '@/util/isTauri'
