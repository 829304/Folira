// One serial queue for every explicit open request: this launch's argv, the
// files another launch queued, and requests that arrive while the session is
// still restoring.
//
// Order is the contract. A request sequence A, B, A must open two tabs and
// leave A selected, which means the queue must keep duplicate entries rather
// than de-duplicating paths. The handler selects an already-open tab when it
// sees one.

import { takePendingOpenFiles } from '@/tauri-bridge/open-files'

type OpenPathHandler = (pathname: string) => Promise<boolean>

let handler: OpenPathHandler | null = null
let enabled = false
let queue: string[] = []
let draining: Promise<void> | null = null

export const setOpenPathHandler = (next: OpenPathHandler | null): void => {
  handler = next
}

/** Called at the start of startup: explicit requests wait for restore. */
export const holdOpenRequests = (): void => {
  enabled = false
}

/** After restore commits, process everything in arrival order. */
export const releaseOpenRequests = (): void => {
  enabled = true
  drainOpenRequests().catch(() => {})
}

export const enqueueOpenPaths = (paths: readonly string[]): void => {
  let added = false
  for (const path of paths) {
    if (typeof path !== 'string' || !path) continue
    queue.push(path)
    added = true
  }
  if (added && enabled) drainOpenRequests().catch(() => {})
}

/** Pull the second-instance queue into the same serial entry. */
export const enqueuePendingOpenFiles = async(): Promise<void> => {
  enqueueOpenPaths(await takePendingOpenFiles())
}

export const drainOpenRequests = async(): Promise<void> => {
  if (draining) return draining
  if (!enabled || !handler) return
  const activeHandler = handler

  draining = (async() => {
    while (queue.length) {
      if (!enabled) break
      const pathname = queue.shift()
      if (!pathname) break
      try {
        await activeHandler(pathname)
      } catch (err) {
        // The handler is expected to absorb per-file failures and report them
        // in a batch. Reaching here means a bug in that path, not a reason to
        // strand every later request.
        console.error('[session] open request failed:', pathname, err)
      }
    }
  })().finally(() => {
    draining = null
    // A request that arrived after the loop's last check must not wait for an
    // unrelated future event.
    if (enabled && handler && queue.length) drainOpenRequests().catch(() => {})
  })

  return draining
}

export const openRequestQueueLength = (): number => queue.length

/** Test hook. */
export const resetOpenRequestsForTests = (): void => {
  handler = null
  enabled = false
  queue = []
  draining = null
}
