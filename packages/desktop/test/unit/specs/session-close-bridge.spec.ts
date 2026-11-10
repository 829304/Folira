// The bridge side of the close: the session flush must happen after a save and
// before destroy, and a failed final write must be visible before the window
// goes away without holding the close on the notification service.

import { describe, expect, it, beforeEach, vi } from 'vitest'

const invoke = vi.fn()
const destroy = vi.fn()
const message = vi.fn()
const saveDialog = vi.fn()

vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => invoke(...args) }))
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    destroy: (...args: unknown[]) => destroy(...args),
    onCloseRequested: () => Promise.resolve(() => {})
  })
}))
vi.mock('@tauri-apps/plugin-dialog', () => ({
  save: (...args: unknown[]) => saveDialog(...args),
  message: (...args: unknown[]) => message(...args)
}))
vi.mock('@tauri-apps/api/event', () => ({ emit: () => Promise.resolve() }))

const load = async() => {
  vi.resetModules()
  return import('../../../src/renderer/src/tauri-bridge/window')
}

beforeEach(() => {
  invoke.mockReset().mockResolvedValue(undefined)
  destroy.mockReset().mockResolvedValue(undefined)
  message.mockReset().mockResolvedValue(undefined)
})

describe('the session flush at window close', () => {
  it('refuses to destroy while the final unsaved guard says no', async() => {
    const bridge = await load()
    bridge.setBeforeCloseFlush(async() => 'written')
    bridge.setBeforeDestroy(() => false)

    await expect(bridge.closeWindow()).rejects.toThrow('unsaved editor changes')

    expect(destroy).not.toHaveBeenCalled()
  })

  it('allows an explicit discard to bypass the final unsaved guard', async() => {
    const bridge = await load()
    bridge.setBeforeCloseFlush(async() => 'written')
    bridge.setBeforeDestroy(() => false)

    await bridge.closeWindow(true)

    expect(destroy).toHaveBeenCalledOnce()
  })

  it('runs after writing the pending preferences and before destroy', async() => {
    const bridge = await load()
    const order: string[] = []
    invoke.mockImplementation(async(command: string) => {
      order.push(`invoke:${command}`)
    })
    destroy.mockImplementation(async() => { order.push('destroy') })
    bridge.setBeforeCloseFlush(async() => {
      order.push('session-flush')
      return 'written'
    })

    await bridge.closeWindow()

    const flush = order.indexOf('session-flush')
    const writePrefs = order.findIndex((entry) => entry === 'invoke:remember_window_state')
    const destroyAt = order.indexOf('destroy')
    expect(writePrefs).toBeGreaterThan(-1)
    expect(flush).toBeGreaterThan(writePrefs)
    expect(destroyAt).toBeGreaterThan(flush)
  })

  it('shows the native warning when the final snapshot write fails, then destroys', async() => {
    const bridge = await load()
    const order: string[] = []
    destroy.mockImplementation(async() => { order.push('destroy') })
    message.mockImplementation(async() => { order.push('message') })
    bridge.setBeforeCloseFlush(async() => 'failed')

    await bridge.closeWindow()

    expect(message).toHaveBeenCalledOnce()
    expect(order).toEqual(['message', 'destroy'])
  })

  it('does not ask for a warning when a restore-aborted close skips the write', async() => {
    const bridge = await load()
    bridge.setBeforeCloseFlush(async() => 'skipped')

    await bridge.closeWindow()

    expect(message).not.toHaveBeenCalled()
    expect(destroy).toHaveBeenCalledOnce()
  })

  it('tells the app to reopen session writes when destroy fails', async() => {
    const bridge = await load()
    const afterFailure = vi.fn()
    bridge.setAfterCloseFailure(afterFailure)
    destroy.mockRejectedValueOnce(new Error('destroy failed'))

    await expect(bridge.closeWindow()).rejects.toThrow('destroy failed')

    expect(afterFailure).toHaveBeenCalledOnce()
  })

  it('does not flush when the user cancels the unsaved-files dialog', async() => {
    const bridge = await load()
    const beforeClose = vi.fn().mockResolvedValue('written')
    bridge.setBeforeCloseFlush(beforeClose)

    // No dialog is mounted: askAboutUnsavedFiles answers cancel.
    await bridge.closeWindowConfirm(
      [{ id: 'a', filename: 'a.md', pathname: '/docs/a.md', markdown: 'x', options: {} }],
      vi.fn()
    )

    expect(beforeClose).not.toHaveBeenCalled()
    expect(destroy).not.toHaveBeenCalled()
  })
})
