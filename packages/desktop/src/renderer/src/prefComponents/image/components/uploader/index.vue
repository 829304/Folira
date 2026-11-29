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
      <PicgoCorePanel v-if="currentUploader === 'picgoCore'" />
    </section>
  </div>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { usePreferencesStore } from '@/store/preferences'
import getServices from './services'
import type { UploaderServiceId } from './services'
import CurSelect from '@/prefComponents/common/select/index.vue'
import { storeToRefs } from 'pinia'
import PicgoPanel from './PicgoPanel.vue'
import PicgoCorePanel from './PicgoCorePanel.vue'
import type { PrefSelectOption } from '@/prefComponents/common/types'

const { t } = useI18n()

const preferenceStore = usePreferencesStore()

// Only uploaders this build can execute are offered. A stored legacy id is
// rewritten by the store's one-time migration before this list renders.
const uploaderOptions: PrefSelectOption<string>[] = Object.keys(getServices()).map((name) => {
  const services = getServices()
  const { name: label } = services[name as UploaderServiceId]
  return {
    label,
    value: name
  }
})

const { currentUploader } = storeToRefs(preferenceStore)

const getServiceNameById = (id: string): string => {
  const services = getServices()
  if (Object.prototype.hasOwnProperty.call(services, id)) {
    return services[id as UploaderServiceId].name
  }
  return id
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
