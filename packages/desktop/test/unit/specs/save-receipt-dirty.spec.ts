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
import { usePreferencesStore } from '@/store/preferences'
import bus from '@/bus'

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
      lineEnding: 'lf',
      adjustLineEndingOnSave: false,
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

  it.each([
    [0, 'Why??\r\n', 'Why??'],
    [1, 'Why??\n\n', 'Why??\n'],
    [0, 'Why?', 'Why?']
  ] as const)('only trims line breaks in mode %i for %j', (mode, input, expected) => {
    const store = useEditorStore()
    const tab = makeTab(store)
    tab.trimTrailingNewline = mode
    store.LISTEN_FOR_CONTENT_CHANGE({ id: tab.id, markdown: input })
    expect(tab.markdown).toBe(expected)
  })

  it('keeps unsaved text dirty after changing line endings and switching back', () => {
    const store = useEditorStore()
    const tab = makeTab(store)
    store.currentFile = store.tabs[0] ?? null
    store.SET_LINE_ENDING('crlf')
    expect(tab.isSaved).toBe(false)
    store.SET_LINE_ENDING('lf')
    expect(tab.isSaved).toBe(false)
    const close = vi.spyOn(store, 'CLOSE_UNSAVED_TAB').mockImplementation(() => {})
    store.CLOSE_TAB()
    expect(close).toHaveBeenCalledOnce()
  })

  it('does not treat a rename or move as a save receipt for pending edits', () => {
    const store = useEditorStore()
    const tab = makeTab(store)
    store.currentFile = store.tabs[0] ?? null
    store.LISTEN_FOR_SET_PATHNAME()
    store.SET_LINE_ENDING('crlf')
    ipcHandlers.get('mt::set-pathname')?.({}, {
      id: tab.id,
      pathname: '/other/moved.md',
      filename: 'moved.md',
      pathOnly: true
    })
    expect(tab.pathname).toBe('/other/moved.md')
    expect(tab.isSaved).toBe(false)
    expect(store.currentFile?.pendingNewlineOptions).toBeDefined()
    expect(tab.lastSavedHistoryId).toBe(7)
    store.SET_LINE_ENDING('lf')
    expect(tab.isSaved).toBe(false)
  })

  it('keeps changed output options dirty across undo until the save receipt', () => {
    const store = useEditorStore()
    const tab = makeTab(store)
    store.currentFile = store.tabs[0] ?? null
    store.LISTEN_FOR_SET_PATHNAME()
    ipcHandlers.get('mt::tab-saved')?.({}, tab.id)
    store.SET_LINE_ENDING('crlf')
    expect(tab.isSaved).toBe(false)
    store.SET_LINE_ENDING('lf')
    expect(tab.isSaved).toBe(true)
    store.SET_LINE_ENDING('crlf')
    const undo = () => store.LISTEN_FOR_CONTENT_CHANGE({
      id: tab.id,
      markdown: 'saved snapshot',
      history: { stack: [{ id: 3 }], index: 0, lastEditIndex: 0 }
    })
    undo()
    expect(tab.isSaved).toBe(false)
    ipcHandlers.get('mt::tab-saved')?.({}, tab.id)
    undo()
    expect(tab.isSaved).toBe(true)
  })

  it('applies the final newline to the next save even without another keystroke', () => {
    const store = useEditorStore()
    const tab = makeTab(store)
    store.currentFile = store.tabs[0] ?? null
    store.LISTEN_FOR_SET_FINAL_NEWLINE()
    try {
      bus.emit('mt::set-final-newline', 1)
      expect(tab.isSaved).toBe(false)
      expect(tab.markdown).toBe('saved snapshot\n')
    } finally {
      bus.off('mt::set-final-newline')
    }
  })

  it('restores the original trailing lines when reverting an unsaved option change', () => {
    const store = useEditorStore()
    const tab = makeTab(store)
    tab.markdown = 'Why??\n\n'
    tab.trimTrailingNewline = 2
    tab.isSaved = true
    store.currentFile = store.tabs[0] ?? null
    store.changeNewlineOptions({ trimTrailingNewline: 0 })
    expect(tab.markdown).toBe('Why??')
    expect(tab.isSaved).toBe(false)
    store.changeNewlineOptions({ trimTrailingNewline: 3 })
    expect(tab.markdown).toBe('Why??\n\n')
    expect(tab.isSaved).toBe(true)
  })

  it('only reschedules automatic writes for UTF-8, using the latest options', () => {
    const store = useEditorStore()
    const tab = makeTab(store)
    store.currentFile = store.tabs[0] ?? null
    usePreferencesStore().autoSave = true
    const autoSave = vi.spyOn(store, 'HANDLE_AUTO_SAVE').mockImplementation(() => {})
    store.SET_LINE_ENDING('crlf')
    expect(autoSave).not.toHaveBeenCalled()
    tab.encoding.encoding = 'utf8'
    store.changeNewlineOptions({ trimTrailingNewline: 1 })
    expect(autoSave).toHaveBeenCalledOnce()
    expect(autoSave.mock.calls[0]?.[0]).toMatchObject({
      markdown: 'saved snapshot\n',
      options: { trimTrailingNewline: 1, lineEnding: 'crlf', stateRevision: 2 }
    })
    store.LISTEN_FOR_CONTENT_CHANGE({
      id: tab.id,
      markdown: 'original',
      history: { stack: [{ id: 7 }], index: 0, lastEditIndex: 0 }
    })
    expect(tab.isSaved).toBe(false)
    expect(autoSave).toHaveBeenCalledTimes(2)
    expect(autoSave.mock.calls[1]?.[0].markdown).toBe('original\n')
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
