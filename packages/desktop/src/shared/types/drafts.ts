/** A recovery snapshot, separate from session paths and ordinary document saves. */
export interface Draft {
  version: 1
  id: string
  filename: string
  pathname: string | null
  markdown: string
  updatedAt: number
  lineEnding: 'lf' | 'crlf'
  trimTrailingNewline: number
  sourceVersion: { mtimeMs: number; size: number } | null
}

export interface DraftList {
  drafts: Draft[]
  unreadable: number
}
