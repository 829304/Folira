// The session snapshot restored at the next cold start.
//
// Only structure is persisted. A tab whose document has no path on disk
// (an untitled draft) is deliberately absent: restoring its body would mean
// persisting editor content, which the first version of session restore does
// not do.

export const SESSION_SNAPSHOT_VERSION = 1 as const

export interface SessionSnapshot {
  version: typeof SESSION_SNAPSHOT_VERSION
  /** Opened project folder, or null when no folder was open. */
  project: string | null
  /** Disk-backed tab paths, in tab order. */
  tabs: string[]
  /** Current tab path when it is present in `tabs`; otherwise null. */
  active: string | null
}
