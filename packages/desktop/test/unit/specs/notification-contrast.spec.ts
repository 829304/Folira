// Every theme must leave the toast readable, including the neutral action
// button and its hover state. This catches a theme whose float background is
// too close to the chosen light/dark toast foreground.
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'fs'
import { resolve } from 'path'

const ROOT = resolve(__dirname, '../../..')
const THEMES = resolve(ROOT, 'src/renderer/src/assets/themes')
const CSS = readFileSync(resolve(ROOT, 'src/renderer/src/services/notification/index.css'), 'utf8')

interface ManifestTheme {
  id: string
  appearance: 'light' | 'dark'
}

interface Rgba {
  r: number
  g: number
  b: number
  a: number
}

const parseColor = (value: string): Rgba => {
  const hex = value.match(/^#([0-9a-f]{6})$/i)
  if (hex) {
    const number = parseInt(hex[1], 16)
    return { r: number >> 16 & 255, g: number >> 8 & 255, b: number & 255, a: 1 }
  }
  const shortHex = value.match(/^#([0-9a-f]{3})$/i)
  if (shortHex) {
    return {
      r: parseInt(shortHex[1][0] + shortHex[1][0], 16),
      g: parseInt(shortHex[1][1] + shortHex[1][1], 16),
      b: parseInt(shortHex[1][2] + shortHex[1][2], 16),
      a: 1
    }
  }
  const rgba = value.match(/rgba?\(([^)]+)\)/)
  if (!rgba) throw new Error(`unsupported colour: ${value}`)
  const parts = rgba[1].split(',').map((part) => Number.parseFloat(part.trim()))
  return { r: parts[0], g: parts[1], b: parts[2], a: parts[3] ?? 1 }
}

const over = (foreground: Rgba, background: Rgba): Rgba => ({
  r: foreground.r * foreground.a + background.r * (1 - foreground.a),
  g: foreground.g * foreground.a + background.g * (1 - foreground.a),
  b: foreground.b * foreground.a + background.b * (1 - foreground.a),
  a: 1
})

const luminance = ({ r, g, b }: Rgba): number => {
  const channel = (value: number): number => {
    const normalised = value / 255
    return normalised <= 0.03928
      ? normalised / 12.92
      : ((normalised + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

const contrast = (a: Rgba, b: Rgba): number => {
  const first = luminance(a)
  const second = luminance(b)
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
}

const cssVar = (file: string, name: string): string => {
  const value = readFileSync(file, 'utf8').match(new RegExp(`${name}\\s*:\\s*([^;]+);`))?.[1]
  if (!value) throw new Error(`missing ${name} in ${file}`)
  return value.trim()
}

const lightText = parseColor(CSS.match(/--toast-text:\s*(#[0-9a-f]{6})/i)![1])
const darkText = parseColor(CSS.match(/body\.dark \.mt-notification \{[^}]*--toast-text:\s*(#[0-9a-f]{6})/is)![1])
const action = parseColor(CSS.match(/--toast-action-bg:\s*(rgba\([^)]+\))/)![1])
const actionHover = parseColor(CSS.match(/--toast-action-bg-hover:\s*(rgba\([^)]+\))/)![1])
const warning = parseColor(CSS.match(/--toast-warning:\s*(#[0-9a-f]{6})/i)![1])
const error = parseColor(CSS.match(/--toast-error:\s*(#[0-9a-f]{6})/i)![1])
const semanticInk = parseColor(CSS.match(/--toast-semantic-ink:\s*(#[0-9a-f]{6})/i)![1])

describe('toast contrast across every theme', () => {
  const manifest = JSON.parse(
    readFileSync(resolve(THEMES, 'manifest.json'), 'utf8')
  ) as ManifestTheme[]

  it('keeps body and action text at 4.5:1 or better', () => {
    for (const theme of manifest) {
      const ui = resolve(THEMES, 'ui', `${theme.id}.css`)
      const background = parseColor(cssVar(ui, '--fui-floatBgColor'))
      const text = theme.appearance === 'dark' ? darkText : lightText
      expect(contrast(text, background), `${theme.id} body`).toBeGreaterThanOrEqual(4.5)

      const normalActionBg = over(action, background)
      const hoverActionBg = over(actionHover, background)
      expect(contrast(text, normalActionBg), `${theme.id} action`).toBeGreaterThanOrEqual(4.5)
      expect(contrast(text, hoverActionBg), `${theme.id} action hover`).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('keeps semantic icon blocks readable', () => {
    expect(contrast(semanticInk, warning)).toBeGreaterThanOrEqual(4.5)
    expect(contrast(semanticInk, error)).toBeGreaterThanOrEqual(4.5)
  })
})
