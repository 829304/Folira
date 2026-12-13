// The save chain, in place of the Electron main process's
// `mt::response-file-save` / `-save-as` / `mt::save-tabs` handlers
// (src/main/menu/actions/file.ts + src/main/filesystem/markdown.ts).
//
// The renderer fires these and then waits for `mt::set-pathname` /
// `mt::tab-saved` / `mt::tab-save-failure` to come back before it clears a
// tab's dirty flag, so this module has to close that loop or nothing ever
// reaches disk.

import { invoke } from '@tauri-apps/api/core'
import pathe from 'pathe'
import { getActivePinia } from 'pinia'
import { runDocumentOperation } from './document-operations'

import bus from '@/bus'
import { getEncodingName } from 'common/encoding'
import { t } from '@/i18n'
import { materializePendingImageLocalsForSave } from '@/services/imageUploadTasks'
import { trackOpenFile, untrackOpenFile } from './open-files'

export interface SaveEncoding {
  encoding?: string
  isBom?: boolean
}

export interface SaveOptions {
  diskHash?: string
  automatic?: boolean
  encoding?: SaveEncoding
  lineEnding?: string
  adjustLineEndingOnSave?: boolean
  trimTrailingNewline?: number
  /** In-memory document revision captured when the save request was built. */
  revision?: number
  /** Path/encoding/save-option revision captured with the request. */
  stateRevision?: number
  /** History entry id of the snapshot actually written to disk. */
  historyId?: number
}

export interface UnsavedFile {
  id: string
  filename: string
  pathname?: string
  markdown: string
  options?: SaveOptions
  defaultPath?: string
}

const documentRevisions = new Map<string, number>()

/** Record the current edit revision for a tab. */
export const noteDocumentRevision = (id: string, revision: number): void => {
  documentRevisions.set(id, revision)
}

export const currentDocumentRevision = (id: string): number =>
  documentRevisions.get(id) ?? 0

const documentStateRevisions = new Map<string, number>()

export const noteDocumentStateRevision = (id: string, revision: number): void => {
  documentStateRevisions.set(id, revision)
}

export const currentDocumentStateRevision = (id: string): number =>
  documentStateRevisions.get(id) ?? 0

export const isDocumentStateCurrent = (id: string, revision?: number): boolean =>
  revision === undefined || currentDocumentStateRevision(id) === revision

/** A receipt only represents the document if no edit landed after its snapshot. */
export const isDocumentRevisionCurrent = (id: string, revision?: number): boolean =>
  revision === undefined || currentDocumentRevision(id) === revision

interface FileVersion {
  mtimeMs: number
  size: number
}

const readFileVersion = async(pathname: string): Promise<FileVersion | null> => {
  try {
    const stat = (await invoke('stat', { path: pathname })) as {
      mtimeMs?: unknown
      size?: unknown
    }
    if (typeof stat?.mtimeMs !== 'number' || typeof stat?.size !== 'number') return null
    return { mtimeMs: stat.mtimeMs, size: stat.size }
  } catch {
    return null
  }
}

const sameFileVersion = (a: FileVersion, b: FileVersion | null): boolean =>
  !!b && a.mtimeMs === b.mtimeMs && a.size === b.size

const reportExternalConflict = async(
  id: string,
  pathname: string,
  options: SaveOptions | undefined,
  dispatchLocal: DispatchLocal
): Promise<void> => {
  try {
    const fresh = (await invoke('read_markdown_file', {
      path: pathname,
      preferredEol: options?.lineEnding === 'crlf' ? 'crlf' : 'lf',
      autoNormalizeLineEndings: false
    })) as { markdown?: unknown } | undefined
    if (fresh && typeof fresh.markdown === 'string') {
      dispatchLocal('mt::update-file', [
        { type: 'change', change: { pathname, data: fresh } }
      ])
      return
    }
  } catch (err) {
    console.warn('[tauri-bridge] cannot reload the externally changed file:', err)
  }
  dispatchLocal('mt::tab-save-failure', [id, t('dialog.saveConflict')])
}

const isSameSavePath = (a: string, b: string): boolean => {
  const utils = (window as unknown as {
    fileUtils?: { isSamePathSync?: (left: string, right: string) => boolean }
  }).fileUtils
  if (utils?.isSamePathSync) return utils.isSamePathSync(a, b)
  return pathe.normalize(a) === pathe.normalize(b)
}

/** Emit a push event onto the bridge's local bus (index.ts owns the bus). */
export type DispatchLocal = (channel: string, args: unknown[]) => number

// Mirrors main/config.ts LINE_ENDING_REG.
const LINE_ENDING_REG = /(?:\r\n|\n)/g

const getLineEnding = (lineEnding?: string): string => {
  if (lineEnding === 'crlf') return '\r\n'
  if (lineEnding !== 'lf') {
    console.error(`[tauri-bridge] invalid end of line character: ${lineEnding}`)
  }
  return '\n'
}

/**
 * Mirrors `main/utils/index.ts` — the first-level heading becomes the suggested
 * filename in the save dialog.
 */
const getRecommendTitleFromMarkdownString = (markdown: string): string => {
  const tokens = markdown.match(/#{1,6} {1,}(.*\S.*)(?:\n|$)/g)
  if (!tokens) return ''
  const headers = tokens
    .map((token) => token.trim().match(/(#{1,6}) {1,}(.+)/))
    .filter((matches): matches is RegExpMatchArray => !!matches)
    .map((matches) => ({ level: matches[1].length, content: matches[2].trim() }))
  if (!headers.length) return ''
  return headers.sort((a, b) => a.level - b.level)[0].content
}

/**
 * Whether the document's on-disk encoding can be written as-is. Saving a
 * legacy document has to go through the explicit UTF-8 conversion prompt;
 * `undefined` means the tab was created in memory and is UTF-8.
 */
export const isUtf8Encoding = (encoding?: SaveEncoding | string): boolean => {
  const name = typeof encoding === 'string' ? encoding : encoding?.encoding ?? 'utf8'
  return name.toLowerCase().replace(/[^a-z0-9]/g, '') === 'utf8'
}

/**
 * Encode for disk. The WebView's `TextEncoder` is UTF-8 only. This function is
 * still the last line of defence: a legacy encoding must be converted by the
 * save path before it reaches here, never silently rewritten.
 */
const encodeMarkdown = (markdown: string, options: SaveOptions = {}): Uint8Array => {
  const { adjustLineEndingOnSave, lineEnding } = options
  if (!isUtf8Encoding(options.encoding)) {
    throw new Error(
      `Saving "${options.encoding?.encoding}" documents requires UTF-8 conversion.`
    )
  }

  const content = adjustLineEndingOnSave
    ? markdown.replace(LINE_ENDING_REG, getLineEnding(lineEnding))
    : markdown
  return new TextEncoder().encode(options.encoding?.isBom ? `\ufeff${content}` : content)
}

const writeMarkdownFile = async(pathname: string, markdown: string, options?: SaveOptions) => {
  const bytes = encodeMarkdown(markdown, options)
  // `Array.from` because Tauri's IPC serializes a Uint8Array to `{"0":…}`,
  // which the Rust side's `Vec<u8>` cannot deserialize.
  const enabled = getActivePinia()?.state.value.preferences?.localHistory !== false
  const receipt = await invoke<{ archived: boolean; diskHash: string } | null>('write_file', {
    expectedHash: options?.diskHash,
    automatic: !!options?.automatic,
    path: pathname,
    data: Array.from(bytes),
    history: enabled ? (options?.automatic ? 'auto' : 'manual') : 'off'
  })
  if (receipt?.archived === false) bus.emit('history-write-failed')
  return receipt?.diskHash
}

/** Append the document's extension when the chosen path has none, as upstream does. */
const withExtension = (filePath: string): string =>
  pathe.extname(filePath) ? filePath : `${filePath}.md`

const askForSavePath = async(file: UnsavedFile): Promise<string | null> => {
  const recommended =
    getRecommendTitleFromMarkdownString(file.markdown) || file.filename || 'Untitled'
  const name = `${recommended}.md`
  // A bare filename leaves the starting directory to the native dialog, which
  // is what we want when the window has no project folder open.
  const defaultPath = file.defaultPath ? pathe.join(file.defaultPath, name) : name
  const selected = await invoke<string | null>('pick_save_path', { defaultPath })
  return selected ? withExtension(selected) : null
}

/**
 * Save one document, then tell the renderer which of its two outcomes happened:
 * a brand-new file reports its path back (`mt::set-pathname`) so the tab adopts
 * it, an existing one just clears the dirty flag (`mt::tab-saved`).
 *
 * Resolves to the written path, or null when the user cancels the dialog or the
 * write fails — the caller uses that to decide whether a close may proceed.
 */
export type EncodingConversionChoice = 'overwrite' | 'saveAs' | 'cancel'

export interface EncodingConversionRequest {
  filename: string
  pathname?: string
  sourceLabel: string
  targetLabel: string
  /** False for an explicit Save As, or for a buffer with no path to replace. */
  allowOverwrite: boolean
  respond: (choice: EncodingConversionChoice) => void
}

export const ENCODING_CONVERSION_ASK_EVENT = 'encoding-conversion::ask'

// A legacy conversion is a user decision, so it is never skipped or answered
// automatically. The save queue below keeps this prompt and any following
// Save-As dialog from overlapping with another document's prompt.
export const askAboutEncodingConversion = (
  request: Omit<EncodingConversionRequest, 'respond'>
): Promise<EncodingConversionChoice> => {
  return new Promise<EncodingConversionChoice>((resolve) => {
    let answered = false
    const respond = (choice: EncodingConversionChoice): void => {
      if (answered) return
      answered = true
      resolve(choice)
    }
    if (!bus.all.get(ENCODING_CONVERSION_ASK_EVENT)?.length) {
      console.warn('[tauri-bridge] no encoding-conversion dialog mounted; cancelling save')
      respond('cancel')
      return
    }
    try {
      bus.emit(ENCODING_CONVERSION_ASK_EVENT, { ...request, respond })
    } catch (err) {
      console.warn('[tauri-bridge] encoding-conversion dialog failed:', err)
      respond('cancel')
    }
  })
}

const saveDocumentNow = async(
  file: UnsavedFile,
  dispatchLocal: DispatchLocal,
  forceDialog = false
): Promise<string | null> => {
  const { id, pathname } = file
  let { markdown: rawMarkdown, options } = file
  let needsConversion = !isUtf8Encoding(options?.encoding)
  let startRevision = options?.revision ?? currentDocumentRevision(id)
  let startStateRevision = options?.stateRevision ?? currentDocumentStateRevision(id)
  // A queued request superseded by a newer save path/encoding is simply stale;
  // do not mark the already-saved tab dirty with a failure notification.
  if (!isDocumentStateCurrent(id, startStateRevision)) return null
  const sourceVersion = needsConversion && pathname && !forceDialog
    ? await readFileVersion(pathname)
    : null
  let overwrite = !!pathname && !forceDialog
  let filePath = overwrite ? pathname : null

  if (needsConversion) {
    const allowOverwrite = !!pathname && !forceDialog
    const choice = await askAboutEncodingConversion({
      filename: file.filename,
      pathname,
      sourceLabel: getEncodingName({
        encoding: options?.encoding?.encoding ?? 'utf8',
        isBom: options?.encoding?.isBom
      }),
      targetLabel: getEncodingName({ encoding: 'utf8', isBom: false }),
      allowOverwrite
    })
    if (choice === 'cancel') return null

    if (choice === 'overwrite' && allowOverwrite) {
      filePath = pathname
      overwrite = true
    } else {
      filePath = await askForSavePath(file)
      // Dialog canceled by the user — nothing has been written yet.
      if (!filePath) return null
      overwrite = false
    }
  } else if (!filePath) {
    filePath = await askForSavePath(file)
    // Dialog canceled by the user — not an error, and nothing to report.
    if (!filePath) return null
  }

  // Save As can keep its dialog open long enough for an upload to finish and
  // bump the tab revision. Take Markdown, save options (including historyId)
  // and both revisions from one live snapshot after the target path is known;
  // an old snapshot must not win the race.
  if (!overwrite || filePath !== pathname) {
    const liveSnapshot = (window as unknown as {
      __FOLIRA_GET_TAB_SAVE_SNAPSHOT__?: (id: string) => {
        markdown: string
        options?: typeof options
      } | null
    }).__FOLIRA_GET_TAB_SAVE_SNAPSHOT__?.(id)
    if (liveSnapshot) {
      rawMarkdown = liveSnapshot.markdown
      if (liveSnapshot.options) {
        options = liveSnapshot.options
        needsConversion = !isUtf8Encoding(options?.encoding)
      }
      startRevision = options?.revision ?? currentDocumentRevision(id)
      startStateRevision = options?.stateRevision ?? currentDocumentStateRevision(id)
    }
  }

  if (!isDocumentStateCurrent(id, startStateRevision)) return null
  if (!isDocumentRevisionCurrent(id, startRevision)) {
    dispatchLocal('mt::tab-save-failure', [id, t('dialog.saveConflict')])
    return null
  }

  if (needsConversion && !overwrite && pathname && filePath && isSameSavePath(filePath, pathname)) {
    dispatchLocal('mt::tab-save-failure', [id, t('dialog.saveAsSamePath')])
    return null
  }

  if (needsConversion && overwrite && pathname) {
    const latestVersion = await readFileVersion(pathname)
    if (!sourceVersion || !sameFileVersion(sourceVersion, latestVersion)) {
      await reportExternalConflict(id, pathname, options, dispatchLocal)
      return null
    }
  }

  const writeOptions = needsConversion
    ? { ...options, encoding: { encoding: 'utf8', isBom: false } }
    : options

  // A background tab with an upload still waiting has no mounted Muya target
  // to receive the finished local copy. Materialize against the snapshot whose
  // revision was just verified above.
  const afterWrite: Array<() => void> = []
  const markdown = await materializePendingImageLocalsForSave(id, rawMarkdown, filePath, afterWrite)

  // An attachment copy can finish after an edit or a path change.
  if (!isDocumentStateCurrent(id, startStateRevision) || !isDocumentRevisionCurrent(id, startRevision)) return null
  let diskHash: string | undefined
  try {
    diskHash = await writeMarkdownFile(filePath, markdown, writeOptions)
  } catch (err) {
    if (String(err).includes('history-conflict')) {
      dispatchLocal('mt::tab-save-failure', [id, t('dialog.saveConflict')])
      return null
    }
    if (String(err).includes('history-unreadable')) {
      dispatchLocal('mt::tab-save-failure', [id, t('localHistory.unreadable')])
      return null
    }
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[tauri-bridge] error while saving:', err)
    dispatchLocal('mt::tab-save-failure', [id, msg])
    return null
  }

  // A later path/encoding change owns the location receipt; do not move the
  // tab backwards. A content-only edit still needs the path/encoding that were
  // actually written, while remaining dirty.
  if (!isDocumentStateCurrent(id, startStateRevision)) return null
  if (diskHash) dispatchLocal('mt::disk-hash', [id, diskHash])
  for (const adoptAttachment of afterWrite) adoptAttachment()
  const contentStale = !isDocumentRevisionCurrent(id, startRevision)
  const savedHistoryId = options?.historyId

  const convertedEncoding = needsConversion
    ? { encoding: 'utf8', isBom: false }
    : undefined

  if (overwrite) {
    if (contentStale) {
      // The bytes on disk are still the B snapshot. Report B as the saved
      // history point even when C is already dirty; a failure notification
      // would leave the undo state pointing at an older save point.
      const receipt: unknown[] = [id]
      if (convertedEncoding) {
        receipt.push(convertedEncoding)
      } else {
        receipt.push(undefined)
      }
      receipt.push(false)
      if (typeof savedHistoryId === 'number') receipt.push(savedHistoryId)
      dispatchLocal('mt::tab-saved', receipt)
      return null
    }
    dispatchLocal('mt::tab-saved', convertedEncoding ? [id, convertedEncoding] : [id])
  } else {
    // Save-as moves the tab onto the new file; whatever it was showing before
    // is no longer open and should not stay watched.
    if (pathname) untrackOpenFile(pathname)
    trackOpenFile(filePath)
    dispatchLocal('mt::set-pathname', [
      {
        id,
        pathname: filePath,
        filename: pathe.basename(filePath),
        ...(convertedEncoding ? { encoding: convertedEncoding } : {}),
        ...(contentStale ? { isSaved: false } : {}),
        ...(typeof savedHistoryId === 'number' ? { historyId: savedHistoryId } : {})
      }
    ])
    if (contentStale) return null
  }
  return filePath
}

/**
 * Serialize a whole save operation, including its conversion prompt and Save-As
 * dialog. Parallel close-all saves must not stack two native dialogs, and the
 * user's answer must belong to the document shown above it.
 */
export const saveDocument = (
  ...args: Parameters<typeof saveDocumentNow>
): Promise<string | null> => {
  return runDocumentOperation(() => saveDocumentNow(...args))
}

// -----------------------------------------------------------------------------
// Closing tabs that still have unsaved changes
// -----------------------------------------------------------------------------

export type UnsavedFilesChoice = 'save' | 'dontSave' | 'cancel'

export interface UnsavedFilesRequest {
  files: UnsavedFile[]
  respond: (choice: UnsavedFilesChoice) => void
}

/** Bus event that `components/unsavedFilesDialog` answers. */
export const UNSAVED_FILES_ASK_EVENT = 'unsaved-files::ask'

/**
 * Electron used a native three-button message box here. A Tauri dialog only has
 * two, so the prompt lives in the renderer instead — which also keeps it
 * localized and themed like the rest of the UI.
 */
export const askAboutUnsavedFiles = (files: UnsavedFile[]): Promise<UnsavedFilesChoice> =>
  new Promise((resolve) => {
    // No dialog mounted (a window still booting) — treat it as "cancel" rather
    // than leaving the caller, and the tab close, hanging forever.
    if (!bus.all.get(UNSAVED_FILES_ASK_EVENT)?.length) {
      console.warn('[tauri-bridge] no unsaved-files dialog mounted; cancelling close')
      resolve('cancel')
      return
    }
    const request: UnsavedFilesRequest = { files, respond: resolve }
    bus.emit(UNSAVED_FILES_ASK_EVENT, request)
  })

/**
 * Ask, then close only what the answer allows: everything on "don't save", the
 * documents that actually reached disk on "save", nothing on "cancel". The tabs
 * stay open until `mt::force-close-tabs-by-id` names them.
 */
export const saveAndCloseTabs = async(
  files: UnsavedFile[],
  dispatchLocal: DispatchLocal
): Promise<void> => {
  if (!files.length) return

  const choice = await askAboutUnsavedFiles(files)
  if (choice === 'cancel') return

  if (choice === 'dontSave') {
    dispatchLocal('mt::force-close-tabs-by-id', [files.map((file) => file.id)])
    return
  }

  const saved = await Promise.all(
    files.map(async(file) => {
      const path = await saveDocument(file, dispatchLocal)
      return path && isDocumentRevisionCurrent(file.id, file.options?.revision)
        ? file.id
        : null
    })
  )
  dispatchLocal('mt::force-close-tabs-by-id', [saved.filter((id): id is string => !!id)])
}
