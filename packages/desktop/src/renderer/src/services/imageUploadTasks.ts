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

export const clearImageUploadTasks = (): void => {
  tasks.clear()
}
