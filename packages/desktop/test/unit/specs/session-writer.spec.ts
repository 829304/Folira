// The session file itself: whitelist, atomic-write bridge, and the promise
// queue that must stay usable after one failed background write.

import { describe, expect, it, beforeEach, vi } from 'vitest'

const invoke = vi.fn()
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => invoke(...args) }))

const load = async() => {
  vi.resetModules()
  return import('../../../src/renderer/src/tauri-bridge/session')
}

describe('session snapshot storage', () => {
  beforeEach(() => {
    invoke.mockReset()
    invoke.mockResolvedValue(undefined)
  })

  it('writes only the whitelisted fields through the atomic file command', async() => {
    const session = await load()
    session.initSessionStore('/data')

    const ok = await session.writeSessionSnapshot({
      version: 1,
      project: '/docs/project',
      tabs: ['/docs/a.md', '/docs/b.md'],
      active: '/docs/a.md',
      // An old broad snapshot field must not be copied through.
      editor: { tabs: [{ markdown: 'secret' }] }
    })

    expect(ok).toBe(true)
    expect(invoke).toHaveBeenCalledWith('write_file', {
      path: expect.stringContaining('session.json'),
      data: JSON.stringify({
        version: 1,
        project: '/docs/project',
        tabs: ['/docs/a.md', '/docs/b.md'],
        active: '/docs/a.md'
      })
    })
  })

  it('reads the whitelist and drops fields from another schema', async() => {
    const session = await load()
    session.initSessionStore('/data')
    invoke.mockResolvedValue(
      JSON.stringify({
        version: 1,
        project: '/docs/project',
        tabs: ['/docs/a.md', '/docs/a.md', '/docs/b.md'],
        active: '/docs/b.md',
        cursor: { block: 1 },
        layout: { showSideBar: false }
      })
    )

    expect(await session.readSessionSnapshot()).toEqual({
      version: 1,
      project: '/docs/project',
      tabs: ['/docs/a.md', '/docs/b.md'],
      active: '/docs/b.md'
    })
  })

  it('treats a missing, corrupt, or unsupported snapshot as absent', async() => {
    const session = await load()
    session.initSessionStore('/data')

    invoke.mockRejectedValueOnce(new Error('ENOENT'))
    expect(await session.readSessionSnapshot()).toBeNull()

    invoke.mockResolvedValueOnce('{not json')
    expect(await session.readSessionSnapshot()).toBeNull()

    invoke.mockResolvedValueOnce(JSON.stringify({ version: 99, tabs: [] }))
    expect(await session.readSessionSnapshot()).toBeNull()
  })

  it('keeps writing after a background write fails', async() => {
    const session = await load()
    session.initSessionStore('/data')
    invoke
      .mockRejectedValueOnce(new Error('disk full'))
      .mockResolvedValueOnce(undefined)

    const snapshot = {
      version: 1 as const,
      project: null,
      tabs: ['/docs/a.md'],
      active: '/docs/a.md'
    }

    expect(await session.writeSessionSnapshot(snapshot)).toBe(false)
    expect(await session.writeSessionSnapshot(snapshot)).toBe(true)
    expect(invoke.mock.calls.filter(([name]) => name === 'write_file')).toHaveLength(2)
  })

  it('serializes writes and drains the earlier one first', async() => {
    const session = await load()
    session.initSessionStore('/data')
    const order: string[] = []
    let release!: () => void
    const firstWrite = new Promise<void>((resolve) => { release = resolve })

    invoke.mockImplementation((name: string, args: { data: string }) => {
      if (name !== 'write_file') return Promise.resolve()
      const id = JSON.parse(args.data).tabs[0]
      order.push(`start:${id}`)
      if (id === '/docs/a.md') {
        return firstWrite.then(() => { order.push('end:a') })
      }
      order.push('end:b')
      return Promise.resolve()
    })

    const a = session.writeSessionSnapshot({
      version: 1, project: null, tabs: ['/docs/a.md'], active: null
    })
    const b = session.writeSessionSnapshot({
      version: 1, project: null, tabs: ['/docs/b.md'], active: null
    })

    await vi.waitFor(() => expect(order).toEqual(['start:/docs/a.md']))
    release()
    expect(await a).toBe(true)
    expect(await b).toBe(true)
    expect(order).toEqual(['start:/docs/a.md', 'end:a', 'start:/docs/b.md', 'end:b'])
  })
})
