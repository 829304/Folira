import { invoke } from '@tauri-apps/api/core'
import { shallowRef, watch } from 'vue'
import type { Draft, DraftList } from '@shared/types/drafts'
import type { IFileState } from '@shared/types/files'
import type { useEditorStore } from '@/store/editor'
import { t } from '@/i18n'
import notice from '@/services/notification'
import { materializePendingImageLocals } from './imageUploadTasks'

const IDLE_MS = 800
const MAX_WAIT_MS = 5000

interface Entry {
  id: string
  filename: string
  pathname: string | null
  sourceVersion: Draft['sourceVersion']
  revision?: number
  stateRevision?: number
  markdown: string
  recovered: boolean
  persisted: boolean
  timer?: ReturnType<typeof setTimeout>
  since?: number
  generation: number
  tail: Promise<void>
}

const warn = (message: string) => {
  notice.notify({ type: 'warning', title: t('draftRecovery.open'), message })
}

// Random ids are unrelated to paths and to tab ids, which restart each process.
const draftId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)),
  byte => byte.toString(16).padStart(2, '0')).join('')

const sourceVersion = (entry: Entry) => {
  const path = entry.pathname
  entry.sourceVersion = null
  if (!path) return
  // Metadata is best effort. A missing or slow original must never hold up a
  // local recovery write. A restored pathname is display-only and never stat'ed.
  invoke<{ mtimeMs: number; size: number }>('stat', { path }).then(stat => {
    if (entry.pathname === path && Number.isFinite(stat.mtimeMs) && Number.isFinite(stat.size)) {
      entry.sourceVersion = { mtimeMs: stat.mtimeMs, size: stat.size }
    }
  }).catch(() => undefined)
}

export const createDraftController = (editor: ReturnType<typeof useEditorStore>) => {
  const pending = shallowRef<Draft[]>([])
  const entries = new Map<string, Entry>()
  const removing = new Map<string, Promise<void>>()
  const failedRemovals = new Set<string>()
  const closingEntries = new Map<string, Entry>()
  const localIds = new Set<string>()
  let paused = false
  let stopped = false
  let reported = false
  let loaded = false
  let loading: Promise<boolean> | undefined

  const readList = async() => {
    try {
      const list = await invoke<DraftList>('draft_list')
      if (stopped) return false
      pending.value = list.drafts.filter(draft => !localIds.has(draft.id))
      localIds.clear()
      loaded = true
      if (list.unreadable) warn(t('draftRecovery.unreadable', { count: list.unreadable }))
      return true
    } catch {
      warn(t('draftRecovery.readFailed'))
      return false
    }
  }

  const load = (): Promise<boolean> => {
    if (loaded || stopped) return Promise.resolve(loaded && !stopped)
    loading ??= readList().finally(() => { loading = undefined })
    return loading
  }

  const forget = (id: string) => {
    pending.value = pending.value.filter(draft => draft.id !== id)
  }

  const discard = async(ids: string[]) => {
    for (const { id } of pending.value) {
      if (!ids.includes(id)) continue
      try {
        await invoke('draft_remove', { id })
        forget(id)
      } catch {
        warn(t('draftRecovery.discardFailed'))
      }
    }
  }

  const recover = async(ids: string[]) => {
    if (paused || stopped) return
    let first: IFileState | undefined
    for (const draft of pending.value) {
      if (!ids.includes(draft.id)) continue
      // Never associate recovery JSON with a writable file or an image grant.
      editor.NEW_UNTITLED_TAB({ markdown: draft.markdown, selected: false })
      const tab = editor.tabs[editor.tabs.length - 1]
      if (!tab) continue
      tab.filename = t('draftRecovery.recoveredName', { name: draft.filename })
      tab.isSaved = false
      tab.lastSavedHistoryId = -1
      tab.lineEnding = draft.lineEnding
      tab.adjustLineEndingOnSave = draft.lineEnding === 'crlf'
      tab.trimTrailingNewline = draft.trimTrailingNewline
      entries.set(tab.id, {
        id: draft.id,
        filename: draft.filename,
        pathname: draft.pathname,
        sourceVersion: draft.sourceVersion,
        recovered: true,
        persisted: true,
        markdown: tab.markdown,
        revision: tab.revision,
        stateRevision: tab.stateRevision,
        generation: 0,
        tail: Promise.resolve()
      })
      first ??= tab
      forget(draft.id)
    }
    if (first) editor.UPDATE_CURRENT_FILE(first)
  }

  const queueRemoval = (id: string, entry?: Entry) => {
    failedRemovals.delete(id)
    // A quick undo or a failed first write may never have produced a file.
    // Check only after the last in-flight write has settled.
    const cleanup = (entry?.tail ?? Promise.resolve()).then(async() => {
      if (!entry || entry.persisted) await invoke<void>('draft_remove', { id })
    })
      .catch(() => {
        failedRemovals.add(id)
        warn(t('draftRecovery.discardFailed'))
      })
      .finally(() => removing.delete(id))
    removing.set(id, cleanup)
  }

  const retryRemovals = () => {
    for (const id of failedRemovals) queueRemoval(id)
  }

  // The removal is ordered after the native write even when that write was
  // already executing when the user saved, discarded, or undid the last edit.
  const remove = (tabId: string, entry: Entry) => {
    clearTimeout(entry.timer)
    entry.generation++
    entries.delete(tabId)
    queueRemoval(entry.id, entry)
  }

  const write = (tabId: string, entry: Entry) => {
    clearTimeout(entry.timer)
    entry.timer = undefined
    entry.since = undefined
    const generation = ++entry.generation
    entry.tail = entry.tail.then(async() => {
      if (stopped || entry.generation !== generation) return
      const tab = editor.tabs.find(candidate => candidate.id === tabId)
      if (!tab || tab.isSaved) return
      const draft: Draft = {
        version: 1,
        id: entry.id,
        filename: entry.filename,
        pathname: entry.pathname,
        sourceVersion: entry.sourceVersion,
        updatedAt: Date.now(),
        lineEnding: tab.lineEnding === 'crlf' ? 'crlf' : 'lf',
        trimTrailingNewline: tab.trimTrailingNewline,
        markdown: materializePendingImageLocals(tabId, tab.markdown)
      }
      await invoke('draft_write', { draft })
      entry.persisted = true
      reported = false
    }).catch(() => {
      if (stopped || entry.generation !== generation) return
      if (!reported) warn(t('draftRecovery.writeFailed'))
      reported = true
      if (!entry.timer) entry.timer = setTimeout(() => write(tabId, entry), MAX_WAIT_MS)
    })
  }

  const sync = () => {
    if (stopped || paused) return
    const dirty = new Set<string>()
    for (const tab of editor.tabs) {
      if (tab.isSaved) continue
      dirty.add(tab.id)
      let entry = entries.get(tab.id)
      if (!entry) {
        entry = {
          id: draftId(),
          filename: tab.filename,
          pathname: tab.pathname || null,
          sourceVersion: null,
          recovered: false,
          persisted: false,
          markdown: tab.markdown,
          generation: 0,
          tail: Promise.resolve()
        }
        entries.set(tab.id, entry)
        if (!loaded) localIds.add(entry.id)
        sourceVersion(entry)
      } else {
        if (entry.revision === tab.revision && entry.stateRevision === tab.stateRevision &&
            entry.markdown === tab.markdown && (entry.recovered && !tab.pathname ||
              (entry.pathname === (tab.pathname || null) && entry.filename === tab.filename))) continue
        if (!entry.recovered || tab.pathname) {
          entry.recovered = false
          entry.filename = tab.filename
          if (entry.pathname !== (tab.pathname || null)) {
            entry.pathname = tab.pathname || null
            sourceVersion(entry)
          }
        }
      }
      entry.revision = tab.revision
      entry.stateRevision = tab.stateRevision
      entry.markdown = tab.markdown
      entry.since ??= Date.now()
      clearTimeout(entry.timer)
      const delay = Math.max(0, Math.min(IDLE_MS, entry.since + MAX_WAIT_MS - Date.now()))
      entry.timer = setTimeout(() => write(tab.id, entry), delay)
    }
    for (const [id, entry] of entries) {
      if (!dirty.has(id)) remove(id, entry)
    }
  }

  // Watch applied editor state only. Cursor motion and the undo stack are not
  // serialized, and a tab reorder must not discard/re-create a draft.
  const unwatch = watch(() => editor.tabs.map(tab => [
    tab.id, tab.isSaved, tab.revision, tab.stateRevision, tab.markdown, tab.pathname, tab.filename
  ]), sync, { immediate: true })

  const flush = async() => {
    if (paused || stopped) return
    retryRemovals()
    editor.flushActiveEditor()
    sync()
    for (const [id, entry] of entries) {
      if (entry.timer) write(id, entry)
    }
    await Promise.all([...removing.values(), ...[...entries.values()].map(entry => entry.tail)])
  }

  const prepareClose = async(discardIds: string[] = [], confirmKeep?: () => Promise<boolean>) => {
    editor.flushActiveEditor()
    sync()
    if ([...entries.keys()].some(id => !discardIds.includes(id))) {
      await flush()
      throw new Error('Unconfirmed edits while closing')
    }
    paused = true
    retryRemovals()
    for (const [id, entry] of entries) {
      closingEntries.set(id, entry)
      remove(id, entry)
    }
    await Promise.all(removing.values())
    if (failedRemovals.size && !(await confirmKeep?.())) throw new Error('Draft cleanup failed')
  }

  const resume = () => {
    paused = false
    for (const [id, entry] of closingEntries) {
      failedRemovals.delete(entry.id)
      entry.timer = undefined
      entries.set(id, entry)
    }
    closingEntries.clear()
    sync()
    for (const [id, entry] of entries) write(id, entry)
  }

  const stop = () => {
    stopped = true
    unwatch()
    for (const entry of entries.values()) clearTimeout(entry.timer)
  }

  return { pending, load, recover, discard, flush, prepareClose, resume, stop }
}
