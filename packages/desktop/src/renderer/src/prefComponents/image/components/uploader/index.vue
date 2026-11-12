<template>
  <div class="pref-image-uploader">
    <h5>{{ t('preferences.image.uploader.title') }}</h5>
    <section class="current-uploader">
      <div>
        {{
          t('preferences.image.uploader.currentUploader', {
            name: getServiceNameById(currentUploader)
          })
        }}
      </div>
    </section>
    <section class="configration">
      <cur-select
        :value="currentUploader"
        :options="uploaderOptions"
        :on-change="(value) => setCurrentUploader(value)"
      />
      <PicgoPanel v-if="currentUploader === 'picgo'" />
      <div
        v-if="currentUploader === 'cliScript'"
        class="script"
      >
        <div class="description">
          {{ t('preferences.image.uploader.scriptDescription') }}
        </div>
        <div class="form-group">
          <div class="label">
            {{ t('preferences.image.uploader.scriptLocation') }}:
          </div>
          <el-input
            v-model="cliScript"
            :placeholder="t('preferences.image.uploader.scriptPath')"
            size="mini"
          />
        </div>
        <div class="form-group">
          <el-button
            size="mini"
            :disabled="cliScriptDisable"
            @click="save()"
          >
            {{ t('preferences.image.uploader.save') }}
          </el-button>
        </div>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted, nextTick } from 'vue'
import { useI18n } from 'vue-i18n'
import { usePreferencesStore } from '@/store/preferences'
import getServices from './services'
import type { UploaderServiceId } from './services'
import { isFileExecutable } from '@/util/fileSystem'
import CurSelect from '@/prefComponents/common/select/index.vue'
import notice from '@/services/notification'
import { storeToRefs } from 'pinia'
import PicgoPanel from './PicgoPanel.vue'
import type { PrefSelectOption } from '@/prefComponents/common/types'

const { t } = useI18n()

const preferenceStore = usePreferencesStore()

const uploaderOptions: PrefSelectOption<string>[] = Object.keys(getServices()).map((name) => {
  const services = getServices()
  const { name: label } = services[name as UploaderServiceId]
  return {
    label,
    value: name,
    // First phase supports PicGo only; keep the legacy option visible but
    // disabled instead of letting users configure an uploader that cannot run.
    disabled: name === 'cliScript'
  }
})
const cliScript = ref<string>('')
const {
  currentUploader,
  cliScript: prefCliScript
} = storeToRefs(preferenceStore)

// The executable check is async through the bridge, so the disabled state needs
// its own ref instead of awaiting inside the computed.
const cliScriptExecutable = ref(false)
watch(
  cliScript,
  async (value) => {
    if (!value) {
      cliScriptExecutable.value = false
      return
    }
    try {
      cliScriptExecutable.value = await isFileExecutable(value)
    } catch {
      cliScriptExecutable.value = false
    }
  },
  { immediate: true }
)
const cliScriptDisable = computed(() => !cliScript.value || !cliScriptExecutable.value)

onMounted(() => {
  nextTick(() => {
    cliScript.value = prefCliScript.value
  })
})

const getServiceNameById = (id: string): string => {
  const services = getServices()
  if (Object.prototype.hasOwnProperty.call(services, id)) {
    return services[id as UploaderServiceId].name
  }
  return id
}

const save = (): void => {
  preferenceStore.SET_USER_DATA({
    type: 'cliScript',
    value: cliScript.value
  })
  notice.notify({
    title: t('preferences.image.uploader.saveConfig'),
    message: t('preferences.image.uploader.scriptConfigSaved'),
    type: 'primary'
  })
}

const setCurrentUploader = (value: string | number | boolean): void => {
  const type = 'currentUploader'
  preferenceStore.SET_USER_DATA({ type, value })
}
</script>

<style scoped>
.pref-image-uploader {
  color: var(--editorColor);
  font-size: 14px;
}

.pref-image-uploader .current-uploader {
  margin: 20px 0;
}

.pref-image-uploader .description {
  margin-top: 20px;
  margin-bottom: 20px;
}

.pref-image-uploader .form-group {
  margin: 20px 0 0 0;
}

.pref-image-uploader .label {
  margin-bottom: 10px;
}

.pref-image-uploader .el-input__inner {
  background: transparent;
}

.pref-image-uploader .el-button.btn-reset,
.pref-image-uploader .button-group {
  margin-top: 30px;
}
</style>
