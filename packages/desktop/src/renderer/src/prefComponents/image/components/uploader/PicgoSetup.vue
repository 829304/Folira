<template>
  <details class="picgo-setup">
    <summary>{{ t('picgoSetup.title') }}</summary>
    <p>{{ t('picgoSetup.choose') }}</p>
    <code>{{ setup.executable }}</code>
    <p>{{ t('picgoSetup.existing', { shell: setup.shell }) }}</p>
    <code>{{ setup.locate }}</code>
    <p>{{ t('picgoSetup.install', { shell: setup.shell }) }}</p>
    <code>{{ setup.install }}</code>
    <div class="actions">
      <button
        class="button"
        type="button"
        @click="copy"
      >
        {{ t('picgoSetup.copy') }}
      </button>
      <button
        class="button"
        type="button"
        @click="docs"
      >
        {{ t('picgoSetup.docs') }}
      </button>
      <span role="status">{{ feedback }}</span>
    </div>
    <code v-if="showLink">{{ guideUrl }}</code>
    <p>{{ t('picgoSetup.inspect') }}</p>
    <code>{{ setup.inspect }}</code>
    <p>{{ t('picgoSetup.configure') }}</p>
    <code>{{ setup.configure }}</code>
  </details>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { coreSetup } from './picgoSetup'

const { t } = useI18n()
const setup = coreSetup(window.electron.process.platform)
const feedback = ref('')
const guideUrl = 'https://github.com/PicGo/PicGo-Core#readme'
const showLink = ref(false)
const docs = async () => {
  try {
    await window.electron.shell.openExternal(guideUrl)
    showLink.value = false
    feedback.value = ''
  } catch {
    showLink.value = true
    feedback.value = t('picgoSetup.openFailed')
  }
}
const copy = async () => {
  try {
    await window.electron.clipboard.writeText(setup.install)
    feedback.value = t('picgoSetup.copied')
  } catch {
    feedback.value = t('picgoSetup.copyFailed')
  }
}
</script>

<style scoped>
.picgo-setup {
  margin: 10px 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--editorColor);
}
summary { cursor: pointer; font-weight: 500; }
p { margin: 12px 0 4px; }
code {
  display: block;
  user-select: text;
  background: var(--editorColor10);
  padding: 6px 10px;
  border-radius: 5px;
  overflow-wrap: anywhere;
  margin-bottom: 4px;
}
.actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 8px; }
</style>
