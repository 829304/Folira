<template>
  <el-dialog
    :model-value="!!drafts.length"
    :title="t('draftRecovery.open')"
    :show-close="false"
    :close-on-click-modal="false"
    :before-close="leave"
    width="min(560px, calc(100vw - 24px))"
    align-center
    append-to-body
    class="draft-recovery"
  >
    <section :aria-busy="busy">
      <p
        v-if="confirming"
        class="warning"
        role="alert"
      >
        {{ t('draftRecovery.confirm', { count: selected.length }) }}
      </p>
      <p v-else>
        {{ t('draftRecovery.description') }}
      </p>

      <label class="select-all">
        <input
          type="checkbox"
          :checked="selected.length === drafts.length"
          :indeterminate="!!selected.length && selected.length < drafts.length"
          :disabled="busy || confirming"
          @change="toggleAll"
        >
        {{ t('menu.edit.selectAll') }}
      </label>
      <ul>
        <li
          v-for="draft in drafts"
          :key="draft.id"
        >
          <label>
            <input
              v-model="selected"
              type="checkbox"
              :value="draft.id"
              :disabled="busy || confirming"
            >
            <span class="content">
              <span class="heading">
                <strong dir="auto">{{ draft.filename || t('draftRecovery.untitled') }}</strong>
                <time>{{ timestamp(draft.updatedAt) }}</time>
              </span>
              <span
                v-if="draft.pathname"
                class="path"
                :title="draft.pathname"
              >{{ draft.pathname }}</span>
              <span
                class="preview"
                dir="auto"
              >{{ preview(draft.markdown) }}</span>
            </span>
          </label>
        </li>
      </ul>
      <footer v-if="confirming">
        <button
          ref="cancelButton"
          class="button"
          type="button"
          :disabled="busy"
          @click="leave"
        >
          {{ t('common.cancel') }}
        </button>
        <button
          class="button danger"
          type="button"
          :disabled="busy || !selected.length"
          @click="discard"
        >
          {{ t('draftRecovery.confirmDiscard') }}
        </button>
      </footer>
      <footer v-else>
        <button
          ref="discardButton"
          class="button discard"
          type="button"
          :disabled="busy || !selected.length"
          @click="confirmDiscard"
        >
          {{ t('draftRecovery.discard') }}
        </button>
        <button
          class="button"
          type="button"
          :disabled="busy"
          @click="leave"
        >
          {{ t('draftRecovery.later') }}
        </button>
        <button
          class="button-primary"
          type="button"
          :disabled="busy || !selected.length"
          @click="emit('recover', [...selected])"
        >
          {{ t('draftRecovery.recover', { count: selected.length }) }}
        </button>
      </footer>
    </section>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { Draft } from '@shared/types/drafts'

const props = defineProps<{ drafts: Draft[]; busy: boolean }>()
const emit = defineEmits<{
  recover: [ids: string[]]
  discard: [ids: string[]]
  later: []
}>()
const { t, locale } = useI18n()
const formatter = computed(() => new Intl.DateTimeFormat(locale.value, {
  dateStyle: 'medium', timeStyle: 'short'
}))
// A corrupt timestamp must not stop the rest of the drafts from opening.
const timestamp = (ms: number) => Number.isFinite(new Date(ms).getTime()) ? formatter.value.format(ms) : '—'
const preview = (text: string) => text.slice(0, 240).replace(/\s+/g, ' ').trim() || t('draftRecovery.emptyPreview')
const selected = ref<string[]>([])
const confirming = ref(false)
const discardButton = ref<HTMLButtonElement>()
const cancelButton = ref<HTMLButtonElement>()
const ids = computed(() => props.drafts.map(draft => draft.id))

watch(ids, (current, previous) => {
  // A partial recovery or discard must not select previously unchecked rows.
  selected.value = previous?.length ? current.filter(id => selected.value.includes(id)) : current.slice()
  confirming.value = false
}, { immediate: true })

const toggleAll = () => {
  selected.value = selected.value.length === ids.value.length ? [] : ids.value.slice()
}

const confirmDiscard = () => {
  confirming.value = true
  nextTick(() => cancelButton.value?.focus())
}

const leave = () => {
  if (props.busy) return
  if (confirming.value) {
    confirming.value = false
    nextTick(() => discardButton.value?.focus())
  } else {
    emit('later')
  }
}

const discard = () => {
  confirming.value = false
  emit('discard', [...selected.value])
}
</script>

<style scoped>
:global(.draft-recovery .el-dialog__title) {
  color: var(--editorColor);
  font-weight: 600;
}

section {
  color: var(--editorColor);
  font-size: 14px;
  line-height: 1.5;
}

p {
  margin: 0 0 12px;
}

.warning {
  border-inline-start: 3px solid var(--deleteColor);
  padding-inline-start: 10px;
}

ul {
  margin: 0;
  padding: 0;
  border: 1px solid var(--floatBorderColor);
  border-radius: 8px;
  overflow: auto;
  max-height: min(42vh, 360px);
  list-style: none;
}

li + li {
  border-top: 1px solid var(--floatBorderColor);
}

label {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  cursor: pointer;
}

.select-all {
  padding-block: 4px 8px;
}

li label:hover {
  background: var(--floatHoverColor);
}

li label:focus-within {
  background: var(--themeColor10);
}

input {
  margin: 4px 0;
  accent-color: var(--themeColor);
}

.content {
  min-width: 0;
  flex: 1;
}

.heading,
footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
}

strong {
  overflow-wrap: anywhere;
}

time,
.path {
  color: var(--editorColor60);
  font-size: 12px;
}

time {
  margin-inline-start: auto;
}

.path,
.preview {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.preview {
  margin-top: 3px;
  color: var(--editorColor80);
}

footer {
  justify-content: flex-end;
  margin-top: 18px;
  row-gap: 8px;
}

.discard {
  margin-inline-end: auto;
}

.danger {
  border: 1px solid var(--deleteColor);
}

button:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

button:focus-visible,
input:focus-visible {
  outline: 2px solid var(--themeColor);
  outline-offset: 2px;
}
</style>
