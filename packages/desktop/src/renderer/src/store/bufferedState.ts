// The session snapshot: build the small structure that survives a restart,
// schedule writes, and expose the close-time flush.
//
// This replaces the old broad buffered-state snapshot. Only paths and the
// project directory are here — no document bodies, cursors, scroll positions
// or layout state.

import debounce from 'lodash/debounce'

import type { SessionSnapshot } from '@shared/types/session'
import { SESSION_SNAPSHOT_VERSION } from '@shared/types/session'
import {
  drainSessionWrites,
  writeSessionSnapshot
} from '@/tauri-bridge/session'
import { useEditorStore } from './editor'
import { useProjectStore } from './project'

const SESSION_WRITE_DEBOUNCE_MS = 1000

export type SessionRestoreState = 'idle' | 'restoring' | 'ready' | 'aborted'

let restoreState: SessionRestoreState = 'idle'
let sealed = false
let lastWrittenJson = ''
// The last JSON handed to the write queue, including a write still in flight.
// Comparing against lastWritten would treat A -> B -> A as a no-op while B is
// pending and leave B on disk if the process dies before the close write.
let lastQueuedJson = ''
let userFocusedDuringRestore = false
// A rebuilt editor must not overwrite the previous session with its blank
// startup state merely by being closed.
let preserveWithoutChanges = false
let sessionTouched = false
let editorStore: ReturnType<typeof useEditorStore> | null = null
let projectStore: ReturnType<typeof useProjectStore> | null = null
let debouncedWrite = debounce(() => {}, SESSION_WRITE_DEBOUNCE_MS)

const stores = () => {
  editorStore ??= useEditorStore()
  projectStore ??= useProjectStore()
  return {
    editor: editorStore,
    project: projectStore
  }
}

const samePath = (a: string, b: string): boolean =>
  window.fileUtils?.isSamePathSync?.(a, b) ?? a === b

export const getSessionRestoreState = (): SessionRestoreState => restoreState

export const isSessionRestoring = (): boolean => restoreState === 'restoring'

/** No writes while restoring, after sealing, or after a restore was aborted. */
const writesAllowed = (): boolean =>
  !sealed && (restoreState === 'idle' || restoreState === 'ready')

export const beginSessionRestore = (): void => {
  restoreState = 'restoring'
  sealed = false
  preserveWithoutChanges = false
  sessionTouched = false
  userFocusedDuringRestore = false
  debouncedWrite.cancel()
}

export const noteUserFocusDuringRestore = (): void => {
  if (restoreState === 'restoring') userFocusedDuringRestore = true
}

export const hadUserFocusDuringRestore = (): boolean => userFocusedDuringRestore

/** A user action during a preserve-close window must be written even if the
 * normal debounce is suppressed by restore state. */
export const noteUserSessionChange = (): void => {
  if (!sealed) sessionTouched = true
}

export const resumeSessionAfterFailedClose = (): void => {
  sealed = false
  if (restoreState === 'aborted') restoreState = 'ready'
}

/** A rebuilt window keeps the existing file until the user changes something. */
export const preserveExistingSnapshotOnClose = (): void => {
  preserveWithoutChanges = true
}

export const finishSessionRestore = (): void => {
  if (restoreState !== 'restoring') return
  restoreState = 'ready'
  userFocusedDuringRestore = false
}

/**
 * A close during restore keeps the previous complete file. The caller still
 * closes normally, but the half-built state must never reach disk.
 */
export const abortSessionRestore = (): void => {
  if (restoreState === 'restoring') restoreState = 'aborted'
  debouncedWrite.cancel()
}

/** Test hook; production resets naturally with the renderer process. */
export const resetSessionStateForTests = (): void => {
  restoreState = 'idle'
  sealed = false
  lastWrittenJson = ''
  lastQueuedJson = ''
  preserveWithoutChanges = false
  sessionTouched = false
  userFocusedDuringRestore = false
  editorStore = null
  projectStore = null
  debouncedWrite.cancel()
}

export const createSessionSnapshot = (): SessionSnapshot | null => {
  const { editor, project } = stores()
  const tabs: string[] = []

  for (const tab of editor.tabs) {
    const pathname = typeof tab.pathname === 'string' ? tab.pathname : ''
    if (!pathname) continue
    if (tabs.some((known) => samePath(known, pathname))) continue
    tabs.push(pathname)
  }

  const currentPath =
    typeof editor.currentFile?.pathname === 'string' ? editor.currentFile.pathname : ''
  const active =
    currentPath && tabs.some((pathname) => samePath(pathname, currentPath))
      ? currentPath
      : null

  const projectPath =
    typeof project.projectTree?.pathname === 'string' ? project.projectTree.pathname : ''
  const normalizedProject = projectPath ? window.path.normalize(projectPath) : ''

  return {
    version: SESSION_SNAPSHOT_VERSION,
    project: normalizedProject || null,
    tabs,
    active
  }
}

const writeCurrentSnapshot = async(): Promise<boolean> => {
  if (!writesAllowed()) return false
  const snapshot = createSessionSnapshot()
  if (!snapshot) return false
  const json = JSON.stringify(snapshot)
  if (json === lastQueuedJson) return true
  lastQueuedJson = json
  const written = await writeSessionSnapshot(snapshot)
  if (written) {
    lastWrittenJson = json
  } else if (lastQueuedJson === json) {
    // Let a later attempt retry the state that failed rather than treating it
    // as already queued.
    lastQueuedJson = lastWrittenJson
  }
  return written
}

debouncedWrite = debounce(
  () => {
    writeCurrentSnapshot().catch((err) => {
      console.warn('[session] cannot write the session snapshot:', err)
    })
  },
  SESSION_WRITE_DEBOUNCE_MS
)

/**
 * Existing editor/project actions call this name. It now schedules the small
 * session snapshot rather than the old broad buffered state.
 */
export const debouncedSendBufferedState = (): void => {
  if (!writesAllowed()) return
  sessionTouched = true
  debouncedWrite()
}

/** Direct write used by tests and the close path. */
export const sendBufferedState = async(): Promise<boolean> => {
  sessionTouched = true
  debouncedWrite.cancel()
  return writeCurrentSnapshot()
}

export type CloseFlushResult = 'written' | 'skipped' | 'failed'

/**
 * The only write allowed after the window starts closing.
 *
 * A restore still in progress must not replace the previous complete snapshot;
 * a completed restore first cancels the debounce, waits out the writes already
 * in flight, then writes the state that includes any just-saved path.
 */
export const flushFinalSessionSnapshot = async(): Promise<CloseFlushResult> => {
  if (restoreState === 'restoring') {
    abortSessionRestore()
    return 'skipped'
  }
  if (restoreState === 'aborted') {
    debouncedWrite.cancel()
    return 'skipped'
  }
  if (preserveWithoutChanges && !sessionTouched) {
    sealed = true
    debouncedWrite.cancel()
    return 'skipped'
  }

  sealed = true
  debouncedWrite.cancel()
  await drainSessionWrites()

  const snapshot = createSessionSnapshot()
  if (!snapshot) return 'skipped'
  const written = await writeSessionSnapshot(snapshot)
  if (written) {
    lastWrittenJson = JSON.stringify(snapshot)
    lastQueuedJson = lastWrittenJson
  }
  return written ? 'written' : 'failed'
}
