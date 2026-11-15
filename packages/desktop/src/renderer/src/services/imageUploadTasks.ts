import { lexer } from 'marked'

import { allowLocalImageCopy } from '@/tauri-bridge/image-access'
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

interface LexedToken {
  type?: string
  raw?: string
  text?: string
  title?: string | null
  tokens?: LexedToken[]
  items?: LexedToken[]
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

const escapeMarkdownTitle = (title: string): string =>
  title.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' ')

/**
 * Find the real inline image carrying `targetId` using marked's token tree.
 *
 * A token walk is what distinguishes an image from the same text inside a
 * fenced block, a list-contained fence, an inline code span, or a backslash
 * escaped `\![...]`. The token raw is then located outside those protected
 * ranges so the replacement changes the source and nothing else.
 */
const replaceTargetImage = (
  markdown: string,
  targetId: string,
  src: string,
  alt: string
): string => {
  let tokens: LexedToken[]
  try {
    tokens = lexer(markdown, { gfm: true }) as unknown as LexedToken[]
  } catch {
    return markdown
  }

  const protectedRanges: Array<[number, number]> = []
  const images: Array<{ raw: string; alt: string; title: string | null }> = []
  const protect = (raw: string): void => {
    if (!raw) return
    let from = 0
    while (from <= markdown.length) {
      const start = markdown.indexOf(raw, from)
      if (start < 0) break
      protectedRanges.push([start, start + raw.length])
      from = start + 1
    }
  }
  const walk = (nodes: LexedToken[]): void => {
    for (const token of nodes) {
      if (token.type === 'code' || token.type === 'codespan') protect(token.raw ?? '')
      if (token.type === 'image') {
        images.push({
          raw: token.raw ?? '',
          alt: token.text ?? '',
          title: typeof token.title === 'string' ? token.title : null
        })
      }
      if (token.tokens) walk(token.tokens)
      if (token.items) walk(token.items)
    }
  }
  walk(tokens)

  for (const image of images) {
    if (image.alt !== targetId || !image.raw) continue
    let from = 0
    while (from <= markdown.length) {
      const start = markdown.indexOf(image.raw, from)
      if (start < 0) break
      const end = start + image.raw.length
      const insideCode = protectedRanges.some(
        ([protectedStart, protectedEnd]) => start < protectedEnd && end > protectedStart
      )
      let backslashes = 0
      for (let index = start - 1; index >= 0 && markdown[index] === '\\'; index -= 1) {
        backslashes += 1
      }
      const escaped = backslashes % 2 === 1
      if (!insideCode && !escaped) {
        const title = image.title ? ` "${escapeMarkdownTitle(image.title)}"` : ''
        const replacement = `![${escapeMarkdownAlt(alt)}](${encodeImageDestination(src)}${title})`
        return `${markdown.slice(0, start)}${replacement}${markdown.slice(end)}`
      }
      from = start + 1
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
        const relativeCandidate = task.localMarkdownSrc &&
          !window.path.isAbsolute(task.localMarkdownSrc) &&
          !task.localMarkdownSrc.startsWith('..')
          ? task.localMarkdownSrc
          : window.path.join('assets', window.path.basename(task.localSrc))
        const targetFile = window.path.join(targetDir, relativeCandidate)
        try {
          await window.fileUtils.ensureDir(window.path.dirname(targetFile))
          if (!(await window.fileUtils.pathExists(targetFile))) {
            await window.fileUtils.copy(task.localSrc, targetFile)
          }
          await allowLocalImageCopy(targetFile, targetPathname)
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
