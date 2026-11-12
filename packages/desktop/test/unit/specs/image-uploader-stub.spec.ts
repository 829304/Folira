// The image uploader used to be a stub that rejected every request because the
// Tauri build had no uploader at all. PicGo now lives behind `picgo_upload`, so
// the bridge forwards real requests and refuses only the uploaders the Rust
// side does not implement.
//
// The bug this guards against is unchanged: the old stub resolved with `{}`,
// and `editor.vue` wrote whatever came back into the document as the image's
// path — an `![]()` whose URL read `[object Object]`, saved to disk, with
// nothing said. A rejection reaches the `catch` written for that case, so an
// unsupported uploader must keep throwing rather than resolving.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { resolve } from 'path'

const source = (relative: string): string =>
  readFileSync(resolve(__dirname, '../../../src/renderer/src', relative), 'utf-8')

describe('the image uploader bridge', () => {
  it('wires the real uploader instead of a rejecting stub', () => {
    const bridge = source('tauri-bridge/index.ts')
    const uploader = bridge.slice(bridge.indexOf('uploader: {'), bridge.indexOf('fonts: {'))

    expect(uploader).toContain('uploadImage')
    expect(uploader).toContain('picgoStatus')
    expect(uploader).toContain('picgoTestUpload')
    // The shape that caused the bug: an async function whose body always throws.
    expect(uploader, 'this is the stub the real bridge replaced').not.toMatch(
      /uploadImage:\s*async\(\)\s*:\s*Promise<never>/
    )
  })

  it('fails unsupported uploaders with a translated message, since the caller shows it', () => {
    const upload = source('tauri-bridge/upload.ts')

    expect(upload).toContain("t('notifications.imageUpload.unsupported')")
    expect(upload).toMatch(/currentUploader\s*!==\s*'picgo'/)
  })

  it('still has the fallback the rejection is meant to reach', () => {
    // If this ever stops catching, the rejection becomes an unhandled one and
    // pasting an image does nothing at all — worse than the bug it replaced.
    const editor = source('components/editorWithTabs/editor.vue')
    const uploadBranch = editor.slice(
      editor.indexOf("case 'upload':"),
      editor.indexOf("case 'folder':")
    )

    expect(uploadBranch).toContain('catch')
    expect(uploadBranch).toContain('moveImageToFolder')
  })
})
