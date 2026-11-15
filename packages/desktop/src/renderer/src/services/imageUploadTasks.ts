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

interface ParsedImage {
  alt: string
  destination: string
  /** Whitespace + optional title between the destination and closing `)`. */
  titleSuffix: string
  end: number
}

const encodeImageDestination = (src: string): string => {
  const destination = /^[a-z][a-z0-9+.-]*:\/\//i.test(src) ? src : src.replace(/#/g, '%23')
  return destination
    .replace(/ /g, '%20')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/[\\&<>]/g, (char) => `\\${char}`)
}

/** Parse one inline image at `start`; returns null for anything else. */
const parseImageAt = (line: string, start: number): ParsedImage | null => {
  if (!line.startsWith('![', start)) return null
  let cursor = start + 2
  let alt = ''
  while (cursor < line.length) {
    if (line[cursor] === '\\' && cursor + 1 < line.length) {
      alt += line[cursor + 1]
      cursor += 2
      continue
    }
    if (line[cursor] === ']') break
    alt += line[cursor]
    cursor += 1
  }
  if (line[cursor] !== ']' || line[cursor + 1] !== '(') return null
  cursor += 2
  while (line[cursor] === ' ' || line[cursor] === '\t') cursor += 1

  let destination = ''
  let destEnd = cursor
  if (line[cursor] === '<') {
    const closeAngle = line.indexOf('>', cursor + 1)
    if (closeAngle < 0) return null
    destination = line.slice(cursor + 1, closeAngle)
    destEnd = closeAngle + 1
  } else {
    let depth = 0
    while (cursor < line.length) {
      const char = line[cursor]
      if (char === '\\' && cursor + 1 < line.length) {
        destination += line[cursor + 1]
        cursor += 2
        continue
      }
      if (char === '(') depth += 1
      if (char === ')') {
        if (depth === 0) break
        depth -= 1
      }
      if ((char === ' ' || char === '\t') && depth === 0) break
      destination += char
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
    destination,
    titleSuffix: line.slice(destEnd, close),
    end: close + 1
  }
}

const escapeMarkdownAlt = (alt: string): string =>
  alt.replace(/([\\[\]])/g, '\\$1').replace(/\r?\n/g, ' ')

/** Replace only the image whose alt is `targetId`, restoring the user's alt. */
const replaceTargetImage = (
  markdown: string,
  targetId: string,
  src: string,
  alt: string
): string => {
  const lines = markdown.split('\n')
  let fence: { char: string; length: number } | null = null
  const withoutBlockquote = (line: string): string =>
    line.replace(/^\s{0,3}(?:>\s?)+/, '')
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex]
    const fenceLine = withoutBlockquote(line)
    if (fence) {
      const close = new RegExp(`^\\s{0,3}${fence.char}{${fence.length},}\\s*$`)
      if (close.test(fenceLine)) fence = null
      continue
    }
    const open = /^\s{0,3}(`{3,}|~{3,})/.exec(fenceLine)
    if (open) {
      fence = { char: open[1][0], length: open[1].length }
      continue
    }

    let cursor = 0
    while (cursor < line.length) {
      if (line[cursor] === '`') {
        let run = 1
        while (line[cursor + run] === '`') run += 1
        const close = line.indexOf('`'.repeat(run), cursor + run)
        if (close >= 0) {
          cursor = close + run
          continue
        }
        cursor += run
        continue
      }
      if (line.startsWith('![', cursor)) {
        const image = parseImageAt(line, cursor)
        if (image) {
          if (image.alt === targetId) {
            const replacement = `![${escapeMarkdownAlt(alt)}](${encodeImageDestination(src)}${image.titleSuffix})`
            lines[lineIndex] = `${line.slice(0, cursor)}${replacement}${line.slice(image.end)}`
            return lines.join('\n')
          }
          cursor = image.end
          continue
        }
      }
      cursor += 1
    }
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
export const materializePendingImageLocals = (tabId: string, markdown: string): string => {
  let result = markdown
  for (const task of imageUploadTasksForTab(tabId)) {
    let src: string | null = null
    if (task.status === 'ready') {
      src = task.finalSrc ?? task.localSrc
    } else if (
      task.status === 'ready-local' ||
      task.status === 'uploading' ||
      task.status === 'retryable'
    ) {
      src = task.localSrc
    }
    if (!src) continue
    if (task.status !== 'ready' && task.localMarkdownSrc) src = task.localMarkdownSrc
    result = replaceTargetImage(result, task.targetId, src, task.alt)
  }
  return result
}

export const clearImageUploadTasks = (): void => {
  tasks.clear()
}
