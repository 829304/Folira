import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as Vue from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'
import ts from 'typescript'
import * as pages from '@/components/localHistory/pages'
import * as diff from '@/components/localHistory/diff'
import { runDocumentOperation } from '@/tauri-bridge/document-operations'

const source = readFileSync(resolve(__dirname, '../../../src/renderer/src/components/localHistory/index.vue'), 'utf8')
const { descriptor } = parse(source)
const compiled = compileScript(descriptor, { id: 'local-history', inlineTemplate: true })
const { outputText } = ts.transpileModule(compiled.content.replaceAll('import.meta.url', '"file:///test"'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
})
const component = {} as { default: Vue.Component }
const listeners = new Map<string, () => Promise<void>>()
const doc = () => ({ id: 'a', pathname: 'note.md', filename: 'note.md', revision: 1, stateRevision: 0, markdown: 'current', diskHash: 'hash' })
const editor = Vue.reactive({ currentFile: doc(), flushActiveEditor: vi.fn(), RESTORE_LOCAL_VERSION: vi.fn() })
const versions = ['latest', 'older'].map((id, i) => ({ id, kind: 'manual', time: 100 - i, size: 1024 }))
const history = {
  listVersions: vi.fn(async() => versions),
  readVersion: vi.fn(async(_path: string, id: string) => ({ text: id, pages: 1 })),
  checkpoint: vi.fn(async(_path: string, id: string) => id),
  diskStamp: vi.fn(async() => 'key:hash')
}
const modules: Record<string, unknown> = {
  vue: Vue,
  'vue-i18n': { useI18n: () => ({ locale: Vue.ref('en'), t: (key: string) => key }) },
  '@tauri-apps/api/core': { invoke: vi.fn() },
  '@/tauri-bridge/history': history,
  '@/store/editor': { useEditorStore: () => editor },
  '@/store/preferences': { usePreferencesStore: () => ({ localHistory: true }) },
  '@/services/imageUploadTasks': { materializePendingImageLocals: (_id: string, text: string) => text },
  '@/services/notification': { __esModule: true, default: { notify: vi.fn() } },
  '@/bus': { __esModule: true, default: { on: (event: string, fn: () => Promise<void>) => listeners.set(event, fn), off: vi.fn() } },
  '@/tauri-bridge/document-operations': { runDocumentOperation },
  './diff': diff,
  './pages': pages
}
// eslint-disable-next-line no-new-func
new Function('require', 'exports', outputText)((name: string) => modules[name], component)
let app: Vue.App
const button = () => document.querySelector<HTMLButtonElement>('footer .button-primary')
const open = () => listeners.get('open-local-history')?.()
beforeEach(async() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  editor.currentFile = doc()
  app = Vue.createApp(component.default)
  app.component('ElDialog', Vue.defineComponent({
    inheritAttrs: false,
    setup: (_, { slots }) => () => slots.default?.()
  }))
  app.mount(document.body.appendChild(document.createElement('div')))
  await open()
  await Vue.nextTick()
})
afterEach(() => {
  app.unmount()
  document.body.replaceChildren()
  vi.useRealTimers()
})

describe('history recovery guards', () => {
  it('numbers same-second versions, focuses cancel and ignores a double click', async() => {
    expect(document.querySelector('time')?.textContent).toContain('#2')
    expect(document.querySelector('small')?.textContent).toContain('KiB')
    button()?.click()
    button()?.click()
    await Vue.nextTick()
    expect(document.activeElement?.textContent?.trim()).toBe('common.cancel')
    expect(button()?.disabled).toBe(true)
    expect(history.checkpoint).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(501)
    button()?.dispatchEvent(new MouseEvent('click', { detail: 2 }))
    expect(history.checkpoint).not.toHaveBeenCalled()
    button()?.click()
    await vi.advanceTimersByTimeAsync(1)
    expect(history.checkpoint).toHaveBeenCalledWith('note.md', 'latest', 'current', 'key:hash')
    expect(editor.RESTORE_LOCAL_VERSION).toHaveBeenCalledWith('latest')
  })

  it('invalidates on external edits and offers a refresh', async() => {
    history.diskStamp.mockResolvedValueOnce('new:other')
    await vi.advanceTimersByTimeAsync(5000)
    expect(button()?.disabled).toBe(true)
    document.querySelector<HTMLButtonElement>('.status button')?.click()
    await vi.advanceTimersByTimeAsync(1)
    expect(history.listVersions).toHaveBeenCalledTimes(2)
    expect(button()?.disabled).toBe(false)
  })

  it('keeps a newer edit while waiting for an outstanding save', async() => {
    let done!: () => void
    const save = runDocumentOperation(() => new Promise<void>(resolve => { done = resolve }))
    button()?.click()
    await vi.advanceTimersByTimeAsync(501)
    button()?.click()
    editor.currentFile.revision++
    done()
    await save
    await vi.advanceTimersByTimeAsync(1)
    expect(history.checkpoint).not.toHaveBeenCalled()
    expect(editor.RESTORE_LOCAL_VERSION).not.toHaveBeenCalled()
  })

  it('never applies a version if the checkpoint fails or the tab changes', async() => {
    history.checkpoint.mockRejectedValueOnce(new Error('full'))
    for (let i = 0; i < 2; i++) {
      button()?.click()
      await vi.advanceTimersByTimeAsync(501)
      button()?.click()
      await vi.advanceTimersByTimeAsync(1)
      history.checkpoint.mockImplementationOnce(async() => {
        editor.currentFile.id = 'other'
        return 'latest'
      })
    }
    expect(history.checkpoint).toHaveBeenCalledTimes(2)
    expect(editor.RESTORE_LOCAL_VERSION).not.toHaveBeenCalled()
  })
})
