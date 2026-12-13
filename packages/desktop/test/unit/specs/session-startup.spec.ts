// Startup behavior with real editor/project stores but a fake disk and bridge:
// order, active fallback, blank fallback, four modes, and the serial explicit
// queue (A, B, A must open two tabs and end on A).

import { describe, expect, it, beforeEach, vi } from 'vitest'

const openFileAsTab = vi.fn()
const loadProjectTreeForRestore = vi.fn()
const waitForImageAccessRestore = vi.fn().mockResolvedValue(undefined)
const readSessionSnapshot = vi.fn()
const writeSessionSnapshot = vi.fn()
const drainSessionWrites = vi.fn()
const notify = vi.fn()

vi.mock('@/tauri-bridge', () => ({
  openFileAsTab: (...args: unknown[]) => openFileAsTab(...args),
  loadProjectTreeForRestore: (...args: unknown[]) => loadProjectTreeForRestore(...args),
  waitForImageAccessRestore: () => waitForImageAccessRestore()
}))
vi.mock('@/tauri-bridge/session', () => ({
  readSessionSnapshot: (...args: unknown[]) => readSessionSnapshot(...args),
  writeSessionSnapshot: (...args: unknown[]) => writeSessionSnapshot(...args),
  drainSessionWrites: (...args: unknown[]) => drainSessionWrites(...args)
}))
vi.mock('@/tauri-bridge/open-files', () => ({
  takePendingOpenFiles: vi.fn().mockResolvedValue([]),
  trackOpenFile: vi.fn()
}))
vi.mock('@/services/notification', () => ({
  default: { notify: (...args: unknown[]) => notify(...args) }
}))

const documentFor = (pathname: string) => ({
  markdown: `# ${pathname}`,
  filename: pathname.split('/').pop() ?? 'note.md',
  pathname,
  encoding: { encoding: 'utf8', isBom: false },
  lineEnding: 'lf' as const,
  adjustLineEndingOnSave: false,
  trimTrailingNewline: 1,
  isMixedLineEndings: false
})

const setup = async(overrides: {
  tabs?: string[]
  active?: string | null
  fail?: string[]
  project?: string | null
  defaultDirectory?: string
  startUpAction?: string
  initialPaths?: string[]
} = {}) => {
  vi.resetModules()
  const failing = new Set(overrides.fail ?? [])
  Object.assign(window, {
    path: {
      sep: '/',
      normalize: (p: string) => p,
      dirname: (p: string) => p.split('/').slice(0, -1).join('/'),
      basename: (p: string) => p.split('/').pop() ?? '',
      join: (...parts: string[]) => parts.join('/')
    },
    fileUtils: {
      isSamePathSync: (a: string, b: string) => a.toLowerCase() === b.toLowerCase(),
      isDirectory: vi.fn().mockImplementation(async(path: string) => path === '/docs/project')
    },
    electron: {
      process: { platform: 'linux', env: {} },
      ipcRenderer: {
        send: vi.fn(),
        on: vi.fn(),
        invoke: vi.fn()
      }
    },
    __MT_INITIAL_PATHS__: overrides.initialPaths ?? [],
    __MT_RESTORE_SESSION__: true
  })

  const pinia = await import('pinia')
  pinia.setActivePinia(pinia.createPinia())
  const { useEditorStore } = await import('@/store/editor')
  const { usePreferencesStore } = await import('@/store/preferences')
  const { useProjectStore } = await import('@/store/project')
  const buffered = await import('@/store/bufferedState')
  const startup = await import('@/store/startupSession')
  const requests = await import('@/store/openRequests')

  buffered.resetSessionStateForTests()
  startup.resetStartupSessionForTests()
  requests.resetOpenRequestsForTests()
  notify.mockReset()

  readSessionSnapshot.mockReset().mockResolvedValue({
    version: 1,
    project: overrides.project ?? null,
    tabs: overrides.tabs ?? [],
    active: overrides.active ?? null
  })
  writeSessionSnapshot.mockReset().mockResolvedValue(true)
  drainSessionWrites.mockReset().mockResolvedValue(undefined)
  loadProjectTreeForRestore.mockReset().mockResolvedValue(true)

  openFileAsTab.mockReset().mockImplementation(
    async(pathname: string, _options: unknown, options: { selected?: boolean } = {}) => {
      if (failing.has(pathname)) return false
      const store = useEditorStore()
      // The production bridge always forwards the read to the store, even on
      // a duplicate. Only the store should decide whether to activate a tab.
      store.NEW_TAB_WITH_CONTENT({
        markdownDocument: documentFor(pathname) as never,
        options: {},
        selected: options.selected !== false
      })
      return true
    }
  )

  const preferences = usePreferencesStore()
  preferences.preferencesLoaded = true
  preferences.startUpAction = overrides.startUpAction ?? 'restoreAll'
  preferences.defaultDirectoryToOpen = overrides.defaultDirectory ?? ''

  const editor = useEditorStore()
  const project = useProjectStore()
  return { startup, requests, buffered, editor, project, preferences }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('startup mode selection', () => {
  it('maps the four UI values and the retired lastSession value', async() => {
    const { startup } = await setup()
    const session = {
      version: 1 as const,
      project: '/last',
      tabs: ['/a.md'],
      active: '/a.md'
    }

    expect(startup.resolveStartupPlan('restoreAll', session, '/default')).toEqual({
      restoreTabs: true,
      project: '/last'
    })
    expect(startup.resolveStartupPlan('openLastFolder', session, '/default')).toEqual({
      restoreTabs: false,
      project: '/last'
    })
    expect(startup.resolveStartupPlan('folder', session, '/default')).toEqual({
      restoreTabs: false,
      project: '/default'
    })
    expect(startup.resolveStartupPlan('blank', session, '/default')).toEqual({
      restoreTabs: false,
      project: null
    })
    expect(startup.resolveStartupPlan('lastSession', session, '/default')).toEqual({
      restoreTabs: true,
      project: '/last'
    })
  })
})

describe('shell initialization', () => {
  it('marks the window initialized before the session read finishes', async() => {
    const { startup, editor, buffered } = await setup()
    const { useMainStore } = await import('@/store')
    const main = useMainStore()
    let release!: (value: null) => void
    readSessionSnapshot.mockReturnValue(new Promise((resolve) => { release = resolve }))

    editor.INITIALIZE_EDITOR_WINDOW({
      addBlankTab: false,
      markdownList: [],
      lineEnding: 'lf',
      sideBarVisibility: true,
      tabBarVisibility: true,
      sourceCodeModeEnabled: false
    })
    const running = startup.startStartupSession()

    expect(main.init).toBe(true)
    expect(buffered.getSessionRestoreState()).toBe('restoring')
    release(null)
    await running
  })
})

describe('restoring a session', () => {
  it('restores tab order and selects the snapshot active tab', async() => {
    const { startup, editor } = await setup({
      tabs: ['/docs/c.md', '/docs/a.md', '/docs/b.md'],
      active: '/docs/a.md'
    })

    await startup.startStartupSession()

    expect(editor.tabs.map((tab) => tab.pathname)).toEqual([
      '/docs/c.md',
      '/docs/a.md',
      '/docs/b.md'
    ])
    expect(editor.currentFile?.pathname).toBe('/docs/a.md')
  })

  it('falls back to the first successful tab in original order', async() => {
    const { startup, editor } = await setup({
      tabs: ['/docs/c.md', '/docs/a.md', '/docs/b.md'],
      active: '/docs/a.md',
      fail: ['/docs/a.md']
    })

    await startup.startStartupSession()

    expect(editor.tabs.map((tab) => tab.pathname)).toEqual(['/docs/c.md', '/docs/b.md'])
    expect(editor.currentFile?.pathname).toBe('/docs/c.md')
  })

  it('enters the blank editor when every restored file fails', async() => {
    const { startup, editor } = await setup({
      tabs: ['/docs/a.md', '/docs/b.md'],
      fail: ['/docs/a.md', '/docs/b.md']
    })

    await startup.startStartupSession()

    expect(editor.tabs).toHaveLength(1)
    expect(editor.tabs[0]?.pathname).toBe('')
  })

  it('continues tabs when the project directory is missing and reports one warning', async() => {
    const { startup, editor } = await setup({
      tabs: ['/docs/a.md'],
      active: '/docs/a.md',
      project: '/gone'
    })
    vi.mocked(window.fileUtils.isDirectory).mockResolvedValue(false)

    await startup.startStartupSession()

    expect(editor.tabs.map((tab) => tab.pathname)).toEqual(['/docs/a.md'])
    expect(notify).toHaveBeenCalledOnce()
  })

  it('keeps duplicate requests in order while opening a file only once', async() => {
    const { startup, editor, requests } = await setup({ startUpAction: 'blank' })

    await startup.startStartupSession()
    requests.enqueueOpenPaths(['/docs/a.md', '/docs/b.md', '/docs/a.md'])
    await requests.drainOpenRequests()

    expect(editor.tabs.map((tab) => tab.pathname)).toEqual(['/docs/a.md', '/docs/b.md'])
    expect(editor.currentFile?.pathname).toBe('/docs/a.md')
    expect(openFileAsTab.mock.calls.map((call) => call[0])).toEqual(['/docs/a.md', '/docs/b.md'])
  })

  it('keeps the user-opened tab focused when restore finishes later', async() => {
    const { startup, editor, buffered } = await setup({
      tabs: ['/docs/a.md', '/docs/b.md'],
      active: '/docs/a.md'
    })
    let release!: (value: unknown) => void
    readSessionSnapshot.mockReturnValue(new Promise((resolve) => { release = resolve }))

    const running = startup.startStartupSession()
    await vi.waitFor(() => expect(buffered.getSessionRestoreState()).toBe('restoring'))
    await openFileAsTab('/docs/d.md', {}, { selected: true, silent: false })
    expect(editor.currentFile?.pathname).toBe('/docs/d.md')

    release({
      version: 1,
      project: null,
      tabs: ['/docs/a.md', '/docs/b.md'],
      active: '/docs/a.md'
    })
    await running

    expect(editor.tabs.map((tab) => tab.pathname)).toEqual([
      '/docs/d.md',
      '/docs/a.md',
      '/docs/b.md'
    ])
    expect(editor.currentFile?.pathname).toBe('/docs/d.md')
  })

  it('does not refocus a duplicate tab read in the background', async() => {
    const { startup, editor } = await setup({ tabs: ['/docs/a.md'], active: '/docs/a.md' })
    const running = startup.startStartupSession()
    await openFileAsTab('/docs/a.md', {}, { selected: true })
    await openFileAsTab('/docs/b.md', {}, { selected: true })
    await running

    expect(editor.tabs.map((tab) => tab.pathname)).toEqual(['/docs/a.md', '/docs/b.md'])
    expect(editor.currentFile?.pathname).toBe('/docs/b.md')
    await openFileAsTab('/docs/a.md', {}, { selected: true })
    expect(editor.currentFile?.pathname).toBe('/docs/a.md')
  })

  it('keeps a user-created blank tab selected during background reads', async() => {
    const { startup, editor } = await setup({ tabs: ['/docs/a.md'], active: '/docs/a.md' })
    const running = startup.startStartupSession()
    editor.NEW_UNTITLED_TAB({})
    const blankId = editor.currentFile?.id
    await running

    expect(editor.tabs.map((tab) => tab.pathname)).toEqual(['', '/docs/a.md'])
    expect(editor.currentFile?.id).toBe(blankId)
  })

  it('does not switch projects after a slow directory check lost ownership', async() => {
    const { startup, project, editor } = await setup({
      project: '/docs/project',
      tabs: ['/docs/a.md'],
      active: '/docs/a.md'
    })
    let releaseIsDirectory!: (value: boolean) => void
    vi.mocked(window.fileUtils.isDirectory).mockReturnValue(new Promise((resolve) => { releaseIsDirectory = resolve }))

    const running = startup.startStartupSession()
    await vi.waitFor(() => expect(window.fileUtils.isDirectory).toHaveBeenCalled())
    project.OPEN_PROJECT('/new', { scheduleBufferUpdate: false })
    releaseIsDirectory(true)
    await running

    expect(project.projectTree?.pathname).toBe('/new')
    expect(editor.tabs.map((tab) => tab.pathname)).toEqual(['/docs/a.md'])
  })

  it('does not replace a project opened during an explicit directory isDirectory', async() => {
    const { startup, project, requests, editor } = await setup({ startUpAction: 'blank' })
    await startup.startStartupSession()
    let releaseIsDirectory!: (value: boolean) => void
    vi.mocked(window.fileUtils.isDirectory).mockReturnValue(new Promise((resolve) => { releaseIsDirectory = resolve }))

    requests.enqueueOpenPaths(['/docs/project'])
    await vi.waitFor(() => expect(window.fileUtils.isDirectory).toHaveBeenCalled())
    project.OPEN_PROJECT('/new', { scheduleBufferUpdate: false })
    releaseIsDirectory(true)
    await requests.drainOpenRequests()

    expect(project.projectTree?.pathname).toBe('/new')
    expect(editor.tabs).toHaveLength(1)
    expect(window.fileUtils.isDirectory).toHaveBeenCalledTimes(1)
  })

  it('does not replace a project opened while the session snapshot is loading', async() => {
    const { startup, project, buffered } = await setup({
      project: '/docs/project',
      tabs: ['/docs/a.md'],
      active: '/docs/a.md'
    })
    let releaseRead!: (value: unknown) => void
    readSessionSnapshot.mockReturnValue(new Promise((resolve) => { releaseRead = resolve }))

    const running = startup.startStartupSession()
    await vi.waitFor(() => expect(buffered.getSessionRestoreState()).toBe('restoring'))
    project.OPEN_PROJECT('/new', { scheduleBufferUpdate: false })
    releaseRead({
      version: 1,
      project: '/docs/project',
      tabs: ['/docs/a.md'],
      active: '/docs/a.md'
    })
    await running

    expect(project.projectTree?.pathname).toBe('/new')
  })

  it('recovers writes and a fallback tab after a failed close', async() => {
    const { startup, editor, buffered } = await setup()
    buffered.beginSessionRestore()
    buffered.abortSessionRestore()
    editor.tabs = []

    startup.recoverAfterFailedClose()

    expect(editor.tabs).toHaveLength(1)
    expect(buffered.getSessionRestoreState()).toBe('ready')
  })

  it('marks a normal project open during restore as a user change', async() => {
    const { project, buffered } = await setup({ startUpAction: 'blank' })
    buffered.beginSessionRestore()
    project.OPEN_PROJECT('/new', { scheduleBufferUpdate: true })
    buffered.finishSessionRestore()

    await expect(buffered.flushFinalSessionSnapshot()).resolves.toBe('written')
  })

  it('does not roll back a newer project when an older scan fails', async() => {
    const { startup, project } = await setup({
      project: '/docs/project',
      tabs: ['/docs/a.md'],
      active: '/docs/a.md'
    })
    project.projectTree = { pathname: '/previous', name: 'previous' } as unknown as NonNullable<typeof project.projectTree>
    let releaseScan!: (value: boolean) => void
    loadProjectTreeForRestore.mockReturnValue(new Promise((resolve) => { releaseScan = resolve }))

    const running = startup.startStartupSession()
    await vi.waitFor(() => expect(loadProjectTreeForRestore).toHaveBeenCalled())
    project.OPEN_PROJECT('/new', { scheduleBufferUpdate: false })
    expect(project.projectTree?.pathname).toBe('/new')

    releaseScan(false)
    await running

    expect(project.projectTree?.pathname).toBe('/new')
  })

  it('rolls the project root back when the scan fails', async() => {
    const { startup, project, editor } = await setup({
      project: '/docs/project',
      tabs: ['/docs/a.md'],
      active: '/docs/a.md'
    })
    project.projectTree = { pathname: '/previous', name: 'previous' } as unknown as NonNullable<typeof project.projectTree>
    loadProjectTreeForRestore.mockResolvedValue(false)

    await startup.startStartupSession()

    expect(project.projectTree?.pathname).toBe('/previous')
    expect(editor.tabs.map((tab) => tab.pathname)).toEqual(['/docs/a.md'])
    expect(notify).toHaveBeenCalledOnce()
  })

  it('opens an explicit directory as a project and lets it override the startup directory', async() => {
    const { startup, project, requests } = await setup({
      project: '/old',
      startUpAction: 'openLastFolder',
      initialPaths: ['/docs/project']
    })

    await startup.startStartupSession()
    await requests.drainOpenRequests()

    expect(project.projectTree?.pathname).toBe('/docs/project')
    expect(loadProjectTreeForRestore).toHaveBeenCalledWith('/docs/project', {
      silent: true,
      isCurrent: expect.any(Function)
    })
  })

  it('opens CLI/file-association paths through the same serial queue', async() => {
    const { startup, editor, requests } = await setup({
      initialPaths: ['/docs/cli.md'],
      startUpAction: 'blank'
    })

    await startup.startStartupSession()
    await requests.drainOpenRequests()

    expect(editor.tabs.map((tab) => tab.pathname)).toEqual(['/docs/cli.md'])
    expect(editor.currentFile?.pathname).toBe('/docs/cli.md')
  })

  it('keeps the old snapshot when close happens during a pending restore read', async() => {
    const { startup, buffered } = await setup()
    let release!: (value: null) => void
    readSessionSnapshot.mockReturnValue(new Promise((resolve) => { release = resolve }))

    const running = startup.startStartupSession()
    await vi.waitFor(() => expect(buffered.getSessionRestoreState()).toBe('restoring'))

    await expect(buffered.flushFinalSessionSnapshot()).resolves.toBe('skipped')
    expect(writeSessionSnapshot).not.toHaveBeenCalled()
    release(null)
    await running
  })

  it('does not read or restore the snapshot when this process already restored once', async() => {
    const { startup, editor } = await setup({ tabs: ['/docs/a.md'], active: '/docs/a.md' })
    Object.assign(window, { __MT_RESTORE_SESSION__: false })

    await startup.startStartupSession()

    expect(readSessionSnapshot).not.toHaveBeenCalled()
    expect(writeSessionSnapshot).not.toHaveBeenCalled()
    expect(editor.tabs).toHaveLength(1)
    expect(editor.tabs[0]?.pathname).toBe('')
  })

  it('reports project and file failures in one notification', async() => {
    const { startup } = await setup({
      tabs: ['/docs/a.md', '/docs/b.md'],
      fail: ['/docs/a.md'],
      project: '/gone'
    })
    vi.mocked(window.fileUtils.isDirectory).mockResolvedValue(false)

    await startup.startStartupSession()

    expect(notify).toHaveBeenCalledOnce()
    expect(notify.mock.calls[0]?.[0]).toMatchObject({ type: 'warning' })
    expect(notify.mock.calls[0]?.[0].message).toContain('2')
  })

  it('opens explicit A, B, A as two tabs and keeps the last A active', async() => {
    const { startup, editor, requests } = await setup({
      tabs: ['/docs/a.md', '/docs/b.md'],
      active: '/docs/a.md'
    })

    await startup.startStartupSession()
    const loadedBefore = openFileAsTab.mock.calls.length
    requests.enqueueOpenPaths(['/docs/a.md', '/docs/b.md', '/docs/a.md'])
    await requests.drainOpenRequests()

    expect(editor.tabs.map((tab) => tab.pathname)).toEqual(['/docs/a.md', '/docs/b.md'])
    expect(editor.currentFile?.pathname).toBe('/docs/a.md')
    expect(openFileAsTab).toHaveBeenCalledTimes(loadedBefore)
  })
})
