import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const notify = vi.hoisted(() => vi.fn())
vi.mock('@/services/notification', () => ({
  default: { notify }
}))

vi.hoisted(() => {
  const w = globalThis as unknown as {
    window?: {
      path?: {
        sep: string
        dirname: (p: string) => string
        basename: (p: string) => string
        normalize: (p: string) => string
      }
      electron?: {
        clipboard: { writeText: (s: string) => void }
        shell: {
          openExternal: (url: string) => void
          showItemInFolder: (path: string) => void
        }
        ipcRenderer: {
          send: (...args: unknown[]) => void
          on: (...args: unknown[]) => void
          invoke: (...args: unknown[]) => void
        }
      }
    }
  }
  w.window ??= {}
  w.window.path ??= {
    sep: '/',
    dirname: (p: string) => p.split('/').slice(0, -1).join('/'),
    basename: (p: string) => p.split('/').pop() ?? '',
    normalize: (p: string) => p
  }
  w.window.electron ??= {
    clipboard: { writeText: () => {} },
    shell: { openExternal: () => {}, showItemInFolder: () => {} },
    ipcRenderer: { send: () => {}, on: () => {}, invoke: () => Promise.resolve() }
  }
})

import { useEditorStore } from '@/store/editor'
import { useAutoUpdatesStore } from '@/store/autoUpdates'
import { useNotificationStore } from '@/store/notification'

const handlers: Record<string, (...args: unknown[]) => unknown> = {}

const setupWindow = () => {
  Object.keys(handlers).forEach((key) => delete handlers[key])
  const send = vi.fn()
  const openExternal = vi.fn()
  const showItemInFolder = vi.fn()
  const writeText = vi.fn()
  window.electron = {
    clipboard: { writeText },
    shell: { openExternal, showItemInFolder },
    ipcRenderer: {
      send,
      invoke: vi.fn().mockResolvedValue(undefined),
      on: vi.fn((event: string, handler: (...args: unknown[]) => unknown) => {
        handlers[event] = handler
      })
    }
  } as never
  return { send, openExternal, showItemInFolder, writeText }
}

const flush = async(): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
}

describe('notification confirmation callers', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    notify.mockReset()
    Object.keys(handlers).forEach((key) => delete handlers[key])
  })

  it('only opens the Pandoc install page after confirmation', async() => {
    const { openExternal } = setupWindow()
    const store = useNotificationStore()
    store.listenForNotification()

    notify.mockResolvedValueOnce(false)
    await (handlers['mt::pandoc-not-exists'] as (...args: unknown[]) => Promise<void>)({}, {})
    expect(openExternal).not.toHaveBeenCalled()

    notify.mockResolvedValueOnce(true)
    await (handlers['mt::pandoc-not-exists'] as (...args: unknown[]) => Promise<void>)({}, {})
    expect(openExternal).toHaveBeenCalledWith('http://pandoc.org')
  })

  it('only reveals an exported file after confirmation', async() => {
    const { showItemInFolder } = setupWindow()
    useEditorStore().LISTEN_FOR_EXPORT_SUCCESS()

    notify.mockResolvedValueOnce(false)
    await (handlers['mt::export-success'] as (...args: unknown[]) => Promise<void>)({}, { filePath: '/docs/out.pdf' })
    expect(showItemInFolder).not.toHaveBeenCalled()

    notify.mockResolvedValueOnce(true)
    await (handlers['mt::export-success'] as (...args: unknown[]) => Promise<void>)({}, { filePath: '/docs/out.pdf' })
    expect(showItemInFolder).toHaveBeenCalledWith('/docs/out.pdf')
  })

  it('only copies a deletion URL after confirmation', async() => {
    const { writeText } = setupWindow()
    const store = useEditorStore()

    notify.mockResolvedValueOnce(false)
    store.SHOW_IMAGE_DELETION_URL('https://example.test/delete')
    await flush()
    expect(writeText).not.toHaveBeenCalled()

    notify.mockResolvedValueOnce(true)
    store.SHOW_IMAGE_DELETION_URL('https://example.test/delete')
    await flush()
    expect(writeText).toHaveBeenCalledWith('https://example.test/delete')
  })

  it('sends the auto-update answer as a boolean decision', async() => {
    const { send } = setupWindow()
    useAutoUpdatesStore().LISTEN_FOR_UPDATE()

    notify.mockResolvedValueOnce(false)
    await (handlers['mt::UPDATE_AVAILABLE'] as (...args: unknown[]) => Promise<void>)({}, 'v2')
    expect(send).toHaveBeenLastCalledWith('mt::NEED_UPDATE', { needUpdate: false })

    notify.mockResolvedValueOnce(true)
    await (handlers['mt::UPDATE_AVAILABLE'] as (...args: unknown[]) => Promise<void>)({}, 'v2')
    expect(send).toHaveBeenLastCalledWith('mt::NEED_UPDATE', { needUpdate: true })
  })
})
