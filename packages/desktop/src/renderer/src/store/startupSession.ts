// Cold-start session restore.
//
// The window shell is initialized before this module runs; nothing here is
// allowed to delay `mainStore.init`. Restore has its own state, keeps snapshot
// writes suppressed while it builds the tab list, and only commits tabs after
// the reads finish. Explicit requests wait in the serial queue until that
// commit, then run in arrival order.

import { watch } from 'vue'

import notice from '@/services/notification'
import { t } from '@/i18n'
import { openFileAsTab, loadProjectTreeForRestore, waitForImageAccessRestore } from '@/tauri-bridge'
import { readSessionSnapshot } from '@/tauri-bridge/session'
import type { SessionSnapshot } from '@shared/types/session'
import { useEditorStore } from './editor'
import { usePreferencesStore } from './preferences'
import { useProjectStore } from './project'
import {
  beginSessionRestore,
  debouncedSendBufferedState,
  finishSessionRestore,
  getSessionRestoreState,
  hadUserFocusDuringRestore,
  preserveExistingSnapshotOnClose,
  resumeSessionAfterFailedClose
} from './bufferedState'
import {
  enqueueOpenPaths,
  holdOpenRequests,
  releaseOpenRequests,
  setOpenPathHandler
} from './openRequests'

export type StartUpAction = 'restoreAll' | 'openLastFolder' | 'folder' | 'blank'

export interface StartupPlan {
  /** Tabs from the snapshot should be restored. */
  restoreTabs: boolean
  /** Project directory selected by the mode, before explicit directories. */
  project: string | null
}

const samePath = (a: string, b: string): boolean =>
  window.fileUtils?.isSamePathSync?.(a, b) ?? a === b

/**
 * Pure mode selection, kept separate so the four startup options can be tested
 * without Pinia or disk IO. `lastSession` is a retired UI value; users who still
 * have it in preferences expect the old restore-everything behaviour.
 */
export const resolveStartupPlan = (
  action: string | undefined,
  session: SessionSnapshot | null,
  defaultDirectory: string | undefined
): StartupPlan => {
  const normalized = action === 'lastSession' ? 'restoreAll' : action
  switch (normalized) {
    case 'openLastFolder':
      return { restoreTabs: false, project: session?.project ?? null }
    case 'folder':
      return { restoreTabs: false, project: defaultDirectory || null }
    case 'blank':
      return { restoreTabs: false, project: null }
    case 'restoreAll':
    default:
      return { restoreTabs: true, project: session?.project ?? null }
  }
}

const waitForPreferences = async(): Promise<void> => {
  const preferences = usePreferencesStore()
  if (preferences.preferencesLoaded) return

  await new Promise<void>((resolve) => {
    const stop = watch(
      () => preferences.preferencesLoaded,
      (loaded) => {
        if (!loaded) return
        stop()
        resolve()
      }
    )
  })
}

let started = false
let startupWarnings: string[] = []

const recordFailure = (pathname: string, reason: unknown): void => {
  const message = reason instanceof Error ? reason.message : String(reason ?? '')
  startupWarnings.push(message ? `${pathname}: ${message}` : pathname)
}

const reportStartupWarnings = (): void => {
  if (!startupWarnings.length) return
  const paths = startupWarnings.slice(0, 5).join(', ')
  const suffix = startupWarnings.length > 5 ? ', …' : ''
  notice.notify({
    title: t('notifications.sessionRestorePartialTitle'),
    type: 'warning',
    message: t('notifications.sessionRestorePartialMessage', {
      count: startupWarnings.length,
      paths: `${paths}${suffix}`
    })
  })
  startupWarnings = []
}

const openProject = async(
  pathname: string | null,
  previousProject: ReturnType<typeof useProjectStore>['projectTree'] = null,
  knownDirectory = false
): Promise<boolean> => {
  if (!pathname) return false
  const projectStore = useProjectStore()
  let openedTree: ReturnType<typeof useProjectStore>['projectTree'] = null
  try {
    const isDirectory = knownDirectory || await window.fileUtils.isDirectory(pathname)
    // The directory check can be slow (network path). A project opened while
    // it was pending owns the session now; do not report or switch to this one.
    if (projectStore.projectTree !== previousProject) return false
    if (!isDirectory) {
      recordFailure(pathname, 'not a directory')
      return false
    }
    projectStore.OPEN_PROJECT(pathname, { scheduleBufferUpdate: false })
    // A user can open another project while this scan is still in flight. The
    // old failure must not roll the newer project back to our previous value.
    openedTree = projectStore.projectTree
    const scanned = await loadProjectTreeForRestore(pathname, {
      silent: true,
      // If the user opened another project while this scan was in flight, do
      // not arm the old path's watcher or replay its entries into the new tree.
      isCurrent: () => projectStore.projectTree === openedTree
    })
    if (!scanned) {
      if (projectStore.projectTree === openedTree) {
        projectStore.projectTree = previousProject
        recordFailure(pathname, 'project scan failed')
      }
      return false
    }
    // During restore this is suppressed; an explicit directory after startup
    // makes the new project part of the session that the close path writes.
    debouncedSendBufferedState()
    return true
  } catch (err) {
    if (projectStore.projectTree === openedTree) {
      projectStore.projectTree = previousProject
      recordFailure(pathname, err)
    }
    return false
  }
}

const selectTabByPath = (pathname: string | null): void => {
  if (!pathname) return
  const editor = useEditorStore()
  const tab = editor.tabs.find((candidate) => samePath(candidate.pathname, pathname))
  if (tab) editor.UPDATE_CURRENT_FILE(tab)
}

const restoreSnapshot = async(
  previousProject: ReturnType<typeof useProjectStore>['projectTree'] = useProjectStore().projectTree
): Promise<void> => {
  const session = await readSessionSnapshot()
  if (getSessionRestoreState() === 'aborted') return

  const preferences = usePreferencesStore()
  const plan = resolveStartupPlan(
    preferences.startUpAction,
    session,
    preferences.defaultDirectoryToOpen
  )

  if (plan.project) await openProject(plan.project, previousProject)
  if (!plan.restoreTabs || !session) return
  if (getSessionRestoreState() === 'aborted') return

  const restored: string[] = []
  for (const pathname of session.tabs) {
    if (getSessionRestoreState() === 'aborted') return
    const opened = await openFileAsTab(
      pathname,
      {},
      { selected: false, silent: true }
    )
    if (opened) restored.push(pathname)
    else recordFailure(pathname, 'file could not be read')
  }

  const activePath = session.active
  const active = activePath && restored.some((pathname) => samePath(pathname, activePath))
    ? activePath
    : restored[0] ?? null
  // A file the user opened while the disk read was still running owns the
  // focus. Restore must not pull it back to the old active tab.
  if (!hadUserFocusDuringRestore()) selectTabByPath(active)
}

const processOpenPath = async(pathname: string): Promise<boolean> => {
  const projectStore = useProjectStore()
  // Capture before the first await: a project opened while isDirectory is
  // pending owns the session and must not be replaced by this request.
  const previousProject = projectStore.projectTree
  // A directory is a project request, not a failed Markdown read. It is handled
  // here so cold argv and the second-instance queue share one path.
  if (await window.fileUtils.isDirectory(pathname)) {
    const opened = await openProject(pathname, previousProject, true)
    if (!opened && projectStore.projectTree === previousProject) reportStartupWarnings()
    return opened
  }

  const editor = useEditorStore()
  const existing = editor.tabs.find((tab) => samePath(tab.pathname, pathname))
  if (existing) {
    editor.UPDATE_CURRENT_FILE(existing)
    return true
  }

  const opened = await openFileAsTab(pathname, {}, { selected: true, silent: true })
  if (!opened) {
    recordFailure(pathname, 'file could not be read')
    reportStartupWarnings()
  }
  return opened
}

/**
 * Start restore once. The caller must not await this before mounting: the
 * shell uses `mainStore.init`, which is already true when this begins.
 */
export const startStartupSession = async(): Promise<void> => {
  if (started) return
  started = true

  // Capture both before the first await: a project opened while the grant
  // scan runs is a manual choice, not the pre-startup state to replace.
  const initialPaths = (window as unknown as {
    __MT_INITIAL_PATHS__?: string[]
  }).__MT_INITIAL_PATHS__ ?? []
  const previousProject = useProjectStore().projectTree

  holdOpenRequests()
  beginSessionRestore()
  // Queue the cold-start paths before waiting so a second-instance request
  // that arrives during the scan cannot overtake them.
  enqueueOpenPaths(initialPaths)
  // Opening the project calls watch_project; it needs the background grant
  // restore to have installed any pending project first.
  await waitForImageAccessRestore()
  setOpenPathHandler(processOpenPath)

  const restoreEnabled = (window as unknown as {
    __MT_RESTORE_SESSION__?: boolean
  }).__MT_RESTORE_SESSION__ === true
  if (!restoreEnabled) preserveExistingSnapshotOnClose()

  try {
    await waitForPreferences()
    if (restoreEnabled) {
      await restoreSnapshot(previousProject)
    }
  } catch (err) {
    console.error('[session] restore failed:', err)
    recordFailure('session', err)
  }

  if (getSessionRestoreState() === 'aborted') {
    // The window is closing; do not create tabs or write a half-restored state.
    return
  }

  const editor = useEditorStore()
  if (editor.tabs.length === 0) {
    // Still inside the restore state so the blank tab's schedule call is
    // suppressed; an empty placeholder is not a reason to replace the file.
    editor.NEW_UNTITLED_TAB({ selected: true })
  }

  finishSessionRestore()
  reportStartupWarnings()
  releaseOpenRequests()
}

/** The window is still alive after a failed destroy; make writes/actions usable. */
export const recoverAfterFailedClose = (): void => {
  const wasAborted = getSessionRestoreState() === 'aborted'
  const editor = useEditorStore()
  // Create the fallback tab while writes are still suppressed, otherwise its
  // activation would persist an empty snapshot over the preserved one.
  if (wasAborted && editor.tabs.length === 0) editor.NEW_UNTITLED_TAB({ selected: true })
  resumeSessionAfterFailedClose()
  reportStartupWarnings()
  releaseOpenRequests()
}

/** Test hook. */
export const resetStartupSessionForTests = (): void => {
  started = false
  startupWarnings = []
}
