// Closing tabs and windows that still hold unsaved work.
//
// The property worth guarding is narrow and absolute: nothing closes unless it
// reached disk or the user said to discard it. A tab closed after a failed save
// takes the edits with it, and there is no undo for that.

import { describe, it, expect, beforeEach, vi } from 'vitest'

const invoke = vi.fn()
const showSaveDialog = vi.fn()
const destroyWindow = vi.fn()

vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => invoke(...args) }))
vi.mock('@tauri-apps/plugin-dialog', () => ({
  save: (...args: unknown[]) => showSaveDialog(...args)
}))
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    destroy: (...args: unknown[]) => destroyWindow(...args),
    onCloseRequested: () => Promise.resolve(() => {})
  })
}))

const UTF8 = { encoding: 'utf8', isBom: false }

const unsaved = (id: string, pathname?: string) => ({
  id,
  filename: `${id}.md`,
  pathname,
  markdown: `content of ${id}`,
  options: { encoding: UTF8, lineEnding: 'lf' }
})

const load = async() => {
  vi.resetModules()
  const save = await import('../../../src/renderer/src/tauri-bridge/save')
  const window = await import('../../../src/renderer/src/tauri-bridge/window')
  const bus = (await import('../../../src/renderer/src/bus')).default
  return { ...save, ...window, bus }
}

/** Stand in for the dialog component, answering however the case needs. */
const answerWith = (
  bus: { on: (e: string, h: (p: unknown) => void) => void },
  event: string,
  choice: 'save' | 'dontSave' | 'cancel'
): void => {
  bus.on(event, (payload) => {
    ;(payload as { respond: (c: string) => void }).respond(choice)
  })
}

describe('closing tabs with unsaved changes', () => {
  beforeEach(() => {
    invoke.mockReset()
    showSaveDialog.mockReset()
    destroyWindow.mockReset()
    invoke.mockResolvedValue(undefined)
  })

  it('closes nothing when the user cancels', async() => {
    const { saveAndCloseTabs, UNSAVED_FILES_ASK_EVENT, bus } = await load()
    answerWith(bus, UNSAVED_FILES_ASK_EVENT, 'cancel')
    const dispatch = vi.fn()

    await saveAndCloseTabs([unsaved('a', '/docs/a.md')], dispatch)

    expect(invoke.mock.calls.some(([c]) => c === 'write_file')).toBe(false)
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('closes everything without writing when the user discards', async() => {
    const { saveAndCloseTabs, UNSAVED_FILES_ASK_EVENT, bus } = await load()
    answerWith(bus, UNSAVED_FILES_ASK_EVENT, 'dontSave')
    const dispatch = vi.fn()

    await saveAndCloseTabs([unsaved('a', '/docs/a.md'), unsaved('b', '/docs/b.md')], dispatch)

    expect(invoke.mock.calls.some(([c]) => c === 'write_file')).toBe(false)
    expect(dispatch).toHaveBeenCalledWith('mt::force-close-tabs-by-id', [['a', 'b']])
  })

  it('keeps a legacy tab open when the user cancels UTF-8 conversion', async() => {
    const { saveAndCloseTabs, UNSAVED_FILES_ASK_EVENT, ENCODING_CONVERSION_ASK_EVENT, bus } = await load()
    answerWith(bus, UNSAVED_FILES_ASK_EVENT, 'save')
    bus.on(ENCODING_CONVERSION_ASK_EVENT, (payload) => {
      ;(payload as { respond: (choice: string) => void }).respond('cancel')
    })
    const dispatch = vi.fn()
    const legacy = {
      ...unsaved('a', '/docs/a.md'),
      options: { encoding: { encoding: 'gbk', isBom: false }, lineEnding: 'lf' }
    }

    await saveAndCloseTabs([legacy], dispatch)

    expect(invoke.mock.calls.some(([command]) => command === 'write_file')).toBe(false)
    const forced = dispatch.mock.calls.filter(([command]) => command === 'mt::force-close-tabs-by-id')
    expect(forced.flatMap(([, args]) => args[0])).toEqual([])
  })

  it('does not force-close a tab edited after its save reached disk', async() => {
    const { saveAndCloseTabs, UNSAVED_FILES_ASK_EVENT, bus, noteDocumentRevision } = await load()
    answerWith(bus, UNSAVED_FILES_ASK_EVENT, 'save')
    let resolveWrite!: () => void
    const write = new Promise<void>((resolve) => { resolveWrite = resolve })
    invoke.mockImplementation((command: string) => command === 'write_file' ? write : Promise.resolve(undefined))
    noteDocumentRevision('a', 1)
    const dispatch = vi.fn()

    const closing = saveAndCloseTabs([
      { ...unsaved('a', '/docs/a.md'), options: { encoding: UTF8, lineEnding: 'lf', revision: 1 } }
    ], dispatch)
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('write_file', expect.anything()))
    noteDocumentRevision('a', 2)
    resolveWrite()
    await closing

    expect(dispatch).not.toHaveBeenCalledWith('mt::force-close-tabs-by-id', [['a']])
  })

  it('closes only the tabs that reached disk', async() => {
    const { saveAndCloseTabs, UNSAVED_FILES_ASK_EVENT, bus } = await load()
    answerWith(bus, UNSAVED_FILES_ASK_EVENT, 'save')
    invoke.mockImplementation((command: string, args: { path?: string }) => {
      if (command === 'write_file' && args.path === '/docs/b.md') {
        return Promise.reject(new Error('disk full'))
      }
      return Promise.resolve(undefined)
    })
    const dispatch = vi.fn()

    await saveAndCloseTabs([unsaved('a', '/docs/a.md'), unsaved('b', '/docs/b.md')], dispatch)

    const closed = dispatch.mock.calls.filter(([c]) => c === 'mt::force-close-tabs-by-id')
    expect(closed).toHaveLength(1)
    expect(closed[0][1]).toEqual([['a']])
    // The tab that failed is told so, and stays open.
    expect(dispatch.mock.calls.some(([c, args]) => c === 'mt::tab-save-failure' && args[0] === 'b'))
      .toBe(true)
  })

  it('leaves a tab open when its save dialog is dismissed', async() => {
    const { saveAndCloseTabs, UNSAVED_FILES_ASK_EVENT, bus } = await load()
    answerWith(bus, UNSAVED_FILES_ASK_EVENT, 'save')
    // No pathname, so saving needs a dialog — which the user then dismisses.
    showSaveDialog.mockResolvedValue(null)
    const dispatch = vi.fn()

    await saveAndCloseTabs([unsaved('a')], dispatch)

    const closed = dispatch.mock.calls.filter(([c]) => c === 'mt::force-close-tabs-by-id')
    expect(closed).toHaveLength(1)
    expect(closed[0][1]).toEqual([[]])
  })

  it('cancels the close when no dialog is mounted to answer', async() => {
    // A window still booting has no dialog listening. Hanging forever would
    // leave the tab unclosable with no explanation.
    const { saveAndCloseTabs } = await load()
    const dispatch = vi.fn()

    await saveAndCloseTabs([unsaved('a', '/docs/a.md')], dispatch)

    expect(dispatch).not.toHaveBeenCalled()
  })
})

describe('closing the window with unsaved changes', () => {
  beforeEach(() => {
    invoke.mockReset()
    showSaveDialog.mockReset()
    destroyWindow.mockReset()
    invoke.mockResolvedValue(undefined)
  })

  it('stays open when a save fails', async() => {
    const { closeWindowConfirm, UNSAVED_FILES_ASK_EVENT, bus } = await load()
    answerWith(bus, UNSAVED_FILES_ASK_EVENT, 'save')
    invoke.mockRejectedValue(new Error('disk full'))

    await closeWindowConfirm([unsaved('a', '/docs/a.md')], vi.fn())

    // Upstream closed regardless, discarding the edits the user had just asked
    // to keep. This build does not.
    expect(destroyWindow).not.toHaveBeenCalled()
  })

  it('keeps the window open when a legacy conversion is cancelled', async() => {
    const { closeWindowConfirm, UNSAVED_FILES_ASK_EVENT, ENCODING_CONVERSION_ASK_EVENT, bus } = await load()
    answerWith(bus, UNSAVED_FILES_ASK_EVENT, 'save')
    bus.on(ENCODING_CONVERSION_ASK_EVENT, (payload) => {
      ;(payload as { respond: (choice: string) => void }).respond('cancel')
    })
    const legacy = {
      ...unsaved('a', '/docs/a.md'),
      options: { encoding: { encoding: 'gbk', isBom: false }, lineEnding: 'lf' }
    }

    await closeWindowConfirm([legacy], vi.fn())

    expect(destroyWindow).not.toHaveBeenCalled()
  })

  it('keeps the window open when an edit lands after the save was written', async() => {
    const { closeWindowConfirm, UNSAVED_FILES_ASK_EVENT, bus, noteDocumentRevision } = await load()
    answerWith(bus, UNSAVED_FILES_ASK_EVENT, 'save')
    let resolveWrite!: () => void
    const write = new Promise<void>((resolve) => { resolveWrite = resolve })
    invoke.mockImplementation((command: string) => command === 'write_file' ? write : Promise.resolve(undefined))
    noteDocumentRevision('a', 1)

    const closing = closeWindowConfirm([
      { ...unsaved('a', '/docs/a.md'), options: { encoding: UTF8, lineEnding: 'lf', revision: 1 } }
    ], vi.fn())
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('write_file', expect.anything()))
    noteDocumentRevision('a', 2)
    resolveWrite()

    await closing
    expect(destroyWindow).not.toHaveBeenCalled()
  })

  it('closes once everything is written', async() => {
    const { closeWindowConfirm, UNSAVED_FILES_ASK_EVENT, bus } = await load()
    answerWith(bus, UNSAVED_FILES_ASK_EVENT, 'save')

    await closeWindowConfirm([unsaved('a', '/docs/a.md')], vi.fn())

    expect(destroyWindow).toHaveBeenCalled()
  })

  it('waits for confirmed draft cleanup and resumes if that cleanup fails', async() => {
    const bridge = await load()
    answerWith(bridge.bus, bridge.UNSAVED_FILES_ASK_EVENT, 'dontSave')
    const files = [unsaved('a', '/docs/a.md')]
    const resume = vi.fn()
    bridge.setAfterCloseFailure(resume)
    const cleanup = vi.fn().mockRejectedValueOnce(new Error('draft cleanup failed'))
    bridge.setBeforeDraftClose(cleanup)
    await expect(bridge.closeWindowConfirm(files, vi.fn())).rejects.toThrow('draft cleanup failed')
    expect(cleanup).toHaveBeenCalledWith(files)
    expect(destroyWindow).not.toHaveBeenCalled()
    expect(resume).toHaveBeenCalledOnce()
    await bridge.closeWindowConfirm(files, vi.fn())
    expect(destroyWindow).toHaveBeenCalledOnce()
  })

  it('does not remove drafts when the close prompt is cancelled', async() => {
    const bridge = await load()
    answerWith(bridge.bus, bridge.UNSAVED_FILES_ASK_EVENT, 'cancel')
    const cleanup = vi.fn()
    bridge.setBeforeDraftClose(cleanup)
    await bridge.closeWindowConfirm([unsaved('a')], vi.fn())
    expect(cleanup).not.toHaveBeenCalled()
    expect(destroyWindow).not.toHaveBeenCalled()
  })

  it('closes without writing when the user discards', async() => {
    const { closeWindowConfirm, UNSAVED_FILES_ASK_EVENT, setBeforeDestroy, bus } = await load()
    answerWith(bus, UNSAVED_FILES_ASK_EVENT, 'dontSave')
    setBeforeDestroy(() => false)

    await closeWindowConfirm([unsaved('a', '/docs/a.md')], vi.fn())

    expect(invoke.mock.calls.some(([c]) => c === 'write_file')).toBe(false)
    expect(destroyWindow).toHaveBeenCalled()
  })
})

describe('closing waits for outstanding writes', () => {
  beforeEach(() => {
    invoke.mockReset()
    showSaveDialog.mockReset()
    destroyWindow.mockReset()
    invoke.mockResolvedValue(undefined)
  })

  it.each(['tabs', 'window'])('does not close %s while one file is still being written', async(target) => {
    const { saveAndCloseTabs, closeWindowConfirm, UNSAVED_FILES_ASK_EVENT, bus } = await load()
    answerWith(bus, UNSAVED_FILES_ASK_EVENT, 'save')
    let release!: () => void
    const pending = new Promise<void>((resolve) => { release = resolve })
    let started!: () => void
    const writing = new Promise<void>((resolve) => { started = resolve })
    invoke.mockImplementation((command: string, args: { path?: string }) => {
      if (command === 'write_file' && args.path === '/docs/b.md') {
        started()
        return pending
      }
      return Promise.resolve(undefined)
    })
    const dispatch = vi.fn()
    const close = target === 'tabs' ? saveAndCloseTabs : closeWindowConfirm
    const closing = close([unsaved('a', '/docs/a.md'), unsaved('b', '/docs/b.md')], dispatch)
    await writing

    expect(destroyWindow).not.toHaveBeenCalled()
    expect(dispatch.mock.calls.filter(([channel]) => channel === 'mt::force-close-tabs-by-id')).toEqual([])
    release()
    await closing
    if (target === 'tabs') {
      expect(dispatch).toHaveBeenCalledWith('mt::force-close-tabs-by-id', [['a', 'b']])
    } else {
      expect(destroyWindow).toHaveBeenCalledTimes(1)
    }
  })
})
