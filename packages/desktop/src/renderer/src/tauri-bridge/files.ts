// File dialogs that used to live in the Electron main process: renaming or
// moving the file behind an open tab, and picking an image
// (src/main/menu/actions/file.ts, src/main/dataCenter/index.ts).
//
// `mt::fs-trash-item` needs no code here: it is a plain request/response and
// goes through the invoke routing table in ./index.ts.

import { invoke } from '@tauri-apps/api/core'
import { ask } from '@tauri-apps/plugin-dialog'
import pathe from 'pathe'

import { t } from '@/i18n'
import { allowImageFile } from './image-access'
import { trackOpenFile, untrackOpenFile } from './open-files'
import { notifyFailure, pathAndReason } from './notify'
import type { DispatchLocal } from './save'
import { runDocumentOperation } from './document-operations'
import { getActivePinia } from 'pinia'

const stillOpen = (id: string, pathname: string) => {
  const state = getActivePinia()?.state.value.editor
  return !state || state.tabs.some((tab: { id: string; pathname: string }) =>
    tab.id === id && tab.pathname === pathname)
}

// Mirrors `common/filesystem/paths`, which cannot be imported here: that module
// pulls in Node's `fs`, and this bundle runs in a WebView. The bridge inlines
// its markdown list for the same reason.

interface RenamePayload {
  id: string
  pathname: string
  newPathname: string
}

/**
 * Rename the file behind an open tab, then tell the tab its new path.
 *
 * The sidebar's own rename goes straight through `fileUtils.move`; this is the
 * editor-side path, which additionally has to keep the tab in sync.
 */
const renameNow = async(
  payload: RenamePayload,
  dispatchLocal: DispatchLocal
): Promise<void> => {
  const { id, pathname, newPathname } = payload ?? {}
  if (!pathname || !newPathname || pathname === newPathname || !stillOpen(id, pathname)) return

  if (await invoke('path_exists', { path: newPathname })) {
    // Two buttons, matching what the Electron dialog offered. Default to
    // cancel: overwriting is the destructive answer.
    const replace = await ask(t('dialog.fileExists', { filename: pathe.basename(newPathname) }), {
      kind: 'warning',
      okLabel: t('dialog.replace'),
      cancelLabel: t('dialog.cancel')
    })
    if (!replace) return
  }

  try {
    await invoke('move_path', { src: pathname, dest: newPathname })
  } catch (err) {
    console.error(`[tauri-bridge] cannot rename ${pathname}:`, err)
    // The user typed a name and pressed OK. Returning quietly leaves the file
    // under its old name with nothing said — a reserved name or a character
    // Windows forbids looks exactly like the dialog not having worked.
    notifyFailure(dispatchLocal, 'notifications.renameFailedTitle', pathAndReason(pathname, err))
    return
  }

  // The tab follows the file: watch where it went, and stop watching where it
  // was. Left tracked, the old path would keep a watch alive and report changes
  // for a tab that has moved on.
  untrackOpenFile(pathname)
  trackOpenFile(newPathname)
  dispatchLocal('mt::set-pathname', [
    { id, pathname: newPathname, filename: pathe.basename(newPathname), pathOnly: true }
  ])
}

/**
 * Move the file behind an open tab somewhere else, then point the tab at it.
 *
 * A save dialog rather than a folder picker, because the move may rename: it is
 * the same gesture Electron offered under a "Move to" button label.
 */
const moveNow = async(
  payload: { id: string; pathname: string },
  dispatchLocal: DispatchLocal
): Promise<void> => {
  const { id, pathname } = payload ?? {}
  if (!pathname || !stillOpen(id, pathname)) return

  // Only a destination chosen by the native dialog can carry the document's
  // image access to a different folder. A plain move_path cannot grant that.
  let destination: string | null
  try {
    destination = await invoke<string | null>('move_open_document', { src: pathname })
    if (!destination || destination === pathname) return
  } catch (err) {
    console.error(`[tauri-bridge] cannot move ${pathname}:`, err)
    notifyFailure(dispatchLocal, 'notifications.moveFailedTitle', pathAndReason(pathname, err))
    return
  }

  untrackOpenFile(pathname)
  trackOpenFile(destination)
  dispatchLocal('mt::set-pathname', [
    { id, pathname: destination, filename: pathe.basename(destination), pathOnly: true }
  ])
}

export const moveOpenFileTo = (...args: Parameters<typeof moveNow>) => runDocumentOperation(() => moveNow(...args))
export const renameOpenFile = (...args: Parameters<typeof renameNow>) => runDocumentOperation(() => renameNow(...args))

/** Pick an image to insert. Resolves to '' when the dialog is dismissed. */
export const askForImagePath = async(): Promise<string> => {
  // The native dialog authorizes the selected file in Rust; the renderer only
  // updates its local preview allowlist.
  const selected = await invoke<string | null>('pick_image_path')
  if (typeof selected === 'string' && selected) {
    await allowImageFile(selected)
    return selected
  }
  return ''
}
