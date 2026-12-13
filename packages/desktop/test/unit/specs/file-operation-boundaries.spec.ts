import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const invoke = vi.fn()
const ask = vi.fn()
const open = vi.fn()
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => invoke(...args) }))
vi.mock('@tauri-apps/plugin-dialog', () => ({ ask, open }))
const deferred = () => {
  let release!: () => void
  const promise = new Promise<void>((resolve) => { release = resolve })
  return { promise, release }
}
beforeEach(() => {
  vi.resetModules()
  vi.useFakeTimers()
  Object.assign(window, { path: { sep: '/' }, electron: { ipcRenderer: { send: vi.fn(), on: vi.fn() } } })
  invoke.mockReset().mockResolvedValue(false)
  ask.mockReset().mockResolvedValue(false)
  open.mockReset().mockResolvedValue(null)
})
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() })
async function load() {
  const files = await import('@/tauri-bridge/files')
  const watches = await import('@/tauri-bridge/open-files')
  watches.trackOpenFile('/docs/old.md')
  await vi.advanceTimersByTimeAsync(200)
  return { ...files, ...watches }
}
const watched = () => invoke.mock.calls.filter(([command]) => command === 'watch_open_files').at(-1)?.[1].paths
const rename = { id: 'a', pathname: '/docs/old.md', newPathname: '/docs/new.md' }

describe('rename and move preserve tab and watch identity', () => {
  it('cancelling replacement leaves the original file and watch intact', async() => {
    const files = await load()
    invoke.mockResolvedValue(true)
    const dispatch = vi.fn()
    await files.renameOpenFile(rename, dispatch)
    expect(ask).toHaveBeenCalledOnce()
    expect(invoke.mock.calls.some(([command]) => command === 'move_path')).toBe(false)
    expect(dispatch).not.toHaveBeenCalled()
    expect(watched()).toEqual(['/docs/old.md'])
  })

  it('replaces only after explicit confirmation and follows the new path', async() => {
    const files = await load()
    invoke.mockResolvedValue(true)
    ask.mockResolvedValue(true)
    const dispatch = vi.fn()
    await files.renameOpenFile(rename, dispatch)
    await vi.advanceTimersByTimeAsync(200)
    expect(invoke).toHaveBeenCalledWith('move_path', { src: rename.pathname, dest: rename.newPathname })
    expect(dispatch).toHaveBeenCalledWith('mt::set-pathname', [{ id: 'a', pathname: '/docs/new.md', filename: 'new.md', pathOnly: true }])
    expect(watched()).toEqual(['/docs/new.md'])
  })

  it.each(['rename', 'move'] as const)('%s failure keeps the old watch and reports an error', async(action) => {
    const files = await load()
    invoke.mockImplementation((command: string) => command === (action === 'rename' ? 'move_path' : 'move_open_document')
      ? Promise.reject(new Error('permission denied'))
      : Promise.resolve(false))
    const dispatch = vi.fn()
    if (action === 'rename') await files.renameOpenFile(rename, dispatch)
    else await files.moveOpenFileTo(rename, dispatch)
    await vi.advanceTimersByTimeAsync(200)
    expect(watched()).toEqual(['/docs/old.md'])
    expect(dispatch).not.toHaveBeenCalledWith('mt::set-pathname', expect.anything())
    expect(dispatch).toHaveBeenCalledWith('mt::show-notification', [expect.objectContaining({ type: 'error', message: expect.stringContaining('permission denied') })])
  })

  it.each(['rename', 'move'] as const)('%s updates identity only after the filesystem operation completes', async(action) => {
    const files = await load()
    const move = deferred()
    let started!: () => void
    const moving = new Promise<void>((resolve) => { started = resolve })
    invoke.mockImplementation((command: string) => {
      if (command === 'move_path') { started(); return move.promise }
      if (command === 'move_open_document') { started(); return move.promise.then(() => '/other/new.md') }
      return Promise.resolve(false)
    })
    const dispatch = vi.fn()
    const task = action === 'rename' ? files.renameOpenFile(rename, dispatch) : files.moveOpenFileTo(rename, dispatch)
    await moving
    expect(dispatch).not.toHaveBeenCalled()
    expect(watched()).toEqual(['/docs/old.md'])
    move.release()
    await task
    await vi.advanceTimersByTimeAsync(200)
    expect(watched()).toEqual([action === 'rename' ? '/docs/new.md' : '/other/new.md'])
    if (action === 'move') {
      expect(invoke).toHaveBeenCalledWith('move_open_document', { src: rename.pathname })
      expect(invoke.mock.calls.some(([command]) => command === 'move_path')).toBe(false)
    }
    expect(dispatch).toHaveBeenCalledWith('mt::set-pathname', [expect.objectContaining({ pathOnly: true })])
  })

  it.each([null, '/docs/old.md'])('moving to %j does not touch the filesystem or tab', async(destination) => {
    const files = await load()
    invoke.mockResolvedValue(destination)
    const dispatch = vi.fn()
    await files.moveOpenFileTo(rename, dispatch)
    expect(invoke.mock.calls.some(([command]) => command === 'move_path')).toBe(false)
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('renaming to the existing name avoids both confirmation and IO', async() => {
    const files = await load()
    const dispatch = vi.fn()
    invoke.mockClear()
    await files.renameOpenFile({ ...rename, newPathname: rename.pathname }, dispatch)
    expect(invoke).not.toHaveBeenCalled()
    expect(ask).not.toHaveBeenCalled()
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('moving a draft without a path never opens a native save dialog', async() => {
    const files = await load()
    await files.moveOpenFileTo({ id: 'a', pathname: '' }, vi.fn())
    expect(invoke.mock.calls.some(([command]) => command === 'move_open_document')).toBe(false)
  })

  it('image selection returns the original Unicode path from the native picker', async() => {
    const files = await load()
    invoke.mockImplementation((command: string) =>
      Promise.resolve(command === 'pick_image_path' ? '/图片/截图 1.png' : false)
    )
    await expect(files.askForImagePath()).resolves.toBe('/图片/截图 1.png')
    expect(invoke).toHaveBeenCalledWith('pick_image_path')
    expect(open).not.toHaveBeenCalled()
  })

  it('cancelled image selection produces no image URL', async() => {
    const files = await load()
    invoke.mockImplementation((command: string) =>
      Promise.resolve(command === 'pick_image_path' ? null : false)
    )
    await expect(files.askForImagePath()).resolves.toBe('')
  })
})
