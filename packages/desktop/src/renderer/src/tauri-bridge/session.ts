// The session snapshot file, and the serial queue that writes it.
//
// The snapshot lives beside preferences/dataCenter.json under the user-data
// directory boot_info resolved, so portable installs keep it beside the
// executable too. Writes go through the existing `write_file` command, whose
// atomic_replace implementation leaves the previous file intact when a write
// fails. The queue is serial on purpose: a delayed debounce write must never
// land after the final close snapshot.

import { invoke } from '@tauri-apps/api/core'
import pathe from 'pathe'

import {
  SESSION_SNAPSHOT_VERSION,
  type SessionSnapshot
} from '@shared/types/session'

let sessionPath = ''

/** A write failure has to be visible to the close path, not swallowed here. */
let lastWriteFailed = false

// Each link catches so one rejected write does not poison every later write.
let writeQueue: Promise<void> = Promise.resolve()

export const initSessionStore = (userDataDir: string): void => {
  sessionPath = userDataDir ? pathe.join(userDataDir, 'session.json') : ''
}

export const getSessionPath = (): string => sessionPath

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Accept only the fields this version owns. Extra fields from an older or a
 * hand-edited file are ignored rather than written back.
 */
export const normalizeSessionSnapshot = (value: unknown): SessionSnapshot | null => {
  if (!isRecord(value) || value.version !== SESSION_SNAPSHOT_VERSION) return null

  const project =
    typeof value.project === 'string' && value.project.trim() ? value.project : null
  if (!Array.isArray(value.tabs)) return null

  const tabs: string[] = []
  for (const entry of value.tabs) {
    if (typeof entry !== 'string' || !entry.trim()) continue
    if (!tabs.includes(entry)) tabs.push(entry)
  }

  const active =
    typeof value.active === 'string' && tabs.includes(value.active) ? value.active : null

  return {
    version: SESSION_SNAPSHOT_VERSION,
    project,
    tabs,
    active
  }
}

export const readSessionSnapshot = async(): Promise<SessionSnapshot | null> => {
  if (!sessionPath) return null
  try {
    const text = await invoke<string>('read_file', {
      path: sessionPath,
      encoding: 'utf8'
    })
    if (typeof text !== 'string' || !text.trim()) return null
    return normalizeSessionSnapshot(JSON.parse(text))
  } catch (err) {
    // Missing, unreadable, or corrupt all mean the same thing to startup:
    // there is no usable snapshot, so the normal startup path runs. A parse
    // failure is worth a line in the log, but not a dialog on every launch.
    console.warn('[tauri-bridge] cannot read the session snapshot:', err)
    return null
  }
}

/**
 * Queue one snapshot write.
 *
 * Returns false for an unusable snapshot or a failed disk write; callers that
 * need to tell the user (the close path) use that result. The queue itself
 * stays usable after a failure.
 */
export const writeSessionSnapshot = async(value: unknown): Promise<boolean> => {
  const snapshot = normalizeSessionSnapshot(value)
  if (!sessionPath || !snapshot) {
    lastWriteFailed = true
    return false
  }

  let succeeded = true
  const task = writeQueue
    .catch(() => {})
    .then(async() => {
      try {
        await invoke('write_file', {
          path: sessionPath,
          data: JSON.stringify(snapshot)
        })
        lastWriteFailed = false
      } catch (err) {
        succeeded = false
        lastWriteFailed = true
        console.warn('[tauri-bridge] cannot write the session snapshot:', err)
      }
    })

  writeQueue = task
  await task
  return succeeded
}

/** Wait for every snapshot write already queued before a final close write. */
export const drainSessionWrites = async(): Promise<void> => {
  await writeQueue.catch(() => {})
}

export const sessionWriteFailed = (): boolean => lastWriteFailed
