// Exercise the real Pinia store, save receipts and draft controller together.
// Only native storage, the picker and external file watchers are simulated.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import { useEditorStore } from '@/store/editor'
import { usePreferencesStore } from '@/store/preferences'
import { getOptionsFromState } from '@/store/help'
import { resetSessionStateForTests } from '@/store/bufferedState'
import { createDraftController } from '@/services/drafts'
import { saveDocument } from '@/tauri-bridge/save'
import type { Draft } from '@shared/types/drafts'

const invoke = vi.hoisted(() => {
  Object.assign(window, {
    path: {
      sep: '/',
      normalize: (path: string) => path,
      basename: (path: string) => path.split('/').pop(),
      dirname: (path: string) => path.split('/').slice(0, -1).join('/')
    },
    fileUtils: { isSamePathSync: (a: string, b: string) => !!a && a === b },
    electron: {
      process: { platform: 'linux', env: {} },
      clipboard: { writeText: vi.fn() },
      ipcRenderer: { send: vi.fn(), on: vi.fn(), invoke: vi.fn() }
    }
  })
  return vi.fn()
})
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('@/tauri-bridge/open-files', () => ({
  trackOpenFile: vi.fn(), untrackOpenFile: vi.fn(), takePendingOpenFiles: vi.fn()
}))
vi.mock('@/services/notification', () => ({ default: { notify: vi.fn() } }))

type Controller = ReturnType<typeof createDraftController>
const source = '/docs/original.md'
const original: Draft = {
  version: 1,
  id: 'ef91f925-8e2d-4263-abe2-74ce05116d32',
  pathname: source,
  filename: 'original.md',
  markdown: '未保存的内容',
  updatedAt: 1750000000000,
  lineEnding: 'crlf',
  trimTrailingNewline: 0,
  sourceVersion: { size: 10, mtimeMs: 1 }
}
const untitled: Draft = {
  ...original,
  id: '9caeaf61-d6ce-4719-a51c-4eb007cdebee',
  pathname: null,
  filename: 'Untitled-1',
  markdown: 'A second draft',
  sourceVersion: null
}

const disk = new Map<string, Draft>()
const handlers = new Map<string, (...args: unknown[]) => void>()
const dispatch = (name: string, args: unknown[]) => {
  handlers.get(name)?.({}, ...args)
  return handlers.has(name) ? 1 : 0
}
let editor: ReturnType<typeof useEditorStore>
let controller: Controller
let savePath: string | null
let writeDocument: (path: string) => Promise<void>

const current = () => {
  const tab = editor.currentFile
  if (!tab) throw new Error('expected a selected tab')
  return tab
}
const openOriginal = () => {
  editor.NEW_TAB_WITH_CONTENT({
    markdownDocument: { filename: 'original.md', pathname: source, markdown: 'disk version' }
  })
  return current()
}
const edit = (markdown: string) => {
  // CodeMirror reports source edits without a Muya history object.
  editor.LISTEN_FOR_CONTENT_CHANGE({ id: current().id, markdown })
}
const save = () => {
  const tab = current()
  return saveDocument({
    id: tab.id,
    filename: tab.filename,
    pathname: tab.pathname,
    markdown: tab.markdown,
    options: getOptionsFromState(tab)
  }, dispatch)
}
const flush = async() => {
  await nextTick()
  await controller.flush()
}

beforeEach(() => {
  setActivePinia(createPinia())
  resetSessionStateForTests()
  handlers.clear()
  disk.clear()
  savePath = null
  writeDocument = vi.fn().mockResolvedValue(undefined)
  invoke.mockReset().mockImplementation(async(command: string, args) => {
    switch (command) {
      case 'draft_list': return { drafts: [...disk.values()], unreadable: 0 }
      case 'draft_write':
        disk.set(args.draft.id, { ...args.draft })
        return
      case 'draft_remove':
        disk.delete(args.id)
        return
      case 'stat': return { size: 17, mtimeMs: 2 }
      case 'pick_save_path': return savePath
      case 'write_file': return writeDocument(args.path)
      default: throw new Error('unexpected native command ' + command)
    }
  })
  window.electron.ipcRenderer.on = ((name: string, handler: (...args: unknown[]) => void) => {
    handlers.set(name, handler)
    return () => handlers.delete(name)
  }) as typeof window.electron.ipcRenderer.on
  editor = useEditorStore()
  editor.LISTEN_FOR_SET_PATHNAME()
  editor.LISTEN_FOR_SAVE_CLOSE()
  usePreferencesStore().autoSave = false
  controller = createDraftController(editor)
})

afterEach(() => {
  controller.stop()
  resetSessionStateForTests()
})

describe('draft lifecycle across editor operations', () => {
  it('keeps the history switch independent from document saves', async() => {
    const tab = openOriginal()
    const prefs = usePreferencesStore()
    prefs.localHistory = false
    edit('private')
    await save()
    expect(invoke).toHaveBeenCalledWith('write_file', expect.objectContaining({ history: 'off' }))
    expect(tab.isSaved).toBe(true)
    prefs.localHistory = true
    edit('manual')
    await save()
    expect(invoke).toHaveBeenCalledWith('write_file', expect.objectContaining({ history: 'manual' }))
    edit('automatic')
    await saveDocument({
      id: tab.id,
      filename: tab.filename,
      pathname: tab.pathname,
      markdown: tab.markdown,
      options: { ...getOptionsFromState(tab), automatic: true }
    }, dispatch)
    expect(invoke).toHaveBeenCalledWith('write_file', expect.objectContaining({ history: 'auto' }))
    expect(tab.isSaved).toBe(true)
  })

  it('restores a previous version as an edit protected by draft recovery', async() => {
    const tab = openOriginal()
    const previous = getOptionsFromState(tab)
    editor.RESTORE_LOCAL_VERSION('版本一')
    await flush()
    expect(tab.markdown).toBe('版本一')
    expect(tab.pathname).toBe(source)
    expect(tab.isSaved).toBe(false)
    expect(getOptionsFromState(tab).stateRevision).toBeGreaterThan(previous.stateRevision)
    expect([...disk.values()]).toMatchObject([{ markdown: '版本一' }])
    expect(writeDocument).not.toHaveBeenCalled()
    editor.RESTORE_LOCAL_VERSION('')
    await flush()
    expect([...disk.values()]).toMatchObject([{ markdown: '' }])
  })

  it('recovers beside the original, keeps its draft ID, and clears only after a successful Save As', async() => {
    disk.set(original.id, original)
    const file = openOriginal()
    await controller.load()
    expect(controller.pending.value.map(draft => draft.id)).toEqual([original.id])
    await controller.recover([original.id])
    const copy = current()
    expect(copy).toMatchObject({
      isSaved: false,
      pathname: '',
      markdown: original.markdown,
      lineEnding: 'crlf',
      trimTrailingNewline: 0
    })
    expect(file).toMatchObject({ isSaved: true, pathname: source, markdown: 'disk version' })
    expect(controller.pending.value).toHaveLength(0)
    edit('继续编辑??')
    editor.UPDATE_CURRENT_FILE(file)
    await flush()
    expect([...disk.keys()]).toEqual([original.id])
    expect(disk.get(original.id)?.markdown).toBe('继续编辑??')
    editor.UPDATE_CURRENT_FILE(copy)
    expect(await save()).toBeNull()
    await flush()
    expect(disk.has(original.id)).toBe(true)
    expect(writeDocument).not.toHaveBeenCalled()
    savePath = '/docs/recovered.md'
    expect(await save()).toBe(savePath)
    await flush()
    expect(writeDocument).toHaveBeenCalledExactlyOnceWith(savePath)
    expect(file.markdown).toBe('disk version')
    expect(copy.isSaved).toBe(true)
    expect(disk.size).toBe(0)
  })

  it.each([false, true])('tracks undo to recovered content according to whether it was saved (%s)', async(saved) => {
    disk.set(untitled.id, untitled)
    await controller.load()
    await controller.recover([untitled.id])
    const { id } = current()
    if (saved) {
      savePath = '/docs/saved-copy.md'
      expect(await save()).toBe(savePath)
      await flush()
    }
    for (const [historyId, markdown] of [[1, 'edited'], [0, untitled.markdown]] as const) {
      editor.LISTEN_FOR_CONTENT_CHANGE({
        id, markdown, history: { index: 0, stack: [{ id: historyId }], lastEditIndex: 0 }
      })
      await flush()
    }
    expect(current().isSaved).toBe(saved)
    if (saved) expect(disk.size).toBe(0)
    else expect(disk.get(untitled.id)?.markdown).toBe(untitled.markdown)
  })

  it('continues numbering new tabs after recovering a named copy', async() => {
    disk.set(original.id, original)
    await controller.load()
    await controller.recover([original.id])
    editor.NEW_UNTITLED_TAB({})
    const firstName = current().filename
    editor.NEW_UNTITLED_TAB({})
    expect(firstName).toMatch(/^Untitled-\d+$/)
    expect(current().filename).toMatch(/^Untitled-\d+$/)
    expect(current().filename).not.toBe(firstName)
  })

  it('keeps deletion of the entire original distinct from a new empty tab', async() => {
    const file = openOriginal()
    await controller.load()
    edit('')
    editor.NEW_UNTITLED_TAB({})
    await flush()
    expect([...disk.values()]).toMatchObject([{ pathname: source, markdown: '' }])
    editor.UPDATE_CURRENT_FILE(file)
    expect(await save()).toBe(source)
    await flush()
    expect(disk.size).toBe(0)
  })

  it('retains newer edits if an earlier save finishes late', async() => {
    openOriginal()
    await controller.load()
    edit('version 1')
    await flush()
    writeDocument = async() => { edit('version 2') }
    expect(await save()).toBeNull()
    await flush()
    expect(current().isSaved).toBe(false)
    expect([...disk.values()]).toMatchObject([{ pathname: source, markdown: 'version 2' }])
  })

  it('keeps a named document recoverable after a failed write', async() => {
    openOriginal()
    await controller.load()
    edit('failed write')
    await flush()
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      writeDocument = async() => { throw new Error('disk full') }
      expect(await save()).toBeNull()
    } finally {
      diagnostic.mockRestore()
    }
    await flush()
    expect(current().isSaved).toBe(false)
    expect([...disk.values()]).toMatchObject([{ pathname: source, markdown: 'failed write' }])
  })

  it('discards only selected pending drafts and removes a recovered tab on explicit discard', async() => {
    disk.set(original.id, original)
    disk.set(untitled.id, untitled)
    await controller.load()
    await controller.discard([original.id])
    expect([...disk.keys()]).toEqual([untitled.id])
    expect(controller.pending.value.map(draft => draft.id)).toEqual([untitled.id])
    await controller.recover([untitled.id])
    dispatch('mt::force-close-tabs-by-id', [[current().id]])
    await flush()
    expect(disk.size).toBe(0)
    expect(writeDocument).not.toHaveBeenCalled()
  })

  it('preserves unchosen recovery entries across window close and resumes after failed destroy', async() => {
    disk.set(original.id, original)
    await controller.load()
    editor.NEW_UNTITLED_TAB({})
    edit('discard at close')
    await flush()
    expect(disk.size).toBe(2)
    await controller.prepareClose([current().id])
    expect([...disk.keys()]).toEqual([original.id])
    controller.resume()
    edit('window stayed open')
    await flush()
    expect([...disk.values()].map(draft => draft.markdown).sort()).toEqual(
      [original.markdown, 'window stayed open'].sort()
    )
    expect(writeDocument).not.toHaveBeenCalled()
  })

  it('vetoes closing when another tab became dirty after the user confirmed discard', async() => {
    await controller.load()
    editor.NEW_UNTITLED_TAB({})
    edit('approved for discard')
    const accepted = current().id
    editor.NEW_UNTITLED_TAB({})
    edit('unconfirmed changes')
    await expect(controller.prepareClose([accepted])).rejects.toThrow()
    controller.resume()
    await flush()
    expect([...disk.values()].map(draft => draft.markdown)).toContain('unconfirmed changes')
    expect(writeDocument).not.toHaveBeenCalled()
  })

  it('forwards identical discard snapshots from the window and the sidebar close paths', async() => {
    disk.set(untitled.id, untitled)
    await controller.load()
    await controller.recover([untitled.id])
    const copy = current()
    const named = openOriginal()
    edit('unsaved source text')
    editor.SET_LINE_ENDING('crlf')
    const snapshots = [copy, named].map(tab => ({
      id: tab.id,
      markdown: tab.markdown,
      options: { revision: tab.revision ?? 0, stateRevision: tab.stateRevision ?? 0 }
    }))
    editor.LISTEN_FOR_CLOSE()
    dispatch('mt::ask-for-close', [])
    editor.ASK_FOR_SAVE_ALL(true)
    for (const channel of ['mt::close-window-confirm', 'mt::save-and-close-tabs']) {
      const message = vi.mocked(window.electron.ipcRenderer.send).mock.calls.find(args => args[0] === channel)
      expect(message?.[1]).toMatchObject(snapshots)
    }
    await controller.prepareClose([copy.id, named.id])
    expect(disk.size).toBe(0)
  })
})
