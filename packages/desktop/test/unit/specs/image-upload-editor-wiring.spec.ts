import { readFileSync } from 'fs'
import { resolve } from 'path'
import { describe, expect, it } from 'vitest'

const renderer = resolve(__dirname, '../../../src/renderer/src')
const read = (relative: string): string => readFileSync(resolve(renderer, relative), 'utf-8')

describe('image upload editor wiring', () => {
  it('uses the Muya target API instead of patching tab Markdown', () => {
    const editor = read('components/editorWithTabs/editor.vue')

    expect(editor).toContain('replaceImageByTarget')
    expect(editor).toContain('state.targetId')
    expect(editor).toContain('startTargetedImageUpload')
    expect(editor).toContain('flushImageTasksForTab')
    expect(editor).not.toContain('tab.markdown =')
    expect(editor).not.toContain('tab.markdown=')
  })

  it('routes Tauri OS image drops through the same imageAction', () => {
    const editor = read('components/editorWithTabs/editor.vue')
    const bridge = read('tauri-bridge/index.ts')

    expect(bridge).toContain('folira:image-drop')
    expect(bridge).toContain('isImageFile(path)')
    expect(editor).toContain("window.addEventListener('folira:image-drop'")
    expect(editor).toContain('editor.value.pasteImage(path)')
  })

  it('keeps retry notifications per image target and labels the action', () => {
    const editor = read('components/editorWithTabs/editor.vue')
    const notifications = read('components/editorWithTabs/notifications.vue')
    const store = read('store/editor.ts')

    expect(editor).toMatch(/image-upload:\$\{task\.taskId\}/)
    expect(notifications).toContain('currentNotification.confirmText')
    expect(store).toContain('confirmText')
  })

  it('never finalizes uploads with a whole-document content reset', () => {
    const editor = read('components/editorWithTabs/editor.vue')
    const uploadStart = editor.indexOf('const startTargetedImageUpload')
    const uploadEnd = editor.indexOf('const imageAction = async')
    const uploadSource = editor.slice(uploadStart, uploadEnd)

    expect(uploadSource).not.toContain('setContent')
    expect(uploadSource).toContain('settleImageUploadTask')
  })
})
