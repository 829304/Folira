<template>
  <div class="picgo-core-panel">
    <div class="picgo-core-panel__header">
      <h6>{{ t('preferences.image.uploader.picgoCore.title') }}</h6>
      <button
        class="picgo-core-panel__choose"
        :disabled="probing || choosing"
        :title="t('preferences.image.uploader.picgoCore.choose')"
        @click="choose"
      >
        {{ t('preferences.image.uploader.picgoCore.choose') }}
      </button>
    </div>

    <p class="picgo-core-panel__description">
      {{ t('preferences.image.uploader.picgoCore.description') }}
    </p>

    <div class="picgo-core-panel__path">
      <label class="picgo-core-panel__label">{{ t('preferences.image.uploader.picgoCore.pathLabel') }}</label>
      <el-input
        :model-value="path"
        size="mini"
        :placeholder="t('preferences.image.uploader.picgoCore.pathPlaceholder')"
        readonly
      />
      <el-button
        size="mini"
        :disabled="!canProbe"
        @click="detect"
      >
        {{ probing ? t('preferences.image.uploader.picgoCore.detecting') : t('preferences.image.uploader.picgoCore.detect') }}
      </el-button>
    </div>

    <div
      class="picgo-core-panel__status"
      :class="`picgo-core-panel__status--${status}`"
    >
      <span class="picgo-core-panel__dot" />
      {{ statusText }}
    </div>

    <div
      v-if="versionLabel"
      class="picgo-core-panel__version"
    >
      {{ versionLabel }}
    </div>

    <div
      v-if="stateDetails"
      class="picgo-core-panel__detail"
    >
      {{ stateDetails }}
    </div>

    <div
      v-if="needsSelectionHint"
      class="picgo-core-panel__detail"
    >
      {{ needsSelectionHint }}
    </div>

    <div
      v-if="verifiedUrl"
      class="picgo-core-panel__verified"
    >
      <strong>{{ t('preferences.image.uploader.picgoServer.uploadVerified') }}</strong>
      <code class="picgo-core-panel__url">{{ verifiedUrl }}</code>
    </div>

    <div
      v-if="errorMessage"
      class="picgo-core-panel__error"
    >
      {{ errorMessage }}
    </div>

    <div class="picgo-core-panel__actions">
      <button
        class="picgo-core-panel__test"
        :disabled="!canTest"
        :title="t('preferences.image.uploader.picgoServer.testUpload')"
        @click="testUpload"
      >
        {{ t('preferences.image.uploader.picgoServer.testUpload') }}
      </button>
    </div>

    <div class="picgo-core-panel__guide">
      <h6>{{ t('preferences.image.uploader.picgoCore.configGuideTitle') }}</h6>
      <p>{{ t('preferences.image.uploader.picgoCore.configGuide') }}</p>
      <p class="picgo-core-panel__hint">
        {{ t('preferences.image.uploader.picgoCore.configGuideHint') }}
      </p>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { storeToRefs } from 'pinia'
import { usePreferencesStore } from '@/store/preferences'
import { uploadErrorMessage, type PicgoCoreProbe } from '@/tauri-bridge/upload'
import {
  canProbePicgoCore,
  canTestPicgoCore,
  createCoreRequests,
  normalizeCorePath,
  picgoCoreUiStatus,
  restoreSelectedSession
} from './picgoCore'

const { t } = useI18n()

const preferenceStore = usePreferencesStore()
const { picgoCorePath } = storeToRefs(preferenceStore)

const path = ref('')
/** True only after the native picker returned the current path in this session. */
const selectedThisSession = ref(false)
const requests = createCoreRequests()
const choosing = ref(false)
const probe = ref<PicgoCoreProbe | null>(null)
const probing = ref(false)
const testing = ref(false)
const verifiedUrl = ref<string | null>(null)
const errorMessage = ref<string | null>(null)

const status = computed(() =>
  picgoCoreUiStatus(path.value, probe.value, probing.value, selectedThisSession.value)
)
const canProbe = computed(() =>
  !choosing.value && !testing.value && canProbePicgoCore(path.value, probing.value, selectedThisSession.value)
)
const canTest = computed(() =>
  !choosing.value && canTestPicgoCore(
    path.value,
    probe.value,
    probing.value,
    testing.value,
    selectedThisSession.value
  )
)

const statusText = computed((): string => {
  switch (status.value) {
    case 'checking':
      return t('preferences.image.uploader.picgoCore.detecting')
    case 'notChecked':
      return t('preferences.image.uploader.picgoCore.stateNotChecked')
    case 'ready':
      return t('preferences.image.uploader.picgoCore.stateReady')
    case 'pathInvalid':
      return t('preferences.image.uploader.picgoCore.statePathInvalid')
    case 'runtimeMissing':
      return t('preferences.image.uploader.picgoCore.stateRuntimeMissing')
    case 'unsupportedVersion':
      return t('preferences.image.uploader.picgoCore.stateUnsupportedVersion')
    case 'needsSelection':
      return t('preferences.image.uploader.picgoCore.stateNeedsSelection')
    default:
      return t('preferences.image.uploader.picgoCore.stateUnconfigured')
  }
})

const versionLabel = computed((): string => {
  const version = probe.value?.version
  // An unsupported version still names the version it found, so the user can
  // see what is too old instead of only that something failed.
  return (status.value === 'ready' || status.value === 'unsupportedVersion') && version
    ? t('preferences.image.uploader.picgoCore.version', { version })
    : ''
})

// Only a failed probe shows the backend's detail; a ready probe has nothing to
// explain, and a stale one is cleared before this renders.
const stateDetails = computed((): string =>
  status.value === 'pathInvalid' || status.value === 'runtimeMissing' || status.value === 'unsupportedVersion'
    ? probe.value?.detail?.trim() ?? ''
    : ''
)

// A stored path is display-only: the native picker has to return it again in
// this process before the backend will run it.
const needsSelectionHint = computed((): string =>
  status.value === 'needsSelection'
    ? t('preferences.image.uploader.picgoCore.needsSelectionHint')
    : ''
)

const resetSelection = (): void => {
  requests.invalidate()
  testing.value = false
  probing.value = false
  probe.value = null
  verifiedUrl.value = null
  errorMessage.value = null
}

/**
 * Restore what the shell still remembers about this process's picked path.
 *
 * Read-only: the command reports whether the path is still selected and whether
 * its probe is still ready; it never executes the file. A panel reopened in the
 * same process can therefore show Ready again without probing.
 */
const restoreSessionStatus = async (value: string): Promise<void> => {
  const normalized = normalizeCorePath(value)
  if (!normalized) return
  const current = requests.start()
  try {
    const session = await window.uploader.picgoCoreSessionStatus(normalized)
    // A pick or probe made while this read was in flight owns the state now.
    if (!current()) return
    if (normalizeCorePath(path.value) !== normalized) return
    const restored = restoreSelectedSession(session)
    selectedThisSession.value = restored.selected
    probe.value = restored.probe
  } catch {
    // An older shell has no status command; degrade to needsSelection.
  }
}

const detect = async (): Promise<void> => {
  const value = normalizeCorePath(path.value)
  // Only a path the native picker returned in this process is probe-able: a
  // persisted path has not been authorized by the shell's process-local gate.
  if (!value || !selectedThisSession.value || probing.value || testing.value) return

  resetSelection()
  const current = requests.start()
  path.value = value
  probing.value = true
  try {
    const result = await window.uploader.picgoCoreProbe(value)
    if (!current()) return
    probe.value = result
    if (result.status !== 'ready' && result.detail) errorMessage.value = result.detail
  } catch (error) {
    if (!current()) return
    probe.value = { status: 'pathInvalid', detail: uploadErrorMessage(error) }
    errorMessage.value = uploadErrorMessage(error)
  } finally {
    if (current()) probing.value = false
  }
}

const choose = async (): Promise<void> => {
  if (choosing.value || probing.value) return
  choosing.value = true
  try {
    // The native command records the pick and authorizes it for this process;
    // the renderer never receives a path it may execute without that.
    const selected = await window.uploader.pickPicgoCorePath()
    if (typeof selected !== 'string' || !normalizeCorePath(selected)) return
    resetSelection()
    path.value = normalizeCorePath(selected)
    selectedThisSession.value = true
    preferenceStore.SET_USER_DATA({ type: 'picgoCorePath', value: path.value })
    await detect()
  } catch (error) {
    errorMessage.value = uploadErrorMessage(error)
  } finally {
    choosing.value = false
  }
}

const testUpload = async (): Promise<void> => {
  const value = normalizeCorePath(path.value)
  if (!value || !canTest.value) return
  // The test creates a real object on the configured host, so it waits for an
  // explicit confirmation; cancelling leaves the current status untouched.
  if (!window.confirm(t('preferences.image.uploader.picgoServer.testWarning'))) return

  const current = requests.start()
  testing.value = true
  verifiedUrl.value = null
  errorMessage.value = null
  try {
    const url = await window.uploader.picgoCoreTestUpload(value)
    if (current()) verifiedUrl.value = url
  } catch (error) {
    if (current()) errorMessage.value = uploadErrorMessage(error)
  } finally {
    if (current()) testing.value = false
  }
}

onUnmounted(requests.invalidate)

onMounted(() => {
  path.value = typeof picgoCorePath.value === 'string' ? picgoCorePath.value : ''
  // A stored path is display-only until the shell says this process still has it
  // selected; ask read-only, never probe from mount.
  selectedThisSession.value = false
  if (path.value) restoreSessionStatus(path.value).catch(() => undefined)
})

// Another window (the settings window is its own Pinia instance) can change the
// stored path; show it, but never trust the previous probe for it. The shell
// may still remember the path if it was picked in this process, so ask it
// read-only instead of probing again.
watch(picgoCorePath, (stored) => {
  const next = typeof stored === 'string' ? stored : ''
  // The write we just made echoes back through the store; comparing the
  // normalized strings keeps that echo from dropping the fresh selection.
  if (normalizeCorePath(next) === normalizeCorePath(path.value)) return
  path.value = next
  selectedThisSession.value = false
  resetSelection()
  // Another window may have selected and probed this path in this process.
  if (next) restoreSessionStatus(next).catch(() => undefined)
})
</script>

<style scoped>
.picgo-core-panel {
  margin: 15px 0;
  padding: 15px;
  border: 1px solid var(--editorColor30);
  border-radius: 6px;
  background: var(--floatBgColor);
  color: var(--editorColor);
  font-size: 14px;
}

.picgo-core-panel__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 10px;
}

.picgo-core-panel__header h6 {
  margin: 0;
  font-size: 14px;
  font-weight: 500;
  color: var(--editorColor);
}

.picgo-core-panel__description {
  margin: 0 0 10px;
  color: var(--editorColor60);
}

.picgo-core-panel__path {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
}

.picgo-core-panel__label {
  flex: 0 0 auto;
  color: var(--editorColor60);
  font-size: 13px;
}

.picgo-core-panel__choose,
.picgo-core-panel__test {
  border: 1px solid var(--editorColor30);
  border-radius: 4px;
  background: none;
  color: var(--editorColor60);
  cursor: pointer;
  font-size: 12px;
  padding: 4px 8px;
}

.picgo-core-panel__choose:hover:not(:disabled),
.picgo-core-panel__test:hover:not(:disabled) {
  border-color: var(--themeColor);
  color: var(--themeColor);
}

.picgo-core-panel__choose:disabled,
.picgo-core-panel__test:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

.picgo-core-panel__status {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-radius: 4px;
  margin-bottom: 10px;
  font-weight: 500;
}

.picgo-core-panel__status--unconfigured,
.picgo-core-panel__status--checking,
.picgo-core-panel__status--notChecked {
  color: var(--editorColor60);
  background: var(--editorColor10);
}

.picgo-core-panel__status--ready {
  color: var(--successColor);
  background: var(--successBgColor);
}

.picgo-core-panel__status--pathInvalid,
.picgo-core-panel__status--runtimeMissing,
.picgo-core-panel__status--unsupportedVersion {
  color: var(--warningColor);
  background: var(--warningBgColor);
}

.picgo-core-panel__dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: currentColor;
}

.picgo-core-panel__version,
.picgo-core-panel__detail {
  margin-bottom: 10px;
  font-size: 13px;
  color: var(--editorColor60);
}

.picgo-core-panel__verified {
  margin-bottom: 10px;
  color: var(--successColor);
}

.picgo-core-panel__url {
  display: block;
  margin-top: 4px;
  font-size: 12px;
  color: var(--editorColor);
  word-break: break-all;
}

.picgo-core-panel__error {
  margin-bottom: 10px;
  color: var(--deleteColor);
  font-size: 13px;
}

.picgo-core-panel__actions {
  display: flex;
  align-items: center;
  gap: 10px;
}

.picgo-core-panel__guide {
  margin-top: 15px;
  padding-top: 10px;
  border-top: 1px solid var(--editorColor10);
  color: var(--editorColor60);
}

.picgo-core-panel__guide h6 {
  margin: 0 0 6px;
  font-size: 13px;
  font-weight: 500;
  color: var(--editorColor);
}

.picgo-core-panel__guide p {
  margin: 0 0 6px;
  font-size: 13px;
}

.picgo-core-panel__hint {
  color: var(--editorColor60);
}
</style>
