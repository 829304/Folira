import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Vue from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'
import ts from 'typescript'

// The desktop Vitest config has no Vue SFC plugin. Compile the real template
// and setup together so the tests can exercise the actual buttons in jsdom.
const source = readFileSync(resolve(__dirname, '../../../src/renderer/src/components/draftRecovery/index.vue'), 'utf8')
const { descriptor } = parse(source)
const compiled = compileScript(descriptor, { id: 'draft-recovery', inlineTemplate: true })
const { outputText } = ts.transpileModule(compiled.content, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
})
const component = {} as { default: Vue.Component }
// eslint-disable-next-line no-new-func
new Function('require', 'exports', outputText)((name: string) => {
  if (name === 'vue') return Vue
  if (name === 'vue-i18n') return { useI18n: () => ({ locale: Vue.ref('en'), t: (key: string) => key }) }
  throw new Error(name)
}, component)

let app: Vue.App
afterEach(() => {
  app.unmount()
  document.body.replaceChildren()
})

const mount = () => {
  const drafts = Vue.ref(['first', 'second'].map(id => ({
    id,
    filename: id,
    markdown: '<img src="https://example.invalid/preview.png">',
    pathname: null,
    updatedAt: id === 'first' ? Number.MAX_SAFE_INTEGER : 100
  })))
  const busy = Vue.ref(false)
  const recover = vi.fn()
  const discard = vi.fn()
  const later = vi.fn()
  app = Vue.createApp({
    render: () => Vue.h(component.default, {
      drafts: drafts.value, busy: busy.value, onRecover: recover, onDiscard: discard, onLater: later
    })
  })
  app.component('ElDialog', Vue.defineComponent({
    inheritAttrs: false,
    setup: (_, { slots }) => () => slots.default?.()
  }))
  app.mount(document.body.appendChild(document.createElement('div')))
  const button = (label: string) => {
    const result = Array.from(document.querySelectorAll('button'))
      .find(element => element.textContent?.trim() === label)
    if (!result) throw new Error('Missing button ' + label)
    return result
  }
  return { drafts, busy, recover, discard, later, button }
}

describe('draft recovery dialog', () => {
  it('only emits checked ids, renders draft text literally and keeps the other drafts unselected', async() => {
    const { button, recover, drafts, later } = mount()
    expect(document.querySelector('img')).toBeNull()
    expect(document.querySelector('time')?.textContent).toBe('—')
    expect(document.querySelector('.preview')?.textContent).toContain('<img')
    document.querySelector<HTMLInputElement>('li input')?.click()
    await Vue.nextTick()
    button('draftRecovery.recover').click()
    expect(recover).toHaveBeenCalledWith(['second'])
    drafts.value = drafts.value.slice(0, 1)
    await Vue.nextTick()
    expect(button('draftRecovery.recover').disabled).toBe(true)
    button('draftRecovery.later').click()
    expect(later).toHaveBeenCalledOnce()
  })

  it('requires a second discard action, focuses Cancel and locks controls while busy', async() => {
    const { button, discard, busy } = mount()
    button('draftRecovery.discard').click()
    await Vue.nextTick()
    expect(document.activeElement).toBe(button('common.cancel'))
    button('common.cancel').click()
    await Vue.nextTick()
    expect(discard).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(button('draftRecovery.discard'))
    button('draftRecovery.discard').click()
    await Vue.nextTick()
    button('draftRecovery.confirmDiscard').click()
    expect(discard).toHaveBeenCalledWith(['first', 'second'])
    busy.value = true
    await Vue.nextTick()
    expect(document.querySelector('button:enabled, input:enabled')).toBeNull()
  })
})
