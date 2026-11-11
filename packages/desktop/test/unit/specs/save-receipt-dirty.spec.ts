import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const ipcHandlers = new Map<string, (...args: unknown[]) => void>()

vi.hoisted(() => {
  const w = globalThis as unknown as {
    window?: {
      path?: { sep: string; dirname: (p: string) => string }
      fileUtils?: { isSamePathSync: (a: string, b: string) => boolean }
      electron?: {
        clipboard: { writeText: (s: string) => void }
        ipcRenderer: {
          send: (...a: unknown[]) => void
          on: (channel: string, cb: (...args: unknown[]) => void) => void
        }
      }
    }
  }
  w.window ??= {}
  w.window.path ??= { sep: '/', dirname: (p: string) => p }
  w.window.fileUtils ??= { isSamePathSync: (a, b) => a === b }
  w.window.electron ??= {
    clipboard: { writeText: () => {} },
    ipcRenderer: { send: () => {}, on: () => {} }
  }
})

vi.mock('@/services/notification', () => ({
  default: { notify: vi.fn(), name: 'notify' }
}))

import { useEditorStore } from '@/store/editor'
import { getOptionsFromState } from '@/store/help'

// A save can land while the user is still typing. The bytes belong to the old
// snapshot, but the new path/encoding are real; only the dirty flag must stay.
describe('stale save receipts update location without clearing dirty', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    ipcHandlers.clear()
    window.electron.ipcRenderer.on = ((channel: string, cb: (...args: unknown[]) => void) => {
      ipcHandlers.set(channel, cb)
      return () => {}
    }) as typeof window.electron.ipcRenderer.on
  })

  const makeTab = (store: ReturnType<typeof useEditorStore>) => {
    const tab = {
      id: 'tab-1',
      filename: 'a.md',
      pathname: '/x/a.md',
      markdown: 'saved snapshot',
      encoding: { encoding: 'gbk', isBom: false },
      trimTrailingNewline: 0,
      isSaved: false,
      lastSavedHistoryId: 7,
      history: {
        stack: [{ id: 1 }, { id: 2 }, { id: 3 }],
        lastEditIndex: 2,
        lastInitIndex: -1
      }
    }
    store.tabs = [tab] as unknown as typeof store.tabs
    store.tabIdToIndex = { 'tab-1': 0 }
    return tab
  }

  it('records the current history entry in the save request', () => {
    const store = useEditorStore()
    const tab = makeTab(store)

    expect(getOptionsFromState(tab as never).historyId).toBe(3)
  })

  it('applies a dirty Save As path and encoding', () => {
    const store = useEditorStore()
    const tab = makeTab(store)
    store.LISTEN_FOR_SET_PATHNAME()

    ipcHandlers.get('mt::set-pathname')?.({}, {
      id: 'tab-1',
      pathname: '/x/b.md',
      filename: 'b.md',
      encoding: { encoding: 'utf8', isBom: false },
      isSaved: false,
      historyId: 42
    })

    expect(tab.pathname).toBe('/x/b.md')
    expect(tab.filename).toBe('b.md')
    expect(tab.encoding).toEqual({ encoding: 'utf8', isBom: false })
    expect(tab.isSaved).toBe(false)
    expect(tab.lastSavedHistoryId).toBe(42)
  })

  it('applies a dirty conversion encoding without marking the tab saved', () => {
    const store = useEditorStore()
    const tab = makeTab(store)
    store.LISTEN_FOR_SET_PATHNAME()

    ipcHandlers.get('mt::tab-saved')?.({}, 'tab-1', { encoding: 'utf8', isBom: false }, false, 42)

    expect(tab.encoding).toEqual({ encoding: 'utf8', isBom: false })
    expect(tab.isSaved).toBe(false)
    expect(tab.lastSavedHistoryId).toBe(42)
  })

  it('clears dirty at the written history entry after undoing past later edits', () => {
    const store = useEditorStore()
    const tab = makeTab(store)
    store.LISTEN_FOR_SET_PATHNAME()
    ipcHandlers.get('mt::tab-saved')?.({}, 'tab-1', { encoding: 'utf8', isBom: false }, false, 2)

    expect(tab.lastSavedHistoryId).toBe(2)
    expect(tab.isSaved).toBe(false)

    store.LISTEN_FOR_CONTENT_CHANGE({
      id: 'tab-1',
      markdown: 'B',
      history: {
        stack: [{ id: 1 }, { id: 2 }, { id: 3 }],
        index: 1,
        lastEditIndex: 1,
        lastInitIndex: -1
      }
    })
    expect(tab.isSaved).toBe(true)

    store.LISTEN_FOR_CONTENT_CHANGE({
      id: 'tab-1',
      markdown: 'A',
      history: {
        stack: [{ id: 1 }, { id: 2 }, { id: 3 }],
        index: 0,
        lastEditIndex: 0,
        lastInitIndex: -1
      }
    })
    expect(tab.isSaved).toBe(false)
  })
})
