import { invoke } from '@tauri-apps/api/core'
import type { LocalVersion } from '@shared/types/localHistory'

export const listVersions = (path: string) => invoke<LocalVersion[]>('history_list', { path })
export const readVersion = (path: string, id: string, page: number) =>
  invoke<{ text: string; pages: number }>('history_read', { path, id, page })
export const diskStamp = (path: string) => invoke<string>('history_stamp', { path })
export const checkpoint = (path: string, id: string, markdown: string, expectedStamp: string) =>
  invoke<string>('history_checkpoint', { path, id, markdown, expectedStamp })
