import { allowLocalImageCopy } from '@/tauri-bridge/image-access'
import { getHash } from '@/util/fileSystem'
import type { UploadImagePreferences } from '@/util/fileSystem'

export type ImageUploadStatus =
  | 'uploading'
  | 'retryable'
  | 'ready'
  | 'ready-local'
  | 'done'
  | 'discarded'

export type ImageUploadSource = string | File

export interface ImageUploadTask {
  /** The Muya target id; one image insertion has exactly one task. */
  taskId: string
  tabId: string
  targetId: string
  alt: string
  title: string
  localImage: ImageUploadSource
  /** Absolute path when the local copy succeeded. */
  localSrc: string
  /** Relative path written into Markdown for project-internal attachments. */
  localMarkdownSrc?: string
  docPathname: string
  preferences: UploadImagePreferences
  status: ImageUploadStatus
  retrying: boolean
  settled: boolean
  finalSrc: string | null
  promise: Promise<string>
  resolve: (src: string) => void
}

const tasks = new Map<string, ImageUploadTask>()

export const createImageUploadTask = (
  input: Omit<ImageUploadTask, 'status' | 'retrying' | 'settled' | 'finalSrc' | 'promise' | 'resolve'>
): ImageUploadTask => {
  let settle!: (src: string) => void
  const promise = new Promise<string>((resolve) => {
    settle = resolve
  })
  const task: ImageUploadTask = {
    ...input,
    status: 'uploading',
    retrying: false,
    settled: false,
    finalSrc: null,
    promise,
    resolve: settle
  }
  tasks.set(task.taskId, task)
  return task
}

export const getImageUploadTask = (taskId: string): ImageUploadTask | undefined =>
  tasks.get(taskId)

export const imageUploadTasksForTab = (tabId: string): ImageUploadTask[] =>
  [...tasks.values()].filter((task) => task.tabId === tabId)

export const imageUploadTabIds = (): string[] => [...new Set([...tasks.values()].map((task) => task.tabId))]

/** Start at most one retry request per image task. */
export const beginImageUploadRetry = (task: ImageUploadTask): boolean => {
  if (task.retrying || task.status === 'done' || task.status === 'discarded') return false
  task.retrying = true
  return true
}

export const endImageUploadRetry = (task: ImageUploadTask): void => {
  task.retrying = false
}

/** Settle the pending imageAction promise once. */
export const settleImageUploadTask = (task: ImageUploadTask, src: string): void => {
  if (!task.settled) {
    task.settled = true
    task.resolve(src)
  }
  // Keep retryable/ready tasks: their notification or activation flush still
  // needs the record. Done tasks are no longer addressable by any UI.
  if (task.status === 'done' || task.status === 'discarded') tasks.delete(task.taskId)
}

/** Resolve retryable tasks whose editor target was rebuilt by a tab switch. */
export const releaseDetachedImageUploadTasks = (activeTabId: string): void => {
  for (const task of tasks.values()) {
    if (task.tabId === activeTabId || task.status !== 'retryable' || task.settled) continue
    settleImageUploadTask(task, task.localSrc)
  }
}

export const cancelImageUploadTask = (task: ImageUploadTask): void => {
  task.status = 'discarded'
  settleImageUploadTask(task, task.localSrc)
  tasks.delete(task.taskId)
}

export const cancelImageUploadTasksForTab = (tabId: string): void => {
  for (const task of imageUploadTasksForTab(tabId)) cancelImageUploadTask(task)
}

const encodeImageDestination = (src: string): string => {
  const destination = /^[a-z][a-z0-9+.-]*:\/\//i.test(src) ? src : src.replace(/#/g, '%23')
  return destination
    .replace(/ /g, '%20')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/[\\&<>]/g, (char) => `\\${char}`)
}

const escapeMarkdownAlt = (alt: string): string =>
  alt.replace(/([\\[\]])/g, '\\$1').replace(/\r?\n/g, ' ')

/** End index of blockquote/list container prefixes at the start of a line. */
const containerPrefixEnd = (line: string): number => {
  let index = 0
  let indent = 0
  while (index < line.length && indent < 3 && line[index] === ' ') {
    index += 1
    indent += 1
  }
  for (;;) {
    const before = index
    if (line[index] === '>') {
      index += 1
      if (line[index] === ' ') index += 1
      indent = 0
      while (index < line.length && indent < 3 && line[index] === ' ') {
        index += 1
        indent += 1
      }
      if (index !== before) continue
    }
    const marker = /^(?:[-+*]|\d{1,9}[.)])(?:[ \t]+)/.exec(line.slice(index))
    if (marker) {
      index += marker[0].length
      indent = 0
      continue
    }
    return index
  }
}

/** Ranges whose text must never be treated as an inline image. */
const buildProtectedRanges = (markdown: string): Array<[number, number]> => {
  const ranges: Array<[number, number]> = []
  for (const match of markdown.matchAll(/<!--[\s\S]*?-->/g)) {
    if (match.index !== undefined) ranges.push([match.index, match.index + match[0].length])
  }
  const lines = markdown.split('\n')
  let lineStart = 0
  let fence: { char: string; length: number } | null = null
  for (const line of lines) {
    const lineEnd = lineStart + line.length
    if (fence) {
      ranges.push([lineStart, lineEnd])
      const close = new RegExp(`^\\s{0,3}${fence.char}{${fence.length},}\\s*$`)
      if (close.test(line.slice(containerPrefixEnd(line)))) fence = null
      lineStart = lineEnd + 1
      continue
    }
    // Four-space indentation is code, not a fence, even when it happens to
    // begin with backticks.
    if (/^ {4}/.test(line)) {
      ranges.push([lineStart, lineEnd])
      lineStart = lineEnd + 1
      continue
    }
    const content = line.slice(containerPrefixEnd(line))
    const open = /^\s{0,3}(`{3,}|~{3,})/.exec(content)
    if (open) {
      ranges.push([lineStart, lineEnd])
      fence = { char: open[1][0], length: open[1].length }
    }
    lineStart = lineEnd + 1
  }
  return ranges
}

interface ParsedImage {
  alt: string
  /** Original whitespace + title between the destination and the closing `)`. */
  titleSuffix: string
  end: number
}

/** Parse one inline image at `start`; returns null for anything else. */
const parseImageAt = (line: string, start: number): ParsedImage | null => {
  if (!line.startsWith('![', start)) return null
  let cursor = start + 2
  let alt = ''
  while (cursor < line.length) {
    const char = line[cursor]
    if (char === '\\' && cursor + 1 < line.length) {
      alt += line[cursor + 1]
      cursor += 2
      continue
    }
    if (char === ']') break
    alt += char
    cursor += 1
  }
  if (line[cursor] !== ']' || line[cursor + 1] !== '(') return null
  cursor += 2

  let destEnd = cursor
  if (line[cursor] === '<') {
    const closeAngle = line.indexOf('>', cursor + 1)
    if (closeAngle < 0) return null
    destEnd = closeAngle + 1
  } else {
    let depth = 0
    while (cursor < line.length) {
      const char = line[cursor]
      if (char === '\\' && cursor + 1 < line.length) {
        cursor += 2
        continue
      }
      if (char === '(') depth += 1
      if (char === ')') {
        if (depth === 0) break
        depth -= 1
      }
      if ((char === ' ' || char === '\t') && depth === 0) break
      cursor += 1
    }
    destEnd = cursor
  }

  let titleEnd = destEnd
  while (line[titleEnd] === ' ' || line[titleEnd] === '\t') titleEnd += 1
  let close = titleEnd
  const quote = line[titleEnd]
  if (quote === '"' || quote === "'") {
    let index = titleEnd + 1
    while (index < line.length) {
      if (line[index] === '\\') index += 2
      else if (line[index] === quote) {
        index += 1
        break
      } else index += 1
    }
    close = index
  } else if (quote === '(') {
    let depth = 1
    let index = titleEnd + 1
    while (index < line.length && depth > 0) {
      if (line[index] === '\\') index += 2
      else {
        if (line[index] === '(') depth += 1
        if (line[index] === ')') depth -= 1
        index += 1
      }
    }
    close = index
  }
  while (line[close] === ' ' || line[close] === '\t') close += 1
  if (line[close] !== ')') return null

  return {
    alt,
    titleSuffix: line.slice(destEnd, close),
    end: close + 1
  }
}

/** Replace the real inline image whose alt is `targetId`, leaving code intact. */
const replaceTargetImage = (
  markdown: string,
  targetId: string,
  src: string,
  alt: string
): string => {
  const protectedRanges = buildProtectedRanges(markdown)
  const lines = markdown.split('\n')
  let lineStart = 0
  for (const line of lines) {
    let cursor = 0
    while (cursor < line.length) {
      if (line[cursor] === '`') {
        let run = 1
        while (line[cursor + run] === '`') run += 1
        const close = line.indexOf('`'.repeat(run), cursor + run)
        cursor = close >= 0 ? close + run : cursor + run
        continue
      }
      if (line.startsWith('![', cursor)) {
        const image = parseImageAt(line, cursor)
        if (image) {
          if (image.alt === targetId) {
            const absStart = lineStart + cursor
            const absEnd = absStart + image.end - cursor
            const inside = protectedRanges.some(([rangeStart, rangeEnd]) =>
              absStart < rangeEnd && absEnd > rangeStart
            )
            let backslashes = 0
            for (let index = absStart - 1; index >= 0 && markdown[index] === '\\'; index -= 1) {
              backslashes += 1
            }
            if (!inside && backslashes % 2 === 0) {
              const replacement = `![${escapeMarkdownAlt(alt)}](${encodeImageDestination(src)}${image.titleSuffix})`
              return `${markdown.slice(0, absStart)}${replacement}${markdown.slice(absEnd)}`
            }
          }
          cursor = image.end
          continue
        }
      }
      cursor += 1
    }
    lineStart += line.length + 1
  }
  return markdown
}

/**
 * Replace a pending target's current src with its finished local copy for a
 * save serialization. This is deliberately a serialization transform, not a
 * live-document edit: a background tab with no mounted engine cannot apply a
 * block edit, but its saved Markdown must not contain a multi-megabyte data URL
 * when the attachment already exists. Only a real inline image with the target
 * alt is touched; fenced/inline code and other image titles stay untouched.
 */
const taskSource = (task: ImageUploadTask): string | null => {
  if (task.status === 'ready') return task.finalSrc ?? task.localSrc
  if (
    task.status === 'ready-local' ||
    task.status === 'uploading' ||
    task.status === 'retryable'
  ) {
    return task.localMarkdownSrc || task.localSrc
  }
  return null
}

export const materializePendingImageLocals = (tabId: string, markdown: string): string => {
  let result = markdown
  for (const task of imageUploadTasksForTab(tabId)) {
    const src = taskSource(task)
    if (src) result = replaceTargetImage(result, task.targetId, src, task.alt)
  }
  return result
}

/**
 * Save-As can point a pending local attachment at a different directory. Copy
 * the existing file next to the target document and serialize that relative
 * link, instead of carrying a relative link that resolves back to the old
 * document's folder.
 */
export const materializePendingImageLocalsForSave = async(
  tabId: string,
  markdown: string,
  targetPathname: string | null
): Promise<string> => {
  if (!targetPathname) return materializePendingImageLocals(tabId, markdown)
  const pending = imageUploadTasksForTab(tabId)
  if (!pending.length) return markdown
  const targetDir = window.path.dirname(targetPathname)
  let result = markdown
  for (const task of pending) {
    let src = taskSource(task)
    if (!src) continue
    if (task.status !== 'ready' && task.localSrc) {
      const oldDir = task.docPathname ? window.path.dirname(task.docPathname) : null
      if (!oldDir || window.path.resolve(oldDir) !== window.path.resolve(targetDir)) {
        // Content-addressed name: an existing same-named file with different
        // bytes is never silently reused, and identical bytes deduplicate.
        const rawBytes = await window.fileUtils.readFile(task.localSrc) as unknown
        const bytes = rawBytes instanceof Uint8Array
          ? rawBytes
          : rawBytes instanceof ArrayBuffer
            ? new Uint8Array(rawBytes)
            : Uint8Array.from(rawBytes as number[])
        const hash = await getHash(bytes, 'binary', 'sha1')
        const baseDir = task.localMarkdownSrc &&
          !window.path.isAbsolute(task.localMarkdownSrc) &&
          !task.localMarkdownSrc.startsWith('..')
          ? window.path.dirname(task.localMarkdownSrc)
          : 'assets'
        const fileName = `${hash}-${window.path.basename(task.localSrc)}`
        const relativeCandidate = baseDir && baseDir !== '.' ? window.path.join(baseDir, fileName) : fileName
        const targetFile = window.path.join(targetDir, relativeCandidate)
        try {
          await window.fileUtils.ensureDir(window.path.dirname(targetFile))
          if (!(await window.fileUtils.pathExists(targetFile))) {
            await window.fileUtils.copy(task.localSrc, targetFile)
          }
          await allowLocalImageCopy(targetFile)
          src = relativeCandidate
        } catch {
          // Copy failure is not fatal for the save; an absolute source still
          // opens on this machine, unlike a link resolving into the old folder.
          src = task.localSrc
        }
      }
    }
    result = replaceTargetImage(result, task.targetId, src, task.alt)
  }
  return result
}

export const clearImageUploadTasks = (): void => {
  tasks.clear()
}
