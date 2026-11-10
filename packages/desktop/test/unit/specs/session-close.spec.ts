// The session snapshot builder and the close-time seal. These are the two
// places where a mistake loses data rather than merely misplacing a tab.

import { describe, expect, it, beforeEach, vi } from 'vitest'

const writeSessionSnapshot = vi.fn()
const drainSessionWrites = vi.fn()
const readSessionSnapshot = vi.fn()

vi.mock('@/tauri-bridge/session', () => ({
  writeSessionSnapshot: (...args: unknown[]) => writeSessionSnapshot(...args),
  drainSessionWrites: (...args: unknown[]) => drainSessionWrites(...args),
  readSessionSnapshot: (...args: unknown[]) => readSessionSnapshot(...args)
}))

const tab = (path: string, id = path) => ({
  id,
  filename: path ? path.split('/').pop() : 'Untitled-1',
  pathname: path,
  markdown: path ? `# ${path}` : '',
  isSaved: true,
  encoding: { encoding: 'utf8', isBom: false },
  lineEnding: 'lf',
  adjustLineEndingOnSave: false,
  trimTrailingNewline: 1,
  history: {},
  cursor: null,
  scrollTop: 0,
  muyaIndexCursor: 0,
  notifications: []
})

const setup = async() => {
  vi.resetModules()
  Object.assign(window, {
    path: {
      sep: '/',
      normalize: (p: string) => p,
      dirname: (p: string) => p.split('/').slice(0, -1).join('/'),
      basename: (p: string) => p.split('/').pop()
    },
    fileUtils: {
      isSamePathSync: (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
    },
    electron: {
      ipcRenderer: {
        send: vi.fn(),
        on: vi.fn(),
        invoke: vi.fn()
      }
    }
  })

  const pinia = await import('pinia')
  pinia.setActivePinia(pinia.createPinia())
  const buffered = await import('@/store/bufferedState')
  const editor = (await import('@/store/editor')).useEditorStore()
  const project = (await import('@/store/project')).useProjectStore()
  buffered.resetSessionStateForTests()
  writeSessionSnapshot.mockReset().mockResolvedValue(true)
  drainSessionWrites.mockReset().mockResolvedValue(undefined)
  readSessionSnapshot.mockReset().mockResolvedValue(null)
  return { buffered, editor, project }
}

beforeEach(() => {
  writeSessionSnapshot.mockReset().mockResolvedValue(true)
  drainSessionWrites.mockReset().mockResolvedValue(undefined)
})

describe('building the session snapshot', () => {
  it('keeps only disk-backed paths, in tab order, plus the active path', async() => {
    const { buffered, editor, project } = await setup()
    editor.tabs = [tab('/docs/a.md'), tab('/docs/untitled', 'untitled'), tab('/docs/b.md')] as never
    editor.tabs[1]!.pathname = ''
    editor.currentFile = editor.tabs[0]!
    project.projectTree = { pathname: '/docs' } as never

    expect(buffered.createSessionSnapshot()).toEqual({
      version: 1,
      project: '/docs',
      tabs: ['/docs/a.md', '/docs/b.md'],
      active: '/docs/a.md'
    })
  })

  it('does not persist an active tab that is not in the snapshot', async() => {
    const { buffered, editor } = await setup()
    editor.tabs = [tab('/docs/a.md')] as never
    editor.currentFile = tab('/docs/other.md', 'other') as never

    expect(buffered.createSessionSnapshot()).toEqual({
      version: 1,
      project: null,
      tabs: ['/docs/a.md'],
      active: null
    })
  })

  it('writes an empty structure when the last path tab is gone', async() => {
    const { buffered, editor, project } = await setup()
    editor.tabs = [tab('', 'draft')] as never
    editor.currentFile = editor.tabs[0]!
    project.projectTree = null

    expect(buffered.createSessionSnapshot()).toEqual({
      version: 1,
      project: null,
      tabs: [],
      active: null
    })
  })
})

describe('sealing the snapshot for close', () => {
  it('drains earlier writes, then writes the final structure', async() => {
    const { buffered, editor } = await setup()
    editor.tabs = [tab('/docs/a.md')] as never
    editor.currentFile = editor.tabs[0]!

    await expect(buffered.flushFinalSessionSnapshot()).resolves.toBe('written')
    expect(drainSessionWrites).toHaveBeenCalledOnce()
    expect(writeSessionSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ tabs: ['/docs/a.md'], active: '/docs/a.md' })
    )
  })

  it('keeps the previous complete snapshot when close interrupts a restore', async() => {
    const { buffered } = await setup()
    buffered.beginSessionRestore()

    await expect(buffered.flushFinalSessionSnapshot()).resolves.toBe('skipped')
    expect(writeSessionSnapshot).not.toHaveBeenCalled()
    expect(buffered.getSessionRestoreState()).toBe('aborted')
  })

  it('keeps the old snapshot when a rebuilt window closes without changes', async() => {
    const { buffered, editor } = await setup()
    editor.tabs = [tab('', 'draft')] as never
    editor.currentFile = editor.tabs[0]!
    buffered.beginSessionRestore()
    buffered.preserveExistingSnapshotOnClose()
    buffered.finishSessionRestore()

    await expect(buffered.flushFinalSessionSnapshot()).resolves.toBe('skipped')
    expect(writeSessionSnapshot).not.toHaveBeenCalled()
  })

  it('writes after a rebuilt window changes the session', async() => {
    const { buffered, editor } = await setup()
    editor.tabs = [tab('', 'draft')] as never
    editor.currentFile = editor.tabs[0]!
    buffered.beginSessionRestore()
    buffered.preserveExistingSnapshotOnClose()
    buffered.finishSessionRestore()

    await buffered.sendBufferedState()
    await expect(buffered.flushFinalSessionSnapshot()).resolves.toBe('written')
    expect(writeSessionSnapshot).toHaveBeenCalled()
  })

  it('does not mark the session changed for layout-only edits', async() => {
    const { buffered, editor } = await setup()
    editor.tabs = [tab('', 'draft')] as never
    editor.currentFile = editor.tabs[0]!
    buffered.beginSessionRestore()
    buffered.preserveExistingSnapshotOnClose()
    buffered.finishSessionRestore()
    const layout = (await import('@/store/layout')).useLayoutStore()

    layout.TOGGLE_LAYOUT_ENTRY('showSideBar')
    await expect(buffered.flushFinalSessionSnapshot()).resolves.toBe('skipped')
    expect(writeSessionSnapshot).not.toHaveBeenCalled()
  })

  it('queues A again while B is in flight instead of treating it as written', async() => {
    const { buffered, editor } = await setup()
    editor.tabs = [tab('/docs/a.md')] as never
    editor.currentFile = editor.tabs[0]!

    const writes: Array<{ tabs: string[]; resolve: (ok: boolean) => void }> = []
    writeSessionSnapshot.mockImplementation((snapshot: { tabs: string[] }) =>
      new Promise<boolean>((resolve) => {
        writes.push({ tabs: snapshot.tabs, resolve })
      })
    )

    const first = buffered.sendBufferedState()
    await vi.waitFor(() => expect(writes).toHaveLength(1))
    writes[0]!.resolve(true)
    await first

    editor.tabs = [tab('/docs/b.md')] as never
    editor.currentFile = editor.tabs[0]!
    const second = buffered.sendBufferedState()
    await vi.waitFor(() => expect(writes).toHaveLength(2))

    editor.tabs = [tab('/docs/a.md')] as never
    editor.currentFile = editor.tabs[0]!
    const third = buffered.sendBufferedState()
    await vi.waitFor(() => expect(writes).toHaveLength(3))

    writes[1]!.resolve(true)
    await second
    writes[2]!.resolve(true)
    await third

    expect(writes.map((write) => write.tabs[0])).toEqual([
      '/docs/a.md',
      '/docs/b.md',
      '/docs/a.md'
    ])
  })

  it('writes after a user change made while restore writes were suppressed', async() => {
    const { buffered, editor } = await setup()
    editor.tabs = [tab('/docs/a.md')] as never
    editor.currentFile = editor.tabs[0]!
    buffered.beginSessionRestore()
    buffered.preserveExistingSnapshotOnClose()
    buffered.finishSessionRestore()

    buffered.noteUserSessionChange()
    await expect(buffered.flushFinalSessionSnapshot()).resolves.toBe('written')
    expect(writeSessionSnapshot).toHaveBeenCalled()
  })

  it('reports a failed final write without throwing out of the close path', async() => {
    const { buffered, editor } = await setup()
    editor.tabs = [tab('/docs/a.md')] as never
    editor.currentFile = editor.tabs[0]!
    writeSessionSnapshot.mockResolvedValue(false)

    await expect(buffered.flushFinalSessionSnapshot()).resolves.toBe('failed')
  })
})
