<template>
  <div class="picgo-panel">
    <div class="picgo-panel__header">
      <h6>{{ t('preferences.image.uploader.picgoServer.testTitle') }}</h6>
      <button
        class="picgo-panel__refresh"
        :disabled="phase === 'checking' || testing"
        :title="t('preferences.image.uploader.picgoServer.refresh')"
        @click="refresh"
      >
        {{ t('preferences.image.uploader.picgoServer.refresh') }}
      </button>
    </div>

    <div
      class="picgo-panel__status"
      :class="`picgo-panel__status--${phase}`"
    >
      <span class="picgo-panel__dot" />
      {{ statusText }}
    </div>

    <div
      v-if="verifiedUrl"
      class="picgo-panel__verified"
    >
      <strong>{{ t('preferences.image.uploader.picgoServer.uploadVerified') }}</strong>
      <code class="picgo-panel__url">{{ testUrlLabel(verifiedUrl) }}</code>
    </div>

    <div
      v-if="errorMessage"
      class="picgo-panel__error"
    >
      {{ errorMessage }}
    </div>

    <p
      v-if="phase === 'unreachable'"
      class="picgo-panel__hint"
    >
      {{ t('picgoSetup.desktop') }}
    </p>
    <div class="picgo-panel__actions">
      <button
        class="picgo-panel__test"
        :disabled="phase !== 'reachable' || testing"
        :title="t('preferences.image.uploader.picgoServer.testUpload')"
        @click="testUpload"
      >
        {{ t('preferences.image.uploader.picgoServer.testUpload') }}
      </button>
      <code class="picgo-panel__port">{{ port }}</code>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { PICGO_DEFAULT_PORT, uploadErrorMessage } from '@/tauri-bridge/upload'
import { testUrlLabel } from './picgoSetup'

// Reachability and upload verification are separate facts: the server can be
// listening while the configured image host rejects every upload. `verifiedUrl`
// is the only evidence that an upload works, and it is cleared by every refresh.
type Reachability = 'checking' | 'reachable' | 'unreachable'

const { t } = useI18n()

const phase = ref<Reachability>('checking')
const port = ref(PICGO_DEFAULT_PORT)
const verifiedUrl = ref<string | null>(null)
const errorMessage = ref<string | null>(null)
const testing = ref(false)

const statusText = computed((): string => {
  if (verifiedUrl.value) return t('preferences.image.uploader.picgoServer.uploadVerified')
  if (phase.value === 'checking') return t('preferences.image.uploader.picgoServer.checking')
  if (phase.value === 'reachable') return t('preferences.image.uploader.picgoServer.portReachable')
  return t('preferences.image.uploader.picgoServer.portUnreachable')
})

const refresh = async (): Promise<void> => {
  phase.value = 'checking'
  // A new check invalidates the previous proof: the port can be reachable
  // while the host has rotated credentials or gone away.
  verifiedUrl.value = null
  errorMessage.value = null
  try {
    const status = await window.uploader.picgoStatus()
    port.value = status.port || PICGO_DEFAULT_PORT
    phase.value = status.running ? 'reachable' : 'unreachable'
  } catch (error) {
    phase.value = 'unreachable'
    errorMessage.value = uploadErrorMessage(error)
  }
}

const testUpload = async (): Promise<void> => {
  // The test creates a real object on the configured host, so it waits for an
  // explicit confirmation; cancelling leaves the current status untouched.
  if (!window.confirm(t('preferences.image.uploader.picgoServer.testWarning'))) return

  testing.value = true
  verifiedUrl.value = null
  errorMessage.value = null
  try {
    verifiedUrl.value = await window.uploader.picgoTestUpload()
    phase.value = 'reachable'
  } catch (error) {
    verifiedUrl.value = null
    errorMessage.value = uploadErrorMessage(error)
  } finally {
    testing.value = false
  }
}

onMounted(() => {
  refresh()
})
</script>

<style scoped>
.picgo-panel__hint {
  margin: 8px 0;
  color: var(--editorColor80);
  line-height: 1.5;
}
.picgo-panel {
  margin: 15px 0;
  padding: 15px;
  border: 1px solid var(--editorColor30);
  border-radius: 6px;
  background: var(--floatBgColor);
  color: var(--editorColor);
  font-size: 14px;
}

.picgo-panel__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 10px;
}

.picgo-panel__header h6 {
  margin: 0;
  font-size: 14px;
  font-weight: 500;
  color: var(--editorColor);
}

.picgo-panel__refresh,
.picgo-panel__test {
  border: 1px solid var(--editorColor30);
  border-radius: 4px;
  background: none;
  color: var(--editorColor60);
  cursor: pointer;
  font-size: 12px;
  padding: 4px 8px;
}

.picgo-panel__refresh:hover:not(:disabled),
.picgo-panel__test:hover:not(:disabled) {
  border-color: var(--themeColor);
  color: var(--themeColor);
}

.picgo-panel__refresh:disabled,
.picgo-panel__test:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

.picgo-panel__status {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-radius: 4px;
  margin-bottom: 10px;
  font-weight: 500;
}

.picgo-panel__status--checking {
  color: var(--editorColor60);
  background: var(--editorColor10);
}

.picgo-panel__status--reachable {
  color: var(--successColor);
  background: var(--successBgColor);
}

.picgo-panel__status--unreachable {
  color: var(--warningColor);
  background: var(--warningBgColor);
}

.picgo-panel__dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: currentColor;
}

.picgo-panel__verified {
  margin-bottom: 10px;
  color: var(--successColor);
}

.picgo-panel__url {
  display: block;
  margin-top: 4px;
  font-size: 12px;
  color: var(--editorColor);
  word-break: break-all;
}

.picgo-panel__error {
  margin-bottom: 10px;
  color: var(--deleteColor);
  font-size: 13px;
}

.picgo-panel__actions {
  display: flex;
  align-items: center;
  gap: 10px;
}

.picgo-panel__port {
  font-size: 12px;
  color: var(--editorColor60);
}
</style>
