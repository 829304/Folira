import { describe, expect, it } from 'vitest'
import { readFileSync } from 'fs'
import { resolve } from 'path'

const ROOT = resolve(__dirname, '../../..')
const THEMES = resolve(ROOT, 'src/renderer/src/assets/themes')
const NOTIFICATION_CSS = resolve(ROOT, 'src/renderer/src/services/notification/index.css')
const NOTIFICATION_HTML = resolve(ROOT, 'src/renderer/src/services/notification/index.html')

interface ThemeEntry {
  id: string
  appearance: string
}

describe('notification theme coverage', () => {
  const manifest = JSON.parse(
    readFileSync(resolve(THEMES, 'manifest.json'), 'utf8')
  ) as ThemeEntry[]
  const css = readFileSync(NOTIFICATION_CSS, 'utf8')
  const html = readFileSync(NOTIFICATION_HTML, 'utf8')

  it('covers every manifest theme with the public float variables', () => {
    expect(manifest.length).toBeGreaterThan(0)
    for (const theme of manifest) {
      const ui = readFileSync(resolve(THEMES, 'ui', `${theme.id}.css`), 'utf8')
      for (const token of [
        '--fui-floatBgColor',
        '--fui-floatBorderColor',
        '--fui-floatFontColor',
        '--fui-themeColor'
      ]) {
        expect(ui, `${theme.id} is missing ${token}`).toContain(token)
      }
    }
  })

  it('keeps toast variables local and reads public aliases only', () => {
    expect(css).toContain('--toast-bg: var(--floatBgColor')
    expect(css).toContain('--toast-border: var(--floatBorderColor')
    expect(css).toContain('--toast-text: #1f2328')
    expect(css).toContain('body.dark .mt-notification')
    expect(css).toContain('--toast-text: #f5f5f5')
    expect(css).not.toMatch(/--notification(Primary|Info|Warning|Error)/)
    expect(css).not.toMatch(/--fui-/)
    expect(css).not.toMatch(/data-theme|ayu-light|everforest-light/)
  })

  it('has the required stack geometry, wrapping, overflow and reduced motion', () => {
    expect(css).toMatch(/right:\s*16px/)
    expect(css).toMatch(/bottom:\s*16px/)
    expect(css).toMatch(/gap:\s*8px/)
    expect(css).toMatch(/min\(360px, calc\(100vw - 32px\)\)/)
    expect(css).toMatch(/max-height:\s*calc\(100vh - 32px\)/)
    expect(css).toMatch(/overflow-y:\s*auto/)
    expect(css).toMatch(/overflow-wrap:\s*anywhere/)
    expect(css).toMatch(/prefers-reduced-motion/)
  })

  it('does not leave the old light-effect shell in the template or styles', () => {
    expect(html).not.toContain('notice-bg')
    expect(html).not.toContain('fluent')
    expect(css).not.toContain('.fluent')
    expect(html).toContain('toast-close')
    expect(html).toContain('toast-action')
  })
})
