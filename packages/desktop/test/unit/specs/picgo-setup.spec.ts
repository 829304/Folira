import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Vue from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'
import ts from 'typescript'
import * as setup from '../../../src/renderer/src/prefComponents/image/components/uploader/picgoSetup'

import * as core from '../../../src/renderer/src/prefComponents/image/components/uploader/picgoCore'

const mount = (name: string, store = { picgoCorePath: Vue.ref(''), SET_USER_DATA: vi.fn() }, uploader = Vue.ref('picgoCore')) => {
  const path = resolve(__dirname, '../../../src/renderer/src/prefComponents/image/components/uploader', name + '.vue')
  const { descriptor } = parse(readFileSync(path, 'utf8'))
  const compiled = compileScript(descriptor, { id: name, inlineTemplate: true })
  const { outputText } = ts.transpileModule(compiled.content, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  })
  const component = {} as { default: Vue.Component }
  // eslint-disable-next-line no-new-func
  new Function('require', 'exports', outputText)((id: string) => {
    if (id === 'vue') return Vue
    if (id === 'vue-i18n') return { useI18n: () => ({ t: (key: string) => key }) }
    if (id === './picgoSetup') return setup
    if (id === './picgoCore') return core
    if (id === './PicgoSetup.vue') return { default: () => null }
    if (id === 'pinia') return { storeToRefs: () => ({ ...store, currentUploader: uploader }) }
    if (id === '@/store/preferences') return { usePreferencesStore: () => store }
    if (id === '@/tauri-bridge/upload') return { PICGO_DEFAULT_PORT: 36677, uploadErrorMessage: (err: Error) => err.message }
    throw new Error(id)
  }, component)
  app = Vue.createApp(component.default)
  app.component('ElInput', () => null)
  app.component('ElButton', () => null)
  app.mount(document.body.appendChild(document.createElement('div')))
}

let app: Vue.App | undefined
afterEach(() => {
  app?.unmount()
  app = undefined
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

const click = async(selector: string) => {
  const button = document.querySelector(selector)
  if (!(button instanceof HTMLButtonElement)) throw Error(selector)
  button.click()
  await Promise.resolve()
  await Vue.nextTick()
}

describe('PicGo setup', () => {
  it.each(['win32', 'darwin', 'linux'])('offers a pinned, isolated command on %s', platform => {
    const plan = setup.coreSetup(platform)
    expect(plan.install).toContain('--prefix "$HOME/.folira/picgo-core" --ignore-scripts')
    expect(plan.install).toContain('--registry=https://registry.npmjs.org picgo@3.2.0')
    expect(plan.install).not.toMatch(/--global| -g\b/)
    expect(plan.executable.endsWith('.cmd')).toBe(platform === 'win32')
    expect(plan.configure.startsWith('& ')).toBe(platform === 'win32')
    expect(plan.inspect).toContain(' get uploader --format json')
    expect(plan.inspect).toContain('/.folira/picgo-core/node_modules/.bin/picgo')
    if (platform === 'win32') {
      for (const ext of ['exe', 'cmd', 'bat']) expect(plan.locate).toContain('picgo.' + ext)
    } else expect(plan.locate).toBe('command -v picgo')
  })

  it('keeps installation advice and response limits consistent across languages', () => {
    for (const locale of ['zh-CN', 'zh-TW', 'de', 'en', 'es', 'fr', 'ja', 'ko', 'pt', 'tr']) {
      const path = resolve(__dirname, '../../../static/locales', locale + '.json')
      const data = JSON.parse(readFileSync(path, 'utf8'))
      expect(data.picgoSetup.install).toContain('22.12+')
      expect(data.picgoSetup.inspect).toBeTruthy()
      expect(data.picgoSetup.openFailed).toBeTruthy()
      expect(data.notifications.imageUpload.responseTooLarge).toContain('256 KiB')
      expect(data.preferences.image.uploader.picgoCore.configGuide).toBeUndefined()
    }
  })

  it('only copies on request and offers manual fallback when denied', async() => {
    const writeText = vi.fn().mockRejectedValueOnce(new Error('denied'))
    const openExternal = vi.fn()
    vi.stubGlobal('electron', { process: { platform: 'win32' }, clipboard: { writeText }, shell: { openExternal } })
    mount('PicgoSetup')
    const commands = Array.from(document.querySelectorAll('code'), el => el.textContent)
    const plan = setup.coreSetup('win32')
    expect(commands).toEqual([plan.executable, plan.locate, plan.install, plan.inspect, plan.configure])
    expect(writeText).not.toHaveBeenCalled()
    await click('button')
    expect(document.body.textContent).toContain('picgoSetup.copyFailed')
    await click('button')
    expect(writeText).toHaveBeenCalledWith(setup.coreSetup('win32').install)
    expect(document.body.textContent).toContain('picgoSetup.copied')
    expect(openExternal).not.toHaveBeenCalled()
    openExternal.mockRejectedValueOnce(new Error('secret'))
    await click('button:nth-of-type(2)')
    expect(document.body.textContent).toContain('picgoSetup.openFailed')
    expect(document.body.textContent).toContain('https://github.com/PicGo/PicGo-Core#readme')
    expect(document.body.textContent).not.toContain('secret')
  })

  it.each(['unmount', 'external change', 'switch', 'cancel'])('ignores a picker after %s', async(reason) => {
    const store = { picgoCorePath: Vue.ref(''), SET_USER_DATA: vi.fn() }
    let finish: (pick: unknown) => void = () => {}
    const picgoCoreProbe = vi.fn()
    vi.stubGlobal('uploader', {
      pickPicgoCorePath: () => new Promise(resolve => { finish = resolve }),
      picgoCoreSessionStatus: vi.fn().mockResolvedValue({ selected: false }),
      picgoCoreProbe
    })
    const uploader = Vue.ref('picgoCore')
    mount('PicgoCorePanel', store, uploader)
    await click('.picgo-core-panel__choose')
    if (reason === 'switch') uploader.value = 'picgo'
    if (reason === 'unmount') {
      app?.unmount()
      app = undefined
    }
    if (reason === 'external change') store.picgoCorePath.value = '/other'
    finish(reason === 'cancel' ? null : { path: '/late', ticket: '1' })
    await Promise.resolve()
    await Vue.nextTick()
    expect(picgoCoreProbe).not.toHaveBeenCalled()
    expect(store.SET_USER_DATA).not.toHaveBeenCalled()
  })

  it('claims the native selection once and masks signed test results in the Core panel', async() => {
    const store = { picgoCorePath: Vue.ref(''), SET_USER_DATA: vi.fn() }
    const picgoCoreProbe = vi.fn().mockResolvedValue({ status: 'ready', version: '3.2.0' })
    const picgoCoreTestUpload = vi.fn().mockResolvedValueOnce('https://cdn.test/a?sig=secret').mockRejectedValueOnce(new Error('offline'))
    vi.stubGlobal('uploader', {
      pickPicgoCorePath: vi.fn().mockResolvedValue({ path: '/opt/picgo', ticket: '19' }),
      picgoCoreProbe,
      picgoCoreTestUpload
    })
    vi.stubGlobal('confirm', () => true)
    mount('PicgoCorePanel', store)
    await click('.picgo-core-panel__choose')
    await Vue.nextTick()
    expect(picgoCoreProbe).toHaveBeenCalledWith('/opt/picgo', '19')
    expect(store.SET_USER_DATA).toHaveBeenCalledWith({ type: 'picgoCorePath', value: '/opt/picgo' })
    await click('.picgo-core-panel__test')
    expect(document.body.textContent).toContain('https://cdn.test/a')
    expect(document.body.innerHTML).not.toContain('secret')
    await click('.picgo-core-panel__test')
    expect(document.body.textContent).not.toContain('https://cdn.test/a')
    expect(document.body.textContent).toContain('offline')
  })

  it('explains a closed port, respects cancellation, masks signed URLs and clears stale success', async() => {
    const picgoStatus = vi.fn().mockResolvedValueOnce({ running: false }).mockResolvedValue({ running: true })
    const picgoTestUpload = vi.fn().mockResolvedValueOnce('https://user:secret@cdn.test/a.png?sig=secret#secret')
      .mockRejectedValueOnce(new Error('offline'))
    vi.stubGlobal('uploader', { picgoStatus, picgoTestUpload })
    vi.stubGlobal('confirm', vi.fn().mockReturnValueOnce(false).mockReturnValue(true))
    mount('PicgoPanel')
    await Promise.resolve()
    await Vue.nextTick()
    expect(document.body.textContent).toContain('picgoSetup.desktop')
    await click('.picgo-panel__refresh')
    await click('.picgo-panel__test')
    expect(picgoTestUpload).not.toHaveBeenCalled()
    await click('.picgo-panel__test')
    expect(document.body.textContent).toContain('https://cdn.test/a.png')
    expect(document.body.innerHTML).not.toContain('secret')
    await click('.picgo-panel__test')
    expect(document.body.textContent).toContain('offline')
    expect(document.body.textContent).not.toContain('uploadVerified')
  })
})
