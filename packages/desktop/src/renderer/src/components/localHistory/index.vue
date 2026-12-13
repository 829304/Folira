<template>
  <el-dialog
    v-model="visible"
    :title="t('localHistory.title') + ' · ' + filename"
    class="local-history"
    width="min(1100px, 94vw)"
    align-center
    append-to-body
    :close-on-click-modal="false"
    :close-on-press-escape="!busy"
    :show-close="!busy"
    @closed="reset"
  >
    <div class="history-layout">
      <nav :aria-label="t('localHistory.title')">
        <template
          v-for="group in groups"
          :key="group.day"
        >
          <h4>{{ group.day }}</h4>
          <button
            v-for="item in group.items"
            :key="item.id"
            :aria-pressed="item.id === selected"
            :disabled="busy"
            @click="readPage(item.id, 0)"
          >
            <time :title="new Date(item.time).toISOString()">#{{ versions.length - versions.indexOf(item) }} · {{ clock.format(item.time) }}</time>
            <small>{{ Math.ceil(item.size / 1024) }} KiB</small>
            <span>{{ t(`localHistory.${item.kind}`) }}</span>
          </button>
        </template>
      </nav>
      <section>
        <header>
          <button
            :aria-pressed="!compare"
            @click="compare = false"
          >
            {{ t('localHistory.preview') }}
          </button>
          <button
            :aria-pressed="compare"
            @click="compare = true"
          >
            {{ t('localHistory.compare') }}
          </button>
          <template v-if="pages > 1">
            <button
              :disabled="busy || loading || page === 0"
              @click="readPage(selected, page - 1)"
            >
              ‹
            </button>
            <span>{{ t('localHistory.page') }} {{ page + 1 }} / {{ pages }}</span>
            <button
              :disabled="busy || loading || page + 1 >= pages"
              @click="readPage(selected, page + 1)"
            >
              ›
            </button>
          </template>
        </header>
        <div
          v-if="stale || error"
          class="status"
        >
          <span
            v-if="stale"
            role="alert"
          >{{ t('localHistory.changed') }}</span>
          <button
            class="button"
            :disabled="busy"
            @click="open"
          >
            {{ t('localHistory.refresh') }}
          </button>
        </div>
        <div
          v-if="error"
          class="hint"
          role="alert"
        >
          {{ error }}
        </div>
        <div
          v-else-if="loading || working || body === null"
          class="hint"
          role="status"
        >
          {{ loading || working ? '…' : t('localHistory.empty') }}
        </div>
        <div
          v-else
          :key="selected"
          class="paper"
          tabindex="0"
        >
          <pre v-if="!compare">{{ body }}</pre>
          <template v-else>
            <pre
              v-for="(part, i) in changes"
              :key="i"
              :class="part.kind"
            >{{ part.text }}</pre>
          </template>
        </div>
      </section>
    </div>
    <footer>
      <span
        v-if="confirming"
        role="alert"
      >
        {{ selectedVersion ? new Date(selectedVersion.time).toLocaleString(locale) : '' }} · {{ t('localHistory.applyAsk') }}
      </span>
      <span v-else>{{ t('localHistory.policy') }}</span>
      <button
        v-if="confirming"
        ref="cancel"
        class="button"
        :disabled="busy"
        @click="cancelRestore"
      >
        {{ t('common.cancel') }}
      </button>
      <button
        v-else
        class="button"
        :disabled="busy || body === null"
        @click="exportVersion"
      >
        {{ t('menu.file.saveAs') }}
      </button>
      <button
        class="button-primary"
        :disabled="busy || stale || working || body === null || (pages === 1 && body === original) || !preferences.localHistory || (confirming && !ready)"
        @click="restore"
      >
        {{ confirming ? t('localHistory.confirm') : t('localHistory.apply') }}
      </button>
    </footer>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { invoke } from '@tauri-apps/api/core'
import type { LocalVersion } from '@shared/types/localHistory'
import { checkpoint, diskStamp, listVersions, readVersion } from '@/tauri-bridge/history'
import { useEditorStore } from '@/store/editor'
import { usePreferencesStore } from '@/store/preferences'
import { materializePendingImageLocals } from '@/services/imageUploadTasks'
import notice from '@/services/notification'
import bus from '@/bus'
import { runDocumentOperation } from '@/tauri-bridge/document-operations'
import { lineDiff, type Change } from './diff'
import { PAGE, pageText, canRestore } from './pages'

const editor = useEditorStore()
const preferences = usePreferencesStore()
const { t, locale } = useI18n()
const visible = ref(false)
const busy = ref(false)
const confirming = ref(false)
const loading = ref(false)
const compare = ref(false)
const selected = ref('')
const filename = ref('')
const original = ref('')
const body = ref<string | null>(null)
const versions = ref<LocalVersion[]>([])
const error = ref('')
const clock = computed(() => new Intl.DateTimeFormat(locale.value, { timeStyle: 'medium' }))
const groups = computed(() => {
  const date = new Intl.DateTimeFormat(locale.value, { dateStyle: 'medium' })
  const days = new Map<string, LocalVersion[]>()
  for (const item of versions.value) {
    const day = date.format(item.time)
    if (!days.has(day)) days.set(day, [])
    days.get(day)?.push(item)
  }
  return Array.from(days, ([day, items]) => ({ day, items }))
})
const page = ref(0)
const total = ref(1)
const pages = computed(() => Math.max(total.value, Math.ceil(original.value.length / PAGE)))
const stale = ref(false)
const cancel = ref<HTMLButtonElement>()
const ready = ref(false)
let confirmedAt = 0
let timer: ReturnType<typeof setTimeout> | undefined
let monitor: ReturnType<typeof setInterval> | undefined
let checking = false
let stamp = ''
let request = 0
let path = ''
let tabId = ''
let revision = 0
let stateRevision = 0
const selectedVersion = computed(() => versions.value.find(item => item.id === selected.value))
const changes = shallowRef<Change[]>([])
const working = ref(false)
watch([compare, body, page, original], (_, __, cleanup) => {
  working.value = false
  changes.value = []
  if (!compare.value || body.value === null) return
  const before = pageText(original.value, page.value)
  const after = body.value
  if (before.length + after.length < 8192) {
    changes.value = lineDiff(before, after)
    return
  }
  working.value = true
  const worker = new Worker(new URL('./compare.worker.ts', import.meta.url), { type: 'module' })
  cleanup(() => worker.terminate())
  worker.onmessage = ({ data }) => {
    changes.value = data
    working.value = false
    worker.terminate()
  }
  worker.onerror = () => {
    working.value = false
    error.value = t('localHistory.failed')
    worker.terminate()
  }
  worker.postMessage({ before, after })
})

const warn = (key: string) => notice.notify({
  type: 'warning',
  title: t('localHistory.title'),
  message: t(`localHistory.${key}`)
})
const failed = () => warn('writeFailed')
const cancelRestore = () => {
  confirming.value = false
  ready.value = false
  clearTimeout(timer)
}
const reset = () => {
  request++
  clearInterval(monitor)
  cancelRestore()
  stale.value = false
  body.value = null
  original.value = ''
  selected.value = ''
  error.value = ''
  versions.value = []
  compare.value = false
  stamp = ''
  total.value = 1
  page.value = 0
}
const readPage = async (id: string, index: number) => {
  cancelRestore()
  const ticket = ++request
  loading.value = true
  selected.value = id
  page.value = index
  error.value = ''
  body.value = null
  try {
    const result = await readVersion(path, id, index)
    if (ticket !== request) return
    total.value = result.pages
    body.value = result.text
  } catch {
    if (ticket === request) error.value = t('localHistory.failed')
  } finally {
    if (ticket === request) loading.value = false
  }
}
const matchesTab = () => {
  const tab = editor.currentFile
  return tab?.id === tabId && tab.pathname === path &&
    (tab.revision ?? 0) === revision && (tab.stateRevision ?? 0) === stateRevision
}
const invalidate = () => {
  stale.value = true
  cancelRestore()
}
watch(() => [editor.currentFile?.id, editor.currentFile?.pathname, editor.currentFile?.revision,
  editor.currentFile?.stateRevision, preferences.localHistory], () => {
  if (visible.value && !busy.value) invalidate()
})
const checkDisk = async () => {
  if (checking || !visible.value || !stamp || busy.value || stale.value) return
  const expected = stamp
  checking = true
  try {
    if (await diskStamp(path) !== expected && stamp === expected) invalidate()
  } catch {
    if (stamp === expected) invalidate()
  } finally {
    checking = false
  }
}
const open = async () => {
  if (busy.value) return
  editor.flushActiveEditor()
  const tab = editor.currentFile
  if (!tab?.pathname) {
    visible.value = false
    return warn('saveFirst')
  }
  reset()
  path = tab.pathname
  tabId = tab.id
  revision = tab.revision ?? 0
  stateRevision = tab.stateRevision ?? 0
  filename.value = tab.filename
  original.value = materializePendingImageLocals(tab.id, tab.markdown)
  visible.value = true
  loading.value = true
  const ticket = ++request
  try {
    const [list, baseline] = await Promise.all([listVersions(path), diskStamp(path)])
    if (ticket !== request) return
    stamp = baseline
    if (!matchesTab() || (tab.diskHash && !stamp.endsWith(':' + tab.diskHash))) invalidate()
    monitor = setInterval(checkDisk, 5000)
    versions.value = list
    if (list[0]) await readPage(list[0].id, 0)
  } catch {
    if (ticket === request) error.value = t('localHistory.failed')
  } finally {
    if (ticket === request) loading.value = false
  }
}
const current = () => {
  editor.flushActiveEditor()
  const tab = editor.currentFile
  return !stale.value && visible.value && preferences.localHistory && matchesTab() && tab &&
    materializePendingImageLocals(tab.id, tab.markdown) === original.value
}
const restore = async (event: MouseEvent) => {
  if (busy.value || stale.value || body.value === null) return
  if (!confirming.value) {
    confirming.value = true
    confirmedAt = performance.now()
    timer = setTimeout(() => { ready.value = true }, 450)
    await nextTick()
    cancel.value?.focus()
    return
  }
  if (!ready.value || !canRestore(confirmedAt, performance.now(), event.detail)) return
  cancelRestore()
  busy.value = true
  try {
    await runDocumentOperation(async () => {
      if (!current()) return invalidate()
      const text = await checkpoint(path, selected.value, original.value, stamp)
      if (!current() || await diskStamp(path) !== stamp || !current()) return invalidate()
      editor.RESTORE_LOCAL_VERSION(text)
      visible.value = false
    })
  } catch (err) {
    if (String(err).includes('history-conflict')) invalidate()
    else warn('failed')
  } finally {
    busy.value = false
  }
}
const exportVersion = async () => {
  if (busy.value || body.value === null) return
  busy.value = true
  try {
    await invoke('history_export', { path, id: selected.value })
  } catch {
    warn('exportFailed')
  } finally {
    busy.value = false
  }
}
onMounted(() => {
  window.addEventListener('focus', checkDisk)
  bus.on('open-local-history', open)
  bus.on('history-write-failed', failed)
})
onUnmounted(() => {
  reset()
  window.removeEventListener('focus', checkDisk)
  bus.off('open-local-history', open)
  bus.off('history-write-failed', failed)
})
</script>

<style scoped>
.history-layout, footer, header, nav button { display: flex; align-items: center; gap: 8px; }
.history-layout, footer { color: var(--editorColor); font-size: 13px; }
.history-layout {
  height: min(62vh, 690px);
  border: 1px solid var(--floatBorderColor);
  border-radius: 9px;
  overflow: hidden;
  align-items: stretch;
  gap: 0;
}
nav { width: clamp(155px, 23%, 230px); overflow: auto; padding: 8px; background: var(--sideBarBgColor); }
h4 { margin: 12px 8px 6px; font-size: 12px; opacity: .75; }
nav button, header button {
  background: transparent;
  border: none;
  color: inherit;
  padding: 8px;
  border-radius: 6px;
  font: inherit;
  cursor: pointer;
}
nav button { width: 100%; justify-content: space-between; flex-wrap: wrap; text-align: start; }
time { font-variant-numeric: tabular-nums; font-weight: 600; }
nav span { font-size: 12px; }
button:hover { background-color: var(--floatHoverColor); }
button[aria-pressed="true"] { background: var(--themeColor10); box-shadow: inset 3px 0 var(--themeColor); }
button:focus-visible { outline: 2px solid var(--themeColor); }
button:disabled { cursor: not-allowed; opacity: .45; }
section { min-width: 0; display: flex; flex: 1; flex-direction: column; background: var(--editorBgColor); }
header { padding: 8px 12px; border-bottom: 1px solid var(--floatBorderColor); flex-wrap: wrap; }
.paper { overflow: auto; user-select: text; padding: 14px 0; }
pre {
  position: relative;
  font: 14px/1.7 ui-monospace, Consolas, monospace;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  min-height: 1.7em;
  padding: 0 18px 0 32px;
  margin: 0;
}
.removed { background: rgba(217, 70, 70, .15); }
.added { background: rgba(43, 169, 98, .17); }
.removed::before, .added::before { position: absolute; left: 12px; font-weight: bold; }
.removed::before { content: '−'; }
.added::before { content: '+'; }
.status { display: flex; align-items: center; padding: 8px; gap: 8px; background: var(--themeColor10); }
.hint { margin: auto; padding: 16px; text-align: center; }
footer { margin-top: 16px; justify-content: flex-end; flex-wrap: wrap; }
footer span { margin-right: auto; opacity: .8; }
</style>
