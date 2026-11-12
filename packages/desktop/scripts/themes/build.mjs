/**
 * Generates the two-axis theme files and the glue the renderer reads.
 *
 * A legacy theme declared every colour in one `:root` block, so the chrome and
 * the Markdown body could only move together. `--migrate` splits each legacy
 * file along the ownership recorded in tokens.json:
 *
 *   ui/<id>.css    :root           { --fui-<name>: … }  chrome only
 *   md/<id>.css    .editor-wrapper { --fmd-<name>: … }  body only
 *
 * Everything else is regenerated from those split files on every run:
 *
 *   base.css       publishes the `--<name>` names the components already read,
 *                  resolving them against the UI theme at :root and the
 *                  Markdown theme inside .editor-wrapper;
 *   manifest.json  the list the theme picker and the loader read.
 *
 * Names are never renamed, which is what makes the split invisible: Muya keeps
 * reading `--h1-color`, the chrome keeps reading `--editorBgColor`.
 *
 * Usage:
 *   node scripts/themes/build.mjs             # regenerate base.css + manifest.json
 *   node scripts/themes/build.mjs --migrate   # one-off split of the legacy files
 *   node scripts/themes/build.mjs --check     # fail if the generated files are stale
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { MD_SCOPE, parseBlocks, parseDeclarations, resolveValue, stripComments, swatchesOf, variablesOf } from './css.mjs'

// Resolved from this file, not the shell: the pnpm filter scripts run with
// `packages/desktop` as the working directory, one level below the repo root.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
const RENDERER = path.join(ROOT, 'packages/desktop/src/renderer/src')
// The theme directory is overridable so the generator can be exercised on a
// temporary fixture without touching the checked-in assets — see
// test/unit/specs/theme-generator-isolation.spec.ts. Only this directory moves;
// tokens.json, light-defaults.json and index.css are still read from the repo.
const THEMES = process.env.FOLIRA_THEMES_DIR
  ? path.resolve(process.env.FOLIRA_THEMES_DIR)
  : path.join(RENDERER, 'assets/themes')
const INDEX_CSS = path.join(RENDERER, 'assets/styles/index.css')
const TOKENS_FILE = path.join(ROOT, 'packages/desktop/scripts/themes/tokens.json')
const DEFAULTS_FILE = path.join(ROOT, 'packages/desktop/scripts/themes/light-defaults.json')

const PREFIX = { ui: 'fui-', md: 'fmd-' }

const args = new Set(process.argv.slice(2))
const checkOnly = args.has('--check')
const migrate = args.has('--migrate')

const tokens = JSON.parse(fs.readFileSync(TOKENS_FILE, 'utf8'))
const { axis, aliases } = tokens
const aliasOf = new Map(Object.entries(aliases))

/** Chrome-only selectors; every other selector styles the Markdown surface. */
const CHROME_SELECTOR =
  /^(:root|::-webkit-scrollbar|::selection|body|html|\.title-bar|\.side-bar|\.open-project|\.editor-tabs|\.tabs-container|\.recent-files-projects|\.el-|\.notification|\.input-wrapper|\.left-column|\.search|\.command-palette|\.rename)/

/** Prism themes that ship under a different name than the editor theme. */
const PRISM_ALIASES = {
  'claude-style': 'github-light',
  bear: 'github-light',
  'ia-writer-light': 'github-light',
  'material-dark': 'dark',
  light: 'default',
  notion: 'github-light'
}

/**
 * Layout variables the user controls at runtime (`setEditorWidth` writes them
 * at :root). They are not palette, so they must not be re-bound inside
 * `.editor-wrapper` — that would make the width preference a no-op in the
 * editor while the settings window kept obeying it.
 */
const STRUCTURAL = new Set(['editorAreaWidth'])

const referencedNames = css => [...new Set([...css.matchAll(/var\(\s*--(?:fui-|fmd-)([A-Za-z0-9_-]+)/g)].map(m => m[1]))]

const rewrite = (value, kind) =>
  value.replace(/var\(\s*--([A-Za-z0-9_-]+)/g, (match, name) => {
    // Aliases stay public: base.css declares them in both scopes.
    if (aliasOf.has(name)) return `var(--${name}`
    // Same-axis and shared references keep responding to public overrides.
    // Cross-axis references stay private so each palette is independent.
    if (axis[name] === 'dual' || axis[name] === kind) return `var(--${name}`
    return axis[name] ? `var(--${PREFIX[kind]}${name}` : match
  })

function splitTheme (id, css) {
  const blocks = parseBlocks(stripComments(css))
  const root = blocks.find(block => block.selector === ':root')
  if (!root) throw new Error(`${id}: no :root block`)

  const ui = []
  const md = []
  for (const decl of parseDeclarations(root.body)) {
    if (!decl.prop.startsWith('--')) continue
    const name = decl.prop.slice(2)
    if (aliasOf.has(name)) continue // declared globally in base.css
    if (STRUCTURAL.has(name)) continue // layout, user-controlled at :root
    const place = axis[name] ?? 'deprecated'
    // Deprecated names go on both axes: nothing reads them today, but dropping
    // them would change rendering for anyone who styles the app.
    if (place === 'ui' || place === 'dual' || place === 'deprecated') {
      ui.push({ name, value: rewrite(decl.value, 'ui') })
    }
    if (place === 'md' || place === 'dual' || place === 'deprecated') {
      md.push({ name, value: rewrite(decl.value, 'md') })
    }
  }

  const tail = blocks.filter(block => block !== root)
  const renderRules = (list, kind) =>
    list
      .map(block => {
        const body = parseDeclarations(block.body)
          .map(decl => `  ${decl.prop}: ${rewrite(decl.value, kind)};`)
          .join('\n')
        return `${block.selector} {\n${body}\n}`
      })
      .join('\n\n')
  const chromeTail = tail.filter(block => CHROME_SELECTOR.test(block.selector))
  const bodyTail = tail.filter(block => !CHROME_SELECTOR.test(block.selector))
  const renderVars = (list, kind) => list.map(v => `  --${PREFIX[kind]}${v.name}: ${v.value};`).join('\n')

  return {
    uiCss: [
      `/* Folira UI theme: ${id}. Generated from ${id}.theme.css by scripts/themes/build.mjs. */`,
      `:root {\n${renderVars(ui, 'ui')}\n}`,
      chromeTail.length ? renderRules(chromeTail, 'ui') : ''
    ]
      .filter(Boolean)
      .join('\n\n'),
    mdCss: [
      `/* Folira Markdown theme: ${id}. Generated from ${id}.theme.css by scripts/themes/build.mjs. */`,
      `${MD_SCOPE} {\n${renderVars(md, 'md')}\n}`,
      bodyTail.length ? renderRules(bodyTail, 'md') : ''
    ]
      .filter(Boolean)
      .join('\n\n')
  }
}

function closingBrace (source, open) {
  let depth = 0
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++
    else if (source[i] === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  throw new Error('unbalanced braces')
}

/**
 * The built-in light theme has no file of its own: it lives in the `:root`
 * block of index.css. Move it into the same two-file shape so every theme is a
 * pair, and leave index.css with the structural variables only. Values are
 * resolved to literals here because index.css is about to stop declaring them.
 */
function migrateLight () {
  const source = fs.readFileSync(INDEX_CSS, 'utf8')
  const root = parseBlocks(stripComments(source)).find(block => block.selector === ':root')
  const decls = parseDeclarations(root.body)
  const moved = decls.filter(decl => decl.prop.startsWith('--') && axis[decl.prop.slice(2)])
  if (!moved.length) return null
  const literals = new Map(moved.map(decl => [decl.prop.slice(2), decl.value]))
  const ui = []
  const md = []
  for (const decl of moved) {
    const name = decl.prop.slice(2)
    if (aliasOf.has(name)) continue
    const value = resolveValue(literals, name) ?? decl.value
    const place = axis[name]
    if (place === 'ui' || place === 'dual' || place === 'deprecated') ui.push({ name, value })
    if (place === 'md' || place === 'dual' || place === 'deprecated') md.push({ name, value })
  }
  const kept = decls.filter(decl => !moved.includes(decl)).map(decl => `  ${decl.prop}: ${decl.value};`)
  // Replace the body by brace position: `root.body` came from the
  // comment-stripped copy, so a textual replace against the original would
  // silently match nothing.
  const open = source.indexOf('{', source.indexOf(':root'))
  const end = closingBrace(source, open)
  const renderVars = (list, kind) =>
    list.map(v => `  --${PREFIX[kind]}${v.name}: ${v.value};`).join('\n')
  return {
    uiCss: `/* Folira UI theme: light. Generated from index.css by scripts/themes/build.mjs. */\n\n:root {\n${renderVars(
      ui,
      'ui'
    )}\n}`,
    mdCss: `/* Folira Markdown theme: light. Generated from index.css by scripts/themes/build.mjs. */\n\n${MD_SCOPE} {\n${renderVars(
      md,
      'md'
    )}\n}`,
    index: source.slice(0, open + 1) + '\n' + kept.join('\n') + '\n' + source.slice(end),
    removed: moved.length
  }
}

/* ------------------------------------------------------------------ aggregate */

function luminance (value) {
  const hex = value.match(/^#([0-9a-f]{3,8})$/i)
  if (hex) {
    let digits = hex[1]
    if (digits.length === 3) {
      digits = digits
        .split('')
        .map(d => d + d)
        .join('')
    }
    const [r, g, b] = [0, 2, 4].map(i => parseInt(digits.slice(i, i + 2), 16) / 255)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  // The built-in light theme spells its background as rgba(), not hex.
  const fn = value.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i)
  if (fn) {
    const [r, g, b] = fn.slice(1, 4).map(channel => Number(channel) / 255)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  return null
}

/* ------------------------------------------------------------ splash palette */

/**
 * The splash is painted before any stylesheet exists, so its palette ships as a
 * generated classic script plus a JSON mirror for the native window. Both are
 * derived from the manifest's UI swatches — the values a theme card draws — so
 * they cannot drift while `themes:check` runs.
 */
const RENDERER_ROOT = path.join(ROOT, 'packages/desktop/src/renderer')
const SPLASH_SCRIPT_FILE = path.join(RENDERER_ROOT, 'public/splash-theme.js')
const SPLASH_NATIVE_FILE = path.join(ROOT, 'packages/desktop/src-tauri/src/splash-themes.json')

/** Accepts the hex/rgb/rgba spellings the theme files resolve their swatches to. */
function parseColorValue (value) {
  const text = String(value).trim()
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(text)
  if (hex) {
    let digits = hex[1]
    if (digits.length === 3 || digits.length === 4) {
      digits = digits
        .split('')
        .map(digit => digit + digit)
        .join('')
    }
    const [r, g, b] = [0, 2, 4].map(index => parseInt(digits.slice(index, index + 2), 16))
    const alpha = digits.length === 8 ? parseInt(digits.slice(6, 8), 16) / 255 : 1
    return { r, g, b, a: alpha }
  }
  const fn = /^rgba?\(([^)]+)\)$/i.exec(text)
  if (!fn) return null
  const parts = fn[1].split(/[,\s/]+/).filter(Boolean)
  if (parts.length < 3) return null
  const channel = part => {
    const number = Number(part.endsWith('%') ? (parseFloat(part) * 255) / 100 : part)
    return Number.isFinite(number) ? Math.min(255, Math.max(0, number)) : null
  }
  const [r, g, b] = parts.slice(0, 3).map(channel)
  if ([r, g, b].some(value => value === null)) return null
  const alpha = parts[3] === undefined ? 1 : Number(parts[3])
  if (!Number.isFinite(alpha)) return null
  return { r, g, b, a: Math.min(1, Math.max(0, alpha)) }
}

function colorToHex ({ r, g, b }) {
  return '#' + [r, g, b].map(channel => Math.round(channel).toString(16).padStart(2, '0')).join('')
}

/**
 * Flatten a palette colour to the opaque hex the splash paints. A translucent
 * swatch is composited over the surface behind it — the page background, or the
 * window fallback for the background itself — so the first frame is a colour,
 * not an alpha value WebView2 would mix with something unknown.
 */
function normalizeColor (value, backdrop) {
  const color = parseColorValue(value)
  if (!color) throw new Error(`splash: cannot read the colour ${value}`)
  if (color.a >= 1) return colorToHex(color)
  const back = parseColorValue(backdrop)
  if (!back) throw new Error(`splash: cannot read the backdrop ${backdrop}`)
  const mix = (front, rear) => Math.round(front * color.a + rear * (1 - color.a))
  return colorToHex({ r: mix(color.r, back.r), g: mix(color.g, back.g), b: mix(color.b, back.b) })
}

/** WCAG contrast ratio; the splash controls need a real 3:1, not a threshold hue. */
function contrastRatio (foreground, background) {
  const linear = channel => {
    const value = channel / 255
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }
  const luminanceOf = value => {
    const color = parseColorValue(value)
    if (!color) return null
    return 0.2126 * linear(color.r) + 0.7152 * linear(color.g) + 0.0722 * linear(color.b)
  }
  const [first, second] = [luminanceOf(foreground), luminanceOf(background)]
  const [lighter, darker] = [first, second].sort((a, b) => b - a)
  return (lighter + 0.05) / (darker + 0.05)
}

function splashEntries (manifest) {
  return manifest.map(theme => {
    // The window fallback the CSS uses when no cached theme is available; a
    // translucent page colour has to mix with it rather than with nothing.
    const windowFallback = theme.appearance === 'dark' ? '#282828' : '#fafafa'
    const background = normalizeColor(theme.swatches.ui.editorBgColor, windowFallback)
    let logo = normalizeColor(theme.swatches.ui.editorColor, background)
    // A theme may spell its ink with alpha (ulysses' 70% grey). Flattened over
    // the page that can fall under the 3:1 a graphical mark needs; the opaque
    // spelling of the same colour keeps the hue and restores the contrast.
    if (contrastRatio(logo, background) < 3) {
      const opaque = colorToHex(parseColorValue(theme.swatches.ui.editorColor))
      if (contrastRatio(opaque, background) >= contrastRatio(logo, background)) logo = opaque
    }
    if (contrastRatio(logo, background) < 3) {
      throw new Error(`splash: ${theme.id} logo cannot reach 3:1 on ${background}`)
    }
    const accent = normalizeColor(theme.swatches.ui.themeColor, background)
    // An accent that cannot carry the sweep on its own page is decoration on a
    // card but unreadable as a progress bar; the ink step is always legible.
    const progress = contrastRatio(accent, background) >= 3 ? accent : logo
    const logoColor = parseColorValue(logo)
    const track = `rgba(${logoColor.r}, ${logoColor.g}, ${logoColor.b}, 0.12)`
    return { id: theme.id, background, logo, progress, track, appearance: theme.appearance }
  })
}

const jsString = value => `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`

/** Identifier keys stay unquoted so the generated script passes the repo lint. */
const themeKey = id => (/^[A-Za-z_$][\w$]*$/.test(id) ? id : jsString(id))

function renderSplashScript (entries) {
  const mapLines = entries.map((entry, index) => {
    const comma = index === entries.length - 1 ? '' : ','
    return `    ${themeKey(entry.id)}: { background: ${jsString(entry.background)}, logo: ${jsString(
      entry.logo
    )}, progress: ${jsString(entry.progress)}, track: ${jsString(entry.track)}, appearance: ${jsString(
      entry.appearance
    )} }${comma}`
  })
  return [
    '/*',
    ' * Generated by scripts/themes/build.mjs — do not edit.',
    ' *',
    ' * The splash in the cached theme, read synchronously from the id',
    ' * `tauri-bridge/theme.ts` writes after a successful commit. The markup and',
    ' * styles in index.html are static; this only re-points their custom',
    ' * properties, so a missing, stale or unreadable cache leaves the',
    ' * `prefers-color-scheme` fallbacks in charge. A classic script on purpose:',
    ' * a module would execute after the body is parsed, which is the frame this',
    ' * exists to style.',
    ' */',
    '(function () {',
    '  const THEMES = {',
    ...mapLines,
    '  }',
    '',
    '  try {',
    '    let theme = null',
    '    const nativeId = window.__FOLIRA_SPLASH_THEME__',
    '    // Validate the native source first. Reading WebView storage only when',
    '    // that source is absent or stale also means a SecurityError from storage',
    '    // cannot discard an otherwise valid native theme.',
    '    if (nativeId && Object.prototype.hasOwnProperty.call(THEMES, nativeId)) {',
    '      theme = THEMES[nativeId]',
    '    }',
    '    if (!theme) {',
    '      try {',
    "        const cachedId = window.localStorage.getItem('mt-tauri-theme')",
    '        if (cachedId && Object.prototype.hasOwnProperty.call(THEMES, cachedId)) {',
    '          theme = THEMES[cachedId]',
    '        }',
    '      } catch {',
    '        /* Storage denied: the native source or media fallback still paints. */',
    '      }',
    '    }',
    '    if (!theme) return',
    '',
    '    const root = document.documentElement',
    "    root.style.setProperty('--splash-bg', theme.background)",
    "    root.style.setProperty('--splash-logo', theme.logo)",
    "    root.style.setProperty('--splash-progress', theme.progress)",
    "    root.style.setProperty('--splash-track', theme.track)",
    "    root.style.setProperty('color-scheme', theme.appearance)",
    '  } catch {',
    '    /* Storage or CSSOM unavailable: the media fallback paints. */',
    '  }',
    '})()',
    ''
  ].join('\n')
}

function generateSplashAssets (manifest) {
  const entries = splashEntries(manifest)
  writeFile(SPLASH_SCRIPT_FILE, renderSplashScript(entries))
  writeFile(
    SPLASH_NATIVE_FILE,
    JSON.stringify(Object.fromEntries(entries.map(entry => [entry.id, entry.background])), null, 2) + '\n'
  )
}

const titleCase = id =>
  id
    .split('-')
    .map(word =>
      word.length <= 3 && /^[a-z]+$/.test(word) ? word.toUpperCase() : word[0].toUpperCase() + word.slice(1)
    )
    .join(' ')

// Ids whose product name is not a title-cased slug. `titleCase` shortens a word
// of three letters or less to upper case (`one-dark` → "One Dark"), which is
// right for "One" and wrong for "GitHub". A word it only capitalises stays
// wrong wherever the product spells it with an inner capital: "gitbook" would
// become "Gitbook".
const LABELS = {
  'github-light': 'GitHub Light',
  'ia-writer-light': 'iA Writer Light',
  'paper-sepia': 'Paper / Sepia',
  'typora-gitbook': 'Typora GitBook'
}

const labelOf = id => LABELS[id] ?? titleCase(id)

function renderBaseCss (lightLiterals, lightDefaults) {
  const themeNames = Object.keys(axis)
    .filter(name => !aliasOf.has(name))
    .filter(name => !STRUCTURAL.has(name))
    .sort()
  // The pre-split index.css declared many defaults as references (an accent,
  // a hover state), and a reference has to stay a reference: resolving it to
  // the light literal froze those names to the built-in palette, which is how
  // a dark theme kept a green accent.
  const literal = name => lightLiterals.get(name) ?? 'initial'
  // A name a theme omits falls back to what the pre-split stylesheet said. When
  // that default was itself a reference (an accent, a hover state) it has to
  // stay one, or the value freezes to the built-in palette — a dark theme kept
  // the light green because `--highlightThemeColor: var(--themeColor)` had been
  // resolved against the built-in theme.
  const reference = (kind, target, self) => {
    // A reference has to read the *published* name, not the axis one: custom CSS
    // overrides `--themeColor` (the name components and users know), and a
    // derived default that pointed at `--fui-themeColor` ignored it. The editor
    // mirror of that rule lands in the same scope, so both axes follow.
    if (target === self) return literal(target)
    return `var(--${target}, ${literal(target)})`
  }
  const fallback = (name, kind) => {
    const raw = lightDefaults.get(name)
    if (raw === undefined) return literal(name)
    return raw.replace(/var\(\s*--([\w-]+)\s*\)/g, (match, target) => reference(kind, target, name))
  }
  // Reference an axis only where it declares the name: pointing at an
  // `--fmd-` that no Markdown palette defines reads as a typo to
  // theme-variables.spec.ts, which requires every var() to resolve.
  const rootValue = name =>
    axis[name] === 'md'
      ? fallback(name, 'ui')
      : `var(--${PREFIX.ui}${name}, ${fallback(name, 'ui')})`
  const scopeValue = name => {
    if (axis[name] === 'md') return `var(--${PREFIX.md}${name}, ${fallback(name, 'md')})`
    if (axis[name] !== 'dual') return `var(--${PREFIX.ui}${name}, ${fallback(name, 'ui')})`
    return `var(--${PREFIX.md}${name}, var(--${PREFIX.ui}${name}, ${fallback(name, 'md')}))`
  }
  const root = [
    ...themeNames.map(name => `  --${name}: ${rootValue(name)};`),
    ...[...aliasOf].map(([kebab, camel]) => `  --${kebab}: var(--${camel});`)
  ]
  // The page itself follows the Markdown axis. `.editor-with-tabs` paints the
  // background behind this element from :root, so leaving the wrapper
  // transparent let a dark UI pack show through a light body (and the reverse)
  // in a mixed pair.
  const page = [
    '  background-color: var(--editorBgColor);',
    '  color: var(--editorColor);'
  ]
  // Structural names are deliberately absent here: :root keeps the value
  // index.css declares, so `setEditorWidth` and user CSS reach the editor.
  const scope = [
    ...themeNames.map(name => `  --${name}: var(--folira-user-${name}, ${scopeValue(name)});`),
    ...[...aliasOf].map(([kebab, camel]) => `  --${kebab}: var(--folira-user-${kebab}, var(--${camel}));`)
  ]
  return [
    '/*',
    ' * Publishes the variable names the components already read.',
    ' *',
    ' * The chrome reads them from :root, so they resolve against the UI theme.',
    ' * Everything inside .editor-wrapper re-binds them to the Markdown theme',
    ' * first, which is what lets the two axes move independently. The last',
    ' * fallback is the built-in light value, so a theme that omits a name still',
    ' * renders the way it did when index.css carried those defaults.',
    ' *',
    ' * The kebab-case aliases are declared in both scopes on purpose: a custom',
    ' * property resolves where it is declared, so inheriting the alias from',
    ' * :root would pin it to the UI palette inside the editor.',
    ' *',
    ' * Root bindings override Muya defaults. The editor defaults sit in',
    ' * `folira-base`, below direct user rules, and first read the inherited',
    ' * `--folira-user-*` bindings added to the original custom CSS rules.',
    ' * The browser preserves their cascade and computes references in place.',
    ' *',
    ' * Generated by scripts/themes/build.mjs — do not edit.',
    ' */',
    '@layer folira-base;',
    '',
    ':root {',
    root.join('\n'),
    '}',
    '',
    '@layer folira-base {',
    `${MD_SCOPE} {`,
    scope.join('\n'),
    page.join('\n'),
    '}',
    '}',
    ''
  ].join('\n')
}

/* --------------------------------------------------------------------- main */

// Compare and write LF, ignore the checkout's line endings: on Windows these
// files arrive as CRLF, and a --check that compared them verbatim would report
// every generated file stale on every clone.
function normalizeEol (text) {
  return text.replace(/\r\n/g, '\n')
}

function writeFile (file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  content = normalizeEol(content)
  const previous = fs.existsSync(file) ? normalizeEol(fs.readFileSync(file, 'utf8')) : null
  if (previous === content) return
  if (checkOnly) {
    console.error(`stale: ${path.relative(ROOT, file)}`)
    process.exitCode = 1
    return
  }
  fs.writeFileSync(file, content)
}

const idsIn = dir =>
  fs
    .readdirSync(path.join(THEMES, dir))
    .filter(name => name.endsWith('.css'))
    .map(name => name.replace(/\.css$/, ''))
    .sort()

/**
 * The pre-split stylesheet spelled 31 defaults as references (`--themeColor`,
 * `--editorColor`), and a theme file has to keep them as references: frozen to
 * the light literal they ignore a user overrides of the referenced name. The
 * split resolved them once; put the reference back into the light theme.
 */
/**
 * The pre-split stylesheet spelled many defaults as references (`--themeColor`,
 * `--buttonPrimaryBgColor`), and a theme that inherited such a default has to
 * keep the reference: frozen to a literal it ignores both a user override of
 * the referenced name and the theme's own palette. Only a value that still
 * matches what the default would resolve to in this theme is rewritten — a
 * theme that overrides the name keeps its literal.
 */
/** Every name a theme declares, across both axes, with the axis prefix stripped. */
/** Expands the var() calls of a value with a theme's own literals, or null. */
function resolveText (text, literals) {
  let out = text
  for (let depth = 0; depth < 8; depth++) {
    let changed = false
    out = out.replace(/var\(\s*--([A-Za-z0-9_-]+)\s*\)/g, (match, name) => {
      const value = resolveValue(literals, name)
      if (value === null) return match
      changed = true
      return value
    })
    if (!changed) break
  }
  return out.includes('var(') ? null : out
}
/**
 * The literals one axis resolves its references against, with the axis prefix
 * stripped.
 *
 * restoreReferences runs per file because a theme's halves are two scopes: the
 * chrome's `--themeColor` is not the Markdown `--themeColor`, and GitBook keeps
 * a different one in each. Merging the files with the Markdown half last let a
 * body colour decide whether a chrome literal "was" the default, so the
 * explicit `#0f5fd8` button hover compared against the body accent and was
 * rewritten to `var(--buttonPrimaryBgColor)` — a reference that then resolved
 * to the wrong blue. The own axis is read last so it wins every name both
 * halves declare; the other half only fills names this axis leaves undefined,
 * which is what a cross-axis `var()` needs to resolve at all.
 */
function themeLiterals (id, kind) {
  const literals = new Map()
  for (const which of [kind === 'ui' ? 'md' : 'ui', kind]) {
    const file = path.join(THEMES, `${which}/${id}.css`)
    if (!fs.existsSync(file)) continue
    for (const [name, value] of scopeVariables(fs.readFileSync(file, 'utf8'), which)) {
      if (!name.startsWith(PREFIX[which])) continue
      literals.set(name.slice(PREFIX[which].length), value)
    }
  }
  return literals
}
function restoreReferences (kind, file, defaults, literals) {
  let css = normalizeEol(fs.readFileSync(file, 'utf8'))
  for (const [name, value] of defaults) {
    const text = String(value)
    if (!text.includes('var(')) continue
    // A copied reference is evaluated in the editor scope, so a target on the
    // other axis would drag that palette across (`--h1Color:
    // var(--headingColor)` turned white under a dark chrome). Keep the
    // reference only when every target is shared or same-axis.
    const targets = [...text.matchAll(/var\(\s*--([A-Za-z0-9_-]+)/g)].map(match => axis[aliasOf.get(match[1]) ?? match[1]])
    if (!targets.every(target => target === 'dual' || target === kind)) continue
    // Compare against the value the default would resolve to *in this theme*,
    // not against the theme's own literal for the same name (that always matches).
    const expected = resolveText(text, literals)
    if (expected === null) continue
    const pattern = new RegExp(`(\\n\\s*--${PREFIX[kind]}${name}:\\s*)[^;]*(;)`)
    css = css.replace(pattern, (match, head, tail, offset) => {
      const current = match.slice(head.length, match.length - 1).trim()
      return current === expected.trim() ? `${head}${text}${tail}` : match
    })
  }
  writeFile(file, css)
}

/**
 * Variables declared in a theme's palette block. Tail rules may also declare
 * public variables in a narrower scope (Bear's `.side-bar` is the first user),
 * and those must not leak into the manifest literals or the axis validation.
 */
function scopeVariables (css, kind) {
  const block = parseBlocks(stripComments(css)).find(candidate => candidate.selector === BLOCK_OF[kind])
  return block ? variablesOf(block.body) : new Map()
}

function aggregate () {
  const uiIds = idsIn('ui')
  const mdIds = idsIn('md')
  const onlyUi = uiIds.filter(id => !mdIds.includes(id))
  const onlyMd = mdIds.filter(id => !uiIds.includes(id))
  if (onlyUi.length || onlyMd.length) {
    // A theme is a pair for now: the picker lists one id per card and the
    // preview needs both stylesheets to render it. Per-axis registries would
    // let a file exist alone; that is a Phase 3 change, not a silent fallback.
    throw new Error(
      `themes are pairs — every id needs ui/<id>.css and md/<id>.css (ui only: [${onlyUi}], md only: [${onlyMd}])`
    )
  }

  const prismDir = path.join(THEMES, 'prismjs')
  const prismIds = new Set(
    fs
      .readdirSync(prismDir)
      .filter(name => name.endsWith('.theme.css'))
      .map(name => name.replace(/\.theme\.css$/, ''))
  )

  const lightDefaults = new Map(
    Object.entries(JSON.parse(fs.readFileSync(DEFAULTS_FILE, 'utf8')))
  )
  for (const id of uiIds) restoreReferences('ui', path.join(THEMES, `ui/${id}.css`), lightDefaults, themeLiterals(id, 'ui'))
  for (const id of mdIds) restoreReferences('md', path.join(THEMES, `md/${id}.css`), lightDefaults, themeLiterals(id, 'md'))
  const lightLiterals = new Map()
  for (const file of ['ui/light.css', 'md/light.css']) {
    for (const [name, value] of variablesOf(fs.readFileSync(path.join(THEMES, file), 'utf8'))) {
      const bare = name.startsWith(PREFIX.ui) ? name.slice(PREFIX.ui.length) : name.slice(PREFIX.md.length)
      if (!lightLiterals.has(bare)) lightLiterals.set(bare, value)
    }
  }

  const manifest = uiIds.map(id => {
    const uiCss = fs.readFileSync(path.join(THEMES, `ui/${id}.css`), 'utf8')
    const mdCss = fs.readFileSync(path.join(THEMES, `md/${id}.css`), 'utf8')
    const uiVariables = scopeVariables(uiCss, 'ui')
    const mdVariables = scopeVariables(mdCss, 'md')
    for (const name of uiVariables.keys()) {
      if (!name.startsWith(PREFIX.ui)) throw new Error(`ui/${id}.css declares non-ui variable --${name}`)
    }
    for (const name of mdVariables.keys()) {
      if (!name.startsWith(PREFIX.md)) throw new Error(`md/${id}.css declares non-md variable --${name}`)
    }
    // Only the palette block contributes to the card/manifest. A chrome tail
    // scope such as `.side-bar` may override public names for its subtree, but
    // it must not decide the fallback palette or the light/dark flag.
    const uiLiterals = new Map()
    for (const [name, value] of uiVariables) {
      uiLiterals.set(name.slice(PREFIX.ui.length), value)
    }
    const mdLiterals = new Map()
    for (const [name, value] of mdVariables) {
      mdLiterals.set(name.slice(PREFIX.md.length), value)
    }
    // The chrome decides the light/dark flag, so it wins a name both halves
    // declare — `editorBgColor` is the page in one file and the frame in the
    // other, and the frame is what a card looks like.
    const literals = new Map([...mdLiterals, ...uiLiterals])
    const background = resolveValue(literals, 'editorBgColor')
    const lum = background === null ? null : luminance(background.trim())
    if (lum === null) throw new Error(`${id}: cannot resolve editorBgColor for the appearance flag`)
    const prism = PRISM_ALIASES[id] ?? (prismIds.has(id) ? id : null)
    return {
      id,
      label: labelOf(id),
      appearance: lum > 0.5 ? 'light' : 'dark',
      prism,
      swatches: swatchesOf(uiLiterals, mdLiterals, id)
    }
  })

  writeFile(path.join(THEMES, 'base.css'), renderBaseCss(lightLiterals, lightDefaults))
  writeFile(path.join(THEMES, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  // Fixture mode only redirects THEMES; the splash outputs live in the real
  // renderer and native trees, so a fixture run must not write or check them.
  if (!process.env.FOLIRA_THEMES_DIR) generateSplashAssets(manifest)
  console.log(
    `themes: ${manifest.length} (${manifest.filter(t => t.appearance === 'light').length} light / ${
      manifest.filter(t => t.appearance === 'dark').length
    } dark), variables: ${Object.keys(axis).length}, aliases: ${aliasOf.size}`
  )
}

/* -------------------------------------------------------- normalisation */

const BLOCK_OF = { ui: ':root', md: MD_SCOPE }

/**
 * Rewrites only the variable block of a theme file. The tail rules are kept
 * byte-for-byte: they carry hand-written layout, not palette.
 */
function rewriteThemeFile (id, kind, transform) {
  const file = path.join(THEMES, `${kind}/${id}.css`)
  const source = fs.readFileSync(file, 'utf8')
  const block = parseBlocks(stripComments(source)).find(candidate => candidate.selector === BLOCK_OF[kind])
  if (!block) throw new Error(`${kind}/${id}.css: no ${BLOCK_OF[kind]} block`)

  const decls = parseDeclarations(block.body)
  const next = transform(decls)
  if (next === null) return

  const rendered = next.map(decl => `  ${decl.prop}: ${decl.value};`).join('\n')
  const open = source.indexOf('{', source.indexOf(BLOCK_OF[kind]))
  const end = closingBrace(source, open)
  writeFile(file, `${source.slice(0, open + 1)}\n${rendered}\n${source.slice(end)}`)
}

const bareName = (kind, prop) => prop.slice(2 + PREFIX[kind].length)

/** `--editorAreaWidth` belongs to the layout, not to either palette. */
function stripStructural (id) {
  for (const kind of ['ui', 'md']) {
    rewriteThemeFile(id, kind, decls => {
      const kept = decls.filter(decl => !STRUCTURAL.has(bareName(kind, decl.prop)))
      return kept.length === decls.length ? null : kept
    })
  }
}

/**
 * A declaration may reference a name the other axis owns (`--fmd-floatShadow`
 * used by a Markdown-only rule while `floatShadow` is chrome). Copying the
 * donor's value onto this axis keeps the reference intact and keeps the axis
 * independent; leaving it out resolves to nothing and drops the declaration.
 */
function promoteCrossAxis (id) {
  const files = { ui: `ui/${id}.css`, md: `md/${id}.css` }
  const known = {}
  const refs = {}
  for (const kind of ['ui', 'md']) {
    known[kind] = new Map()
    const css = fs.readFileSync(path.join(THEMES, files[kind]), 'utf8')
    for (const [name, value] of scopeVariables(css, kind)) known[kind].set(name.slice(PREFIX[kind].length), value)
    refs[kind] = referencedNames(css)
  }

  for (const kind of ['ui', 'md']) {
    const other = kind === 'ui' ? 'md' : 'ui'
    rewriteThemeFile(id, kind, decls => {
      const declared = new Set(decls.map(decl => bareName(kind, decl.prop)))
      const pending = [...refs[kind]]
      let changed = false
      while (pending.length) {
        const name = pending.shift()
        if (declared.has(name)) continue
        const donor = known[kind].get(name) ?? known[other].get(name)
        if (donor === undefined) {
          throw new Error(`${files[kind]}: --${PREFIX[kind]}${name} is referenced but no theme defines it`)
        }
        // Re-home the donor's own references so the copy inherits nothing.
        const value = donor.replace(/var\(\s*--(?:fui-|fmd-)([A-Za-z0-9_-]+)/g, (whole, ref) => {
          pending.push(ref)
          return `var(--${PREFIX[kind]}${ref}`
        })
        decls.push({ prop: `--${PREFIX[kind]}${name}`, value })
        declared.add(name)
        known[kind].set(name, value)
        changed = true
      }
      return changed ? decls : null
    })
  }
}

/**
 * Publish shared and same-axis dependencies so user overrides keep driving
 * derived values. Cross-axis dependencies keep their private bindings, which
 * prevents one palette from picking up the other palette's colours.
 */
function publishAxisReferences (id) {
  for (const kind of ['ui', 'md']) {
    const file = path.join(THEMES, `${kind}/${id}.css`)
    const source = fs.readFileSync(file, 'utf8')
    const next = source.replace(/var\(\s*--(?:fui-|fmd-)([A-Za-z0-9_-]+)/g, (whole, name) =>
      axis[name] === 'dual' || axis[name] === kind ? `var(--${name}` : whole)
    if (next !== source) writeFile(file, next)
  }
}

/** index.css owns the layout defaults the themes no longer declare. */
function ensureStructuralDefault () {
  const source = fs.readFileSync(INDEX_CSS, 'utf8')
  if (source.includes('--editorAreaWidth:')) return
  const open = source.indexOf('{', source.indexOf(':root'))
  const end = closingBrace(source, open)
  const line =
    '\n  /* Layout, set by the width preference; not part of either axis. Typora\'s' +
    '\n     writing area is a centred column that a wider window only pads, and its' +
    '\n     cap is generous, so the default matches it rather than hugging the' +
    '\n     middle of a large screen. */' +
    '\n  --editorAreaWidth: 1400px;'
  writeFile(INDEX_CSS, `${source.slice(0, end)}${line}\n${source.slice(end)}`)
}

function normalize () {
  for (const id of idsIn('ui')) {
    stripStructural(id)
    promoteCrossAxis(id)
    // A promotion can reveal a reference the donor itself made to a name that
    // only became known in this pass, so settle it in a second run.
    promoteCrossAxis(id)
    publishAxisReferences(id)
  }
  ensureStructuralDefault()
}

if (migrate) {
  const legacy = fs
    .readdirSync(THEMES)
    .filter(name => name.endsWith('.theme.css'))
    .sort()
  if (!legacy.length) throw new Error('no legacy *.theme.css files left to migrate')
  for (const file of legacy) {
    const id = file.replace(/\.theme\.css$/, '')
    const result = splitTheme(id, fs.readFileSync(path.join(THEMES, file), 'utf8'))
    writeFile(path.join(THEMES, `ui/${id}.css`), result.uiCss)
    writeFile(path.join(THEMES, `md/${id}.css`), result.mdCss)
  }
  const light = migrateLight()
  if (light) {
    writeFile(path.join(THEMES, 'ui/light.css'), light.uiCss)
    writeFile(path.join(THEMES, 'md/light.css'), light.mdCss)
    writeFile(INDEX_CSS, light.index)
    console.log(`migrated ${legacy.length} themes, moved ${light.removed} light variables out of index.css`)
  } else {
    console.log(`migrated ${legacy.length} themes (light already migrated)`)
  }
}

normalize()
aggregate()
