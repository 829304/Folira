// The loading screen has to survive as *markup in the document*.
//
// Its whole value is that it needs nothing but the document to paint — no
// stylesheet, no image, and only one small classic script that recolours it
// from the cached theme id before the body is parsed. Each extra request lands
// it after the app it was meant to cover for, at which point it is pure cost.
// That property is invisible in review: moving the styles into the app
// stylesheet or the mark into an <img> looks tidier and breaks it silently.
//
// See src/renderer/index.html for why it cannot be a component.

import { readFileSync } from 'fs'
import { resolve } from 'path'
import { describe, expect, it } from 'vitest'

const html = readFileSync(resolve(__dirname, '../../../src/renderer/index.html'), 'utf8')

/** The comments explain why the splash is written the way it is, and quote the
 *  tags they warn against — so they have to come out before scanning for them. */
const markupOnly = html.replace(/<!--[\s\S]*?-->/g, '')

/** The `<div id="splash">…</div>` element, markup only. */
const splashMarkup = (): string => {
  const start = html.indexOf('<div id="splash">')
  expect(start, 'the splash element is gone from index.html').toBeGreaterThan(-1)
  // Anchored on the document's own script rather than on a line break: the
  // checkout's line endings differ per platform, and a hardcoded `\n` made this
  // pass on Linux and fail on Windows.
  const scriptAt = html.indexOf('<script', start)
  expect(scriptAt, 'the document script is gone from index.html').toBeGreaterThan(start)
  const end = html.lastIndexOf('</div>', scriptAt)
  expect(end, 'could not find the end of the splash element').toBeGreaterThan(start)
  return html.slice(start, end)
}

/** Every `<script>` attribute string in the document, comments excluded. */
const scriptAttributes = (): string[] =>
  [...markupOnly.matchAll(/<script\b([^>]*)>/g)].map((match) => match[1] as string)

describe('splash screen', () => {
  it('is in the document, not rendered by the app', () => {
    expect(html).toContain('<div id="splash">')
    expect(html).toContain('id="app"')
  })

  it('carries its own styles inline', () => {
    expect(html).toMatch(/<style>[\s\S]*#splash[\s\S]*<\/style>/)
  })

  it('fetches nothing for the splash markup itself', () => {
    const markup = splashMarkup()

    // An <img>, a <use xlink:href>, a background-image: url(…) — anything that
    // makes the frame wait on a second request.
    expect(markup, 'the splash must not reference an external resource').not.toMatch(
      /\b(?:src|href|xlink:href)\s*=/
    )
    expect(html.slice(html.indexOf('#splash'), html.indexOf('</style>')), 'no url() in the splash styles')
      .not.toContain('url(')
  })

  it('takes exactly one external classic script, from the head before the body', () => {
    // Scan the comment-free markup: the prose above quotes `<script>` while
    // explaining why there is not an inline one.
    const head = markupOnly.slice(markupOnly.indexOf('<head>'), markupOnly.indexOf('</head>'))
    const headScripts = [...head.matchAll(/<script\b([^>]*)>/g)].map((match) => match[1] as string)

    expect(headScripts, 'the splash needs one palette script in the head').toHaveLength(1)
    expect(headScripts[0]).toContain('src="./splash-theme.js"')
    // A module or deferred script would run after the body parsed, which is the
    // frame this script exists to colour.
    expect(headScripts[0]).not.toMatch(/type\s*=\s*["']module["']/)
    expect(headScripts[0]).not.toMatch(/\b(?:async|defer)\b/)

    const scriptAt = markupOnly.indexOf('<script', markupOnly.indexOf('<style>'))
    expect(scriptAt, 'the palette script must come after the splash styles').toBeGreaterThan(
      markupOnly.indexOf('</style>')
    )
    expect(scriptAt, 'the palette script must come before the body').toBeLessThan(
      markupOnly.indexOf('<body>')
    )
  })

  it('runs no inline script of its own', () => {
    // The CSP below is `script-src 'self'`, so an inline <script> would not run
    // at all — it would fail silently and leave the screen up forever.
    expect(html).toContain("script-src 'self'")

    for (const attrs of scriptAttributes()) {
      expect(attrs, 'every <script> in index.html must load from a file').toContain('src=')
    }
  })

  it('keeps the system media fallbacks under the cached-theme variables', () => {
    // The generated script only re-points these variables; with no cache (or a
    // stale id) the `prefers-color-scheme` values are what paints.
    expect(html).toContain('var(--splash-bg, #fafafa)')
    expect(html).toContain('var(--splash-bg, #282828)')
    expect(html).toContain('var(--splash-logo,')
    expect(html).toContain('var(--splash-track,')
    expect(html).toContain('var(--splash-progress,')
  })

  it('matches the window background the shell paints before it', () => {
    // tauri.conf.json fills the window with this before the document arrives.
    // A different value here is a visible colour change at first paint.
    const config = JSON.parse(
      readFileSync(resolve(__dirname, '../../../src-tauri/tauri.conf.json'), 'utf8')
    )
    const background = config.app.windows[0].backgroundColor as string

    expect(html.toLowerCase()).toContain(background.toLowerCase())
  })
})
