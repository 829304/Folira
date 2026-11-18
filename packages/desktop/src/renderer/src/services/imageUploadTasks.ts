import { unified } from 'unified'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'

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
  /** Original paste/drop source, kept for recovery when the local copy vanishes. */
  fallbackImage?: ImageUploadSource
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

const escapeMarkdownTitle = (title: string): string =>
  title.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' ')

interface MdNode {
  type?: string
  alt?: string | null
  title?: string | null
  children?: MdNode[]
  position?: {
    start?: { offset?: number }
    end?: { offset?: number }
  }
}

const markdownParser = unified().use(remarkParse).use(remarkGfm)

const findTargetImage = (node: MdNode, targetId: string): MdNode | null => {
  if (node.type === 'image' && node.alt === targetId) return node
  if (!node.children) return null
  for (const child of node.children) {
    const found = findTargetImage(child, targetId)
    if (found) return found
  }
  return null
}

/**
 * Replace the real inline image whose alt is `targetId`.
 *
 * The AST carries absolute source offsets, so fenced/indented code, inline
 * code (including backtick spans that cross lines), HTML comments, list
 * indentation and escaped syntax cannot be mistaken for an image. We replace
 * only that node's source range and leave every other byte alone.
 */
const replaceTargetImage = (
  markdown: string,
  targetId: string,
  src: string,
  alt: string
): string => {
  let tree: MdNode
  try {
    tree = markdownParser.parse(markdown) as unknown as MdNode
  } catch {
    return markdown
  }
  const image = findTargetImage(tree, targetId)
  const start = image?.position?.start?.offset
  const end = image?.position?.end?.offset
  if (typeof start !== 'number' || typeof end !== 'number' || end <= start) return markdown
  const title = image?.title ? ` "${escapeMarkdownTitle(image.title)}"` : ''
  const replacement = `![${escapeMarkdownAlt(alt)}](${encodeImageDestination(src)}${title})`
  return `${markdown.slice(0, start)}${replacement}${markdown.slice(end)}`
}

const readAsDataUrl = (file: File): Promise<string | null> =>
  new Promise((resolve) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null)
    reader.onerror = () => resolve(null)
    reader.readAsDataURL(file)
  })

/** Preserve an embedded copy when the temp attachment disappeared. */
const embeddedImageFallback = async(task: ImageUploadTask): Promise<string | null> => {
  const source = task.fallbackImage
  if (typeof source === 'string') {
    if (source.startsWith('data:')) return source
    const candidate = window.path.isAbsolute(source)
      ? source
      : window.path.join(window.path.dirname(task.docPathname), source)
    if (await window.fileUtils.pathExists(candidate)) return candidate
    return null
  }
  if (typeof File !== 'undefined' && source instanceof File) return readAsDataUrl(source)
  return null
}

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
    // The upload may have finished and the image been deleted from the live
    // document while the Save As dialog was open. Do not touch or read an
    // attachment that the body no longer references.
    if (!markdown.includes(`![${task.targetId}]`)) continue
    let src = taskSource(task)
    if (!src) continue
    let attachmentMissing = false
    let copySource = task.localSrc
    if (task.status !== 'ready' && task.localSrc && !(await window.fileUtils.pathExists(task.localSrc))) {
      const fallback = await embeddedImageFallback(task)
      if (fallback) {
        src = fallback
        if (fallback.startsWith('data:')) attachmentMissing = true
        else copySource = fallback
      }
    }
    if (!attachmentMissing && task.status !== 'ready' && copySource) {
      const oldDir = task.docPathname ? window.path.dirname(task.docPathname) : null
      if (!oldDir || window.path.resolve(oldDir) !== window.path.resolve(targetDir)) {
        try {
          // Content-addressed name: an existing same-named file with different
          // bytes is never silently reused, and identical bytes deduplicate.
          const rawBytes = await window.fileUtils.readFile(copySource) as unknown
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
          const fileName = `${hash}-${window.path.basename(copySource)}`
          const relativeCandidate = baseDir && baseDir !== '.' ? window.path.join(baseDir, fileName) : fileName
          const targetFile = window.path.join(targetDir, relativeCandidate)
          await window.fileUtils.ensureDir(window.path.dirname(targetFile))
          if (!(await window.fileUtils.pathExists(targetFile))) {
            await window.fileUtils.copy(copySource, targetFile)
          }
          await allowLocalImageCopy(targetFile)
          src = relativeCandidate
        } catch {
          // Prefer the original embedded image so a deleted temp attachment
          // does not turn a still-usable picture into a dead link.
          src = (await embeddedImageFallback(task)) ?? task.localSrc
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
