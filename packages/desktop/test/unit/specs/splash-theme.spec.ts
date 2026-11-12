// The splash paints before the app's stylesheet, so its palette has to be a
// generated file the document can read synchronously. These tests keep the
// generator honest: one entry per manifest theme, derived from the UI swatches,
// readable against every background, and a runtime slice that touches the
// document only when the cached theme id is still valid.

import { readFileSync } from 'fs'
import { resolve } from 'path'
import { runInThisContext } from 'vm'
import { afterEach, describe, expect, it, vi } from 'vitest'

const repo = resolve(__dirname, '../../../../..')
const themesDir = resolve(repo, 'packages/desktop/src/renderer/src/assets/themes')
const scriptFile = resolve(repo, 'packages/desktop/src/renderer/public/splash-theme.js')
const nativeFile = resolve(repo, 'packages/desktop/src-tauri/src/splash-themes.json')

interface SplashEntry {
  background: string
  logo: string
  progress: string
  track: string
  appearance: string
}

interface ManifestTheme {
  id: string
  appearance: string
  swatches: { ui: Record<string, string> }
}

interface Rgba {
  r: number
  g: number
  b: number
  a: number
}

const manifest = JSON.parse(
  readFileSync(resolve(themesDir, 'manifest.json'), 'utf8')
) as ManifestTheme[]
const script = readFileSync(scriptFile, 'utf8')
const native = JSON.parse(readFileSync(nativeFile, 'utf8')) as Record<string, string>

/** The `THEMES` object literal in the generated classic script. */
const splashThemes = (): Record<string, SplashEntry> => {
  const start = script.indexOf('const THEMES = ')
  expect(start, 'the generated script has no THEMES map').toBeGreaterThan(-1)
  const open = script.indexOf('{', start)
  let depth = 0
  let end = -1
  for (let index = open; index < script.length; index++) {
    if (script[index] === '{') depth++
    else if (script[index] === '}') {
      depth--
      if (depth === 0) {
        end = index
        break
      }
    }
  }
  expect(end, 'the generated THEMES map is not closed').toBeGreaterThan(open)
  // The map is a JavaScript object literal (unquoted keys, single quotes), so
  // evaluate it rather than JSON-parsing it.
  return runInThisContext(`(${script.slice(open, end + 1)})`) as Record<string, SplashEntry>
}

const parseColor = (value: string): Rgba => {
  const text = value.trim()
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(text)
  if (hex) {
    let digits = hex[1]
    if (digits.length === 3 || digits.length === 4) {
      digits = digits
        .split('')
        .map((digit) => digit + digit)
        .join('')
    }
    const [r, g, b] = [0, 2, 4].map((index) => parseInt(digits.slice(index, index + 2), 16))
    const a = digits.length === 8 ? parseInt(digits.slice(6, 8), 16) / 255 : 1
    return { r, g, b, a }
  }
  const fn = /^rgba?\(([^)]+)\)$/i.exec(text)
  if (!fn) throw new Error(`unreadable colour: ${value}`)
  const parts = fn[1].split(/[,\s/]+/).filter(Boolean)
  expect(parts.length, `unreadable colour: ${value}`).toBeGreaterThanOrEqual(3)
  const channel = (part: string): number =>
    part.endsWith('%') ? (parseFloat(part) * 255) / 100 : Number(part)
  return {
    r: channel(parts[0]),
    g: channel(parts[1]),
    b: channel(parts[2]),
    a: parts[3] === undefined ? 1 : Number(parts[3])
  }
}

const colorToHex = ({ r, g, b }: Rgba): string =>
  '#' +
  [r, g, b]
    .map((channel) => Math.round(channel).toString(16).padStart(2, '0'))
    .join('')

const normalize = (value: string, backdrop: string): string => {
  const color = parseColor(value)
  if (color.a >= 1) return colorToHex(color)
  const back = parseColor(backdrop)
  const mix = (front: number, rear: number): number =>
    Math.round(front * color.a + rear * (1 - color.a))
  return colorToHex({ r: mix(color.r, back.r), g: mix(color.g, back.g), b: mix(color.b, back.b), a: 1 })
}

const linearChannel = (channel: number): number => {
  const value = channel / 255
  return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
}

const luminance = (value: string): number => {
  const { r, g, b } = parseColor(value)
  return 0.2126 * linearChannel(r) + 0.7152 * linearChannel(g) + 0.0722 * linearChannel(b)
}

const contrast = (foreground: string, background: string): number => {
  const [lighter, darker] = [luminance(foreground), luminance(background)].sort((a, b) => b - a)
  return (lighter + 0.05) / (darker + 0.05)
}

const translucent = (value: string, alpha: number): string => {
  const { r, g, b } = parseColor(value)
  return `rgba(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)}, ${alpha})`
}

const fallbackFor = (appearance: string): string => (appearance === 'dark' ? '#282828' : '#fafafa')

describe('splash palette generation', () => {
  const entries = splashThemes()

  it('writes one entry per manifest theme, derived from the UI swatches', () => {
    expect(Object.keys(entries).sort()).toEqual(manifest.map((theme) => theme.id).sort())

    for (const theme of manifest) {
      const entry = entries[theme.id]
      const background = normalize(theme.swatches.ui.editorBgColor, fallbackFor(theme.appearance))
      let logo = normalize(theme.swatches.ui.editorColor, background)
      // A theme may express its ink with alpha; flattened over the page that can
      // drop under 3:1, and the opaque spelling of the same colour is used.
      if (contrast(logo, background) < 3) {
        const opaque = colorToHex(parseColor(theme.swatches.ui.editorColor))
        if (contrast(opaque, background) >= contrast(logo, background)) logo = opaque
      }
      const accent = normalize(theme.swatches.ui.themeColor, background)

      expect(entry, `${theme.id}: missing entry`).toBeDefined()
      expect(entry.background, `${theme.id}: background`).toBe(background)
      expect(entry.logo, `${theme.id}: logo`).toBe(logo)
      // The sweep falls back to the ink step when the accent cannot carry it.
      expect(entry.progress, `${theme.id}: progress`).toBe(
        contrast(accent, background) >= 3 ? accent : logo
      )
      expect(entry.track, `${theme.id}: track`).toBe(translucent(logo, 0.12))
      expect(entry.appearance, `${theme.id}: appearance`).toBe(theme.appearance)
    }
  })

  it('keeps the mark and the progress sweep readable on every palette', () => {
    for (const theme of manifest) {
      const entry = entries[theme.id]
      expect(contrast(entry.logo, entry.background), `${theme.id}: logo`).toBeGreaterThanOrEqual(3)
      expect(contrast(entry.progress, entry.background), `${theme.id}: progress`).toBeGreaterThanOrEqual(3)
    }
  })

  it('publishes the native window backgrounds for the shell', () => {
    expect(Object.keys(native).sort()).toEqual(manifest.map((theme) => theme.id).sort())
    for (const theme of manifest) {
      expect(native[theme.id], `${theme.id}: native background`).toBe(entries[theme.id].background)
      expect(native[theme.id], `${theme.id}: native background is hex`).toMatch(/^#[0-9a-f]{6}$/)
    }
  })

  it('is a classic script that reads the cache and only styles the document', () => {
    expect(script).toContain('window.__FOLIRA_SPLASH_THEME__')
    expect(script).toContain("window.localStorage.getItem('mt-tauri-theme')")
    expect(script).toContain('const nativeId')
    expect(script).toContain('if (!theme)')
    expect(script).toContain("setProperty('--splash-bg'")
    expect(script).toContain("setProperty('--splash-track'")
    expect(script).toContain("setProperty('color-scheme'")
    // Classic, not a module: it has to run before the body is parsed.
    expect(script).not.toMatch(/^\s*(?:import|export)\b/m)
  })
})

describe('splash palette runtime', () => {
  const rootStyle = (): CSSStyleDeclaration => document.documentElement.style

  afterEach(() => {
    for (const name of ['--splash-bg', '--splash-logo', '--splash-progress', '--splash-track']) {
      rootStyle().removeProperty(name)
    }
    rootStyle().removeProperty('color-scheme')
    localStorage.clear()
    delete (window as { __FOLIRA_SPLASH_THEME__?: string }).__FOLIRA_SPLASH_THEME__
  })

  it('uses the native-provided theme when WebView storage is empty', () => {
    const entry = splashThemes()['claude-style']
    ;(window as { __FOLIRA_SPLASH_THEME__?: string }).__FOLIRA_SPLASH_THEME__ = 'claude-style'
    runInThisContext(script)

    expect(rootStyle().getPropertyValue('--splash-bg')).toBe(entry.background)
    expect(rootStyle().getPropertyValue('color-scheme')).toBe(entry.appearance)

    delete (window as { __FOLIRA_SPLASH_THEME__?: string }).__FOLIRA_SPLASH_THEME__
  })

  it('falls through a stale native id to a valid WebView cache', () => {
    const entry = splashThemes()['one-dark']
    ;(window as { __FOLIRA_SPLASH_THEME__?: string }).__FOLIRA_SPLASH_THEME__ = 'removed-theme'
    localStorage.setItem('mt-tauri-theme', 'one-dark')
    runInThisContext(script)

    expect(rootStyle().getPropertyValue('--splash-bg')).toBe(entry.background)
    expect(rootStyle().getPropertyValue('color-scheme')).toBe(entry.appearance)
  })

  it('keeps a valid native theme when WebView storage access throws', () => {
    const entry = splashThemes()['one-dark']
    ;(window as { __FOLIRA_SPLASH_THEME__?: string }).__FOLIRA_SPLASH_THEME__ = 'one-dark'
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('storage denied', 'SecurityError')
    })
    try {
      runInThisContext(script)
    } finally {
      getItem.mockRestore()
    }

    expect(rootStyle().getPropertyValue('--splash-bg')).toBe(entry.background)
    expect(rootStyle().getPropertyValue('--splash-progress')).toBe(entry.progress)
  })

  it('paints the cached theme onto the document', () => {
    const entry = splashThemes()['claude-style']
    localStorage.setItem('mt-tauri-theme', 'claude-style')
    runInThisContext(script)

    expect(rootStyle().getPropertyValue('--splash-bg')).toBe(entry.background)
    expect(rootStyle().getPropertyValue('--splash-logo')).toBe(entry.logo)
    expect(rootStyle().getPropertyValue('--splash-progress')).toBe(entry.progress)
    expect(rootStyle().getPropertyValue('--splash-track')).toBe(entry.track)
    expect(rootStyle().getPropertyValue('color-scheme')).toBe(entry.appearance)
  })

  it('leaves the media fallback when the cache is missing or stale', () => {
    runInThisContext(script)
    expect(rootStyle().getPropertyValue('--splash-bg')).toBe('')

    localStorage.setItem('mt-tauri-theme', 'theme-that-no-longer-ships')
    runInThisContext(script)
    expect(rootStyle().getPropertyValue('--splash-bg')).toBe('')
    expect(rootStyle().getPropertyValue('color-scheme')).toBe('')
  })
})
