<template>
  <div class="encoding-conversion">
    <el-dialog
      v-model="show"
      :title="t('dialog.encodingConversionTitle')"
      :close-on-click-modal="false"
      width="460px"
      @close="respondWith('cancel')"
    >
      <p class="file">
        {{ filename }}
      </p>
      <p class="detail">
        {{ t('dialog.encodingConversionMessage', { source: sourceLabel, target: targetLabel }) }}
      </p>
      <p
        v-if="!allowOverwrite"
        class="detail"
      >
        {{ t('dialog.encodingSaveAsOnly') }}
      </p>
      <template #footer>
        <el-button @click="respondWith('cancel')">
          {{ t('dialog.cancel') }}
        </el-button>
        <el-button
          :type="allowOverwrite ? 'default' : 'primary'"
          @click="respondWith('saveAs')"
        >
          {{ t('dialog.saveAsUtf8') }}
        </el-button>
        <el-button
          v-if="allowOverwrite"
          type="primary"
          @click="respondWith('overwrite')"
        >
          {{ t('dialog.convertAndSave') }}
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount } from 'vue'
import { useI18n } from 'vue-i18n'
import bus from '../../bus'
import {
  ENCODING_CONVERSION_ASK_EVENT,
  type EncodingConversionRequest,
  type EncodingConversionChoice
} from '@/tauri-bridge/save'

const { t } = useI18n()

const show = ref(false)
const filename = ref('')
const sourceLabel = ref('')
const targetLabel = ref('')
const allowOverwrite = ref(false)
let respond: EncodingConversionRequest['respond'] | null = null

const handleAsk = (payload: unknown): void => {
  const request = payload as EncodingConversionRequest
  filename.value = request.filename
  sourceLabel.value = request.sourceLabel
  targetLabel.value = request.targetLabel
  allowOverwrite.value = request.allowOverwrite
  respond = request.respond
  show.value = true
}

const respondWith = (choice: EncodingConversionChoice): void => {
  const answer = respond
  respond = null
  show.value = false
  answer?.(choice)
}

onMounted(() => {
  bus.on(ENCODING_CONVERSION_ASK_EVENT, handleAsk)
})

onBeforeUnmount(() => {
  bus.off(ENCODING_CONVERSION_ASK_EVENT, handleAsk)
})
</script>

<style scoped>
.file {
  margin: 0 0 8px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.detail {
  margin: 0 0 8px;
  color: var(--editorColor50);
}
</style>
