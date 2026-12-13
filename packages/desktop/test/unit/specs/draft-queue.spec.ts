import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick, reactive } from 'vue'
import { createDraftController } from '../../../src/renderer/src/services/drafts'
import type { Draft } from '../../../src/shared/types/drafts'

const { invoke, notify } = vi.hoisted(() => ({ invoke: vi.fn(), notify: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('@/services/notification', () => ({ default: { notify } }))
vi.mock('@/i18n', () => ({ t: (key: string) => key }))
vi.mock('@/services/imageUploadTasks', () => ({
  materializePendingImageLocals: (id: string, text: string) => text.replace('upload-marker', id + '.png')
}))

const blank = (id: string) => ({
  id,
  filename: 'Untitled-1',
  pathname: '',
  markdown: '',
  isSaved: true,
  lineEnding: 'lf',
  trimTrailingNewline: 0,
  revision: 0,
  cursor: 0
})

describe('local draft write queue', () => {
  let tab: ReturnType<typeof blank>
  let controller: ReturnType<typeof createDraftController>
  const writes = (): Draft[] => invoke.mock.calls.filter(([key]) => key === 'draft_write')
    .map(([, args]) => args.draft)
  const edit = async(markdown: string) => {
    tab.markdown = markdown
    tab.isSaved = false
    tab.revision++
    await nextTick()
  }

  beforeEach(() => {
    vi.useFakeTimers()
    invoke.mockReset().mockResolvedValue(undefined)
    notify.mockReset()
    tab = reactive(blank('a'))
    const editor = reactive({ tabs: [tab], flushActiveEditor: vi.fn() })
    controller = createDraftController(editor as unknown as Parameters<typeof createDraftController>[0])
  })

  afterEach(() => {
    controller.stop()
    vi.useRealTimers()
  })

  it('debounces typing and materializes pending uploads without touching the buffer', async() => {
    await vi.advanceTimersByTimeAsync(5000)
    expect(invoke).not.toHaveBeenCalled()
    await edit('first')
    await vi.advanceTimersByTimeAsync(700)
    await edit('![x](upload-marker)')
    await vi.advanceTimersByTimeAsync(799)
    expect(writes()).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(writes()).toMatchObject([{ markdown: '![x](a.png)', pathname: null, version: 1 }])
    expect(tab.markdown).toBe('![x](upload-marker)')
    tab.cursor++
    await vi.advanceTimersByTimeAsync(6000)
    expect(writes()).toHaveLength(1)
  })

  it('bounds the wait during continuous input and flushes the last edit on blur', async() => {
    for (let i = 0; i < 10; i++) {
      await edit(String(i))
      await vi.advanceTimersByTimeAsync(500)
    }
    expect(writes().map(draft => draft.markdown)).toEqual(['9'])
    await edit('last')
    await controller.flush()
    expect(writes().map(draft => draft.markdown)).toEqual(['9', 'last'])
    expect(writes()[1].id).toBe(writes()[0].id)
  })

  it('waits for a native write before removing a saved draft and drops queued stale writes', async() => {
    let finish!: () => void
    invoke.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
    await edit('old')
    await vi.advanceTimersByTimeAsync(800)
    await edit('new')
    await vi.advanceTimersByTimeAsync(800)
    tab.isSaved = true
    await nextTick()
    expect(invoke).toHaveBeenCalledOnce()
    finish()
    await controller.flush()
    expect(invoke.mock.calls.map(([name]) => name)).toEqual(['draft_write', 'draft_remove'])
    expect(invoke.mock.calls[1][1]).toEqual({ id: writes()[0].id })
  })

  it('retries the newest text after a write error without flooding notifications', async() => {
    invoke.mockRejectedValueOnce(new Error()).mockRejectedValueOnce(new Error())
    await edit('one')
    await controller.flush()
    await edit('two')
    await controller.flush()
    await vi.advanceTimersByTimeAsync(5000)
    expect(writes().map(draft => draft.markdown)).toEqual(['one', 'two', 'two'])
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'draftRecovery.writeFailed' }))
    expect(tab.isSaved).toBe(false)
  })

  it('shares a scan, retries a failed read and retains a draft if explicit deletion fails', async() => {
    invoke.mockRejectedValueOnce(new Error())
    expect(await Promise.all([controller.load(), controller.load()])).toEqual([false, false])
    expect(invoke).toHaveBeenCalledOnce()
    const pending = { id: 'saved-before-crash' }
    invoke.mockResolvedValueOnce({ drafts: [pending], unreadable: 1 })
    expect(await controller.load()).toBe(true)
    invoke.mockRejectedValueOnce(new Error())
    await controller.discard([pending.id])
    expect(controller.pending.value).toEqual([pending])
    await controller.discard([pending.id])
    expect(controller.pending.value).toEqual([])
    expect(await controller.load()).toBe(true)
    expect(invoke).toHaveBeenCalledTimes(4)
  })

  it('does not attempt to delete a draft that was never persisted', async() => {
    await edit('cannot write to this directory')
    invoke.mockRejectedValueOnce(new Error('read only'))
    await controller.flush()
    await controller.prepareClose([tab.id])
    expect(invoke).toHaveBeenCalledOnce()
  })

  it('permits close with a retained copy only after explicit confirmation', async() => {
    await edit('already on disk')
    await controller.flush()
    tab.isSaved = true
    invoke.mockRejectedValue(new Error('read only'))
    const confirm = vi.fn().mockResolvedValue(true)
    await controller.prepareClose([], confirm)
    expect(confirm).toHaveBeenCalledOnce()
  })

  it('restores the same draft if removal blocks close and retries on the next close', async() => {
    await edit('do not lose this')
    await controller.flush()
    invoke.mockRejectedValueOnce(new Error())
    await expect(controller.prepareClose([tab.id])).rejects.toThrow('cleanup')
    controller.resume()
    await controller.flush()
    expect(writes()[1].id).toBe(writes()[0].id)
    await controller.prepareClose([tab.id])
    expect(invoke).toHaveBeenLastCalledWith('draft_remove', { id: writes()[0].id })
  })
})
