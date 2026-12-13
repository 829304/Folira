import { unified } from 'unified'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'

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
  /** Original paste/drop source, kept for recovery when the local copy vanishes. */
  fallbackImage?: ImageUploadSource
  /** Absolute path when the local copy succeeded. */
  localSrc: string
  /** Relative path written into Markdown for project-internal attachments. */
  localMarkdownSrc?: string
  /** Source still in a background/source-mode tab after Save As copied its attachment. */
  previousMarkdownSrc?: string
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
// Undo can bring back an internal alt after its task has completed. Keep only
// the original label for this tab's lifetime, never image bytes or upload URLs.
const retiredAlts = new Map<string, Map<string, string>>()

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

export const imageUploadTabIds = (): string[] =>
  [...new Set([...retiredAlts.keys(), ...[...tasks.values()].map((task) => task.tabId)])]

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
  if ((task.status === 'done' || task.status === 'discarded') && tasks.get(task.taskId) === task) {
    const labels = retiredAlts.get(task.tabId) ?? new Map<string, string>()
    labels.set(task.targetId, task.alt)
    retiredAlts.set(task.tabId, labels)
    tasks.delete(task.taskId)
  }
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
  retiredAlts.delete(tabId)
}

const encodedSource = (src: string): string => {
  const destination = /^[a-z][a-z0-9+.-]*:\/\//i.test(src) ? src : src.replace(/#/g, '%23')
  return destination
    .replace(/ /g, '%20')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
}

const encodeImageDestination = (src: string): string =>
  encodedSource(src).replace(/[\\&<>]/g, (char) => `\\${char}`)

/** Both the pre-copy placeholder and the local preview belong to this upload. */
export const matchesImageUploadSource = (task: ImageUploadTask, current: string): boolean =>
  [task.localMarkdownSrc, task.localSrc, task.previousMarkdownSrc, task.fallbackImage].some((src) => {
    if (typeof src !== 'string' || !src) return false
    if (current === src || current === encodedSource(src)) return true
    // Muya converts Windows drive paths to file URLs on resize/alignment.
    if (!/^[a-z]:[\\/]/i.test(src)) return false
    const fileUrl = 'file:///' + src.replace(/\\/g, '/')
    return current === fileUrl || current === encodedSource(fileUrl)
  })

export const localImageMarkdownSource = (task: ImageUploadTask): string =>
  task.localMarkdownSrc || task.localSrc

const escapeMarkdownAlt = (alt: string): string =>
  alt.replace(/([\\[\]])/g, '\\$1').replace(/\r?\n/g, ' ')

const escapeMarkdownTitle = (title: string): string =>
  title.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' ')

interface MdNode {
  type?: string
  url?: string
  alt?: string | null
  title?: string | null
  children?: MdNode[]
  position?: {
    start?: { offset?: number }
    end?: { offset?: number }
  }
}

const markdownParser = unified().use(remarkParse).use(remarkGfm)

interface ImageTarget {
  source: string
  render: (src: string | null, alt: string) => string
}

const escapeAttribute = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

// Muya emits a self-closing img with quoted attributes when an image is
// resized/aligned. Match only actual HTML nodes, never code or comments.
const htmlImageTarget = (raw: string, targetId: string): ImageTarget | null => {
  if (!/^<img\s/i.test(raw) || !raw.includes(targetId)) return null
  const template = document.createElement('template')
  template.innerHTML = raw
  const image = template.content.firstElementChild
  if (image?.tagName !== 'IMG' || image.getAttribute('alt') !== targetId) return null
  const source = image.getAttribute('src')
  if (source === null) return null
  return {
    source,
    render: (src, alt) => {
      // Consume whole quoted values, including any attribute-like title text.
      const tag = /^<img(?:[^"'>]|"[^"]*"|'[^']*')*>/i.exec(raw)?.[0]
      if (!tag) return raw
      const updated = tag.replace(/(\s+)([^\s"'<>/=]+)\s*=\s*("[^"]*"|'[^']*')/g,
        (match, space: string, key: string) => {
          const name = key.toLowerCase()
          const value = name === 'alt' ? alt : name === 'src' ? src : null
          return value === null ? match : space + key + '="' + escapeAttribute(value) + '"'
        })
      return updated + raw.slice(tag.length)
    }
  }
}

const findTargetImage = (node: MdNode, markdown: string, targetId: string): ImageTarget | null => {
  const start = node.position?.start?.offset
  const end = node.position?.end?.offset
  if (typeof start === 'number' && typeof end === 'number' && end > start &&
    ((node.type === 'image' && node.alt === targetId) || node.type === 'html')) {
    const raw = markdown.slice(start, end)
    const target: ImageTarget | null = node.type === 'html'
      ? htmlImageTarget(raw, targetId)
      : {
        source: node.url ?? '',
        render: (src, alt) => {
          if (src === null) return raw.replace(targetId, () => escapeMarkdownAlt(alt))
          const title = node.title ? ' "' + escapeMarkdownTitle(node.title) + '"' : ''
          return '![' + escapeMarkdownAlt(alt) + '](' + encodeImageDestination(src) + title + ')'
        }
      }
    if (target) {
      return {
        source: target.source,
        render: (src, alt) => markdown.slice(0, start) + target.render(src, alt) + markdown.slice(end)
      }
    }
  }
  if (!node.children) return null
  for (const child of node.children) {
    const found = findTargetImage(child, markdown, targetId)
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
const readTarget = (markdown: string, targetId: string): ImageTarget | null => {
  if (!markdown.includes(targetId)) return null
  try {
    return findTargetImage(markdownParser.parse(markdown) as unknown as MdNode, markdown, targetId)
  } catch {
    return null
  }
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
    return localImageMarkdownSource(task)
  }
  return null
}

const restoreRetiredAlts = (tabId: string, markdown: string): string => {
  const labels = retiredAlts.get(tabId)
  if (!labels || !markdown.includes('loading-')) return markdown
  for (const [id, alt] of labels) {
    const target = readTarget(markdown, id)
    if (target) markdown = target.render(null, alt)
  }
  return markdown
}

export const materializePendingImageLocals = (tabId: string, markdown: string): string => {
  let result = restoreRetiredAlts(tabId, markdown)
  for (const task of imageUploadTasksForTab(tabId)) {
    const src = taskSource(task)
    const target = readTarget(result, task.targetId)
    if (src && target) result = target.render(matchesImageUploadSource(task, target.source) ? src : null, task.alt)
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
  targetPathname: string | null,
  afterWrite: Array<() => void> = []
): Promise<string> => {
  if (!targetPathname) return materializePendingImageLocals(tabId, markdown)
  markdown = restoreRetiredAlts(tabId, markdown)
  const pending = imageUploadTasksForTab(tabId)
  if (!pending.length) return markdown
  const targetDir = window.path.dirname(targetPathname)
  let result = markdown
  for (const task of pending) {
    // The upload may have finished and the image been deleted from the live
    // document while the Save As dialog was open. Do not touch or read an
    // attachment that the body no longer references.
    const target = readTarget(result, task.targetId)
    if (!target) continue
    if (!matchesImageUploadSource(task, target.source)) {
      result = target.render(null, task.alt)
      continue
    }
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
          const baseDir = task.localMarkdownSrc &&
            !window.path.isAbsolute(task.localMarkdownSrc) &&
            !task.localMarkdownSrc.startsWith('..')
            ? window.path.dirname(task.localMarkdownSrc)
            : 'assets'
          const directory = window.path.join(targetDir, baseDir)
          await window.fileUtils.ensureDir(directory)
          const targetFile = window.path.resolve(window.path.dirname(copySource)) === window.path.resolve(directory)
            ? copySource
            : await window.fileUtils.copyImageAttachment(copySource, directory)
          const relativeCandidate = window.path.relative(targetDir, targetFile)
          await allowLocalImageCopy(targetFile)
          src = relativeCandidate
          // The document can fail to save after its attachment was copied.
          // Only adopt the new paths once its write and state checks succeed.
          afterWrite.push(() => {
            if (tasks.get(task.taskId) !== task) return
            task.previousMarkdownSrc = target.source
            task.localSrc = targetFile
            task.localImage = targetFile
            task.localMarkdownSrc = relativeCandidate
            task.docPathname = targetPathname
          })
        } catch {
          // Prefer the original embedded image so a deleted temp attachment
          // does not turn a still-usable picture into a dead link.
          src = (await embeddedImageFallback(task)) ?? task.localSrc
        }
      }
    }
    result = target.render(src, task.alt)
  }
  return result
}

export const clearImageUploadTasks = (): void => {
  tasks.clear()
  retiredAlts.clear()
}
