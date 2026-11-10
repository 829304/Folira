// Auto-save must never convert a legacy document silently. The save prompt is
// the only place that may rewrite it as UTF-8.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

vi.hoisted(() => {
  const w = globalThis as unknown as {
    window?: {
      path?: { sep: string; dirname: (p: string) => string }
      electron?: {
        clipboard: { writeText: (s: string) => void }
        ipcRenderer: { send: (...a: unknown[]) => void; on: (...a: unknown[]) => void }
      }
    }
  }
  w.window ??= {}
  w.window.path ??= { sep: '/', dirname: (p: string) => p }
  w.window.electron ??= {
    clipboard: { writeText: () => {} },
    ipcRenderer: { send: () => {}, on: () => {} }
  }
})

vi.mock('@/services/notification', () => ({
  default: { notify: vi.fn(), name: 'notify' }
}))

import { useEditorStore } from '@/store/editor'
import { usePreferencesStore } from '@/store/preferences'

const makeTab = (encoding: string) => ({
  id: 'tab-1',
  filename: 'a.md',
  pathname: '/x/a.md',
  markdown: 'hello',
  trimTrailingNewline: 0,
  isSaved: true,
  encoding: { encoding, isBom: false },
  lastSavedHistoryId: 7,
  history: { stack: [{ id: 7 }], lastEditIndex: 0, lastInitIndex: -1 }
})

describe('auto-save and legacy encodings', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  it('does not schedule a write for a legacy document', () => {
    const store = useEditorStore()
    const preferences = usePreferencesStore()
    preferences.autoSave = true
    const tab = makeTab('gbk')
    store.tabs = [tab] as unknown as typeof store.tabs
    store.tabIdToIndex = { 'tab-1': 0 }
    const autoSave = vi.spyOn(store, 'HANDLE_AUTO_SAVE').mockImplementation(() => {})

    store.LISTEN_FOR_CONTENT_CHANGE({ id: 'tab-1', markdown: 'hello world' })

    expect(tab.isSaved).toBe(false)
    expect(autoSave).not.toHaveBeenCalled()
  })

  it('still schedules a write for UTF-8', () => {
    const store = useEditorStore()
    const preferences = usePreferencesStore()
    preferences.autoSave = true
    const tab = makeTab('utf8')
    store.tabs = [tab] as unknown as typeof store.tabs
    store.tabIdToIndex = { 'tab-1': 0 }
    const autoSave = vi.spyOn(store, 'HANDLE_AUTO_SAVE').mockImplementation(() => {})

    store.LISTEN_FOR_CONTENT_CHANGE({ id: 'tab-1', markdown: 'hello world' })

    expect(autoSave).toHaveBeenCalledOnce()
  })
})
