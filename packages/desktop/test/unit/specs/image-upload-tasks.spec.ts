import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  beginImageUploadRetry,
  cancelImageUploadTask,
  cancelImageUploadTasksForTab,
  clearImageUploadTasks,
  createImageUploadTask,
  endImageUploadRetry,
  imageUploadTasksForTab,
  materializePendingImageLocals,
  materializePendingImageLocalsForSave,
  releaseDetachedImageUploadTasks,
  settleImageUploadTask
} from '@/services/imageUploadTasks'
import { persistLocalImageCopy } from '@/util/fileSystem'
import type { UploadImagePreferences } from '@/util/fileSystem'
import {
  dataUrlToFile,
  resolveFallbackImageFolder,
  uploadPreferencesSnapshot
} from '@/util/imageUpload'

const preferences: UploadImagePreferences = { currentUploader: 'picgo', cliScript: '' }
const saveAsCopy = vi.fn(async(_src: string, directory: string) => directory + '/digest.png')

const taskInput = (targetId: string, tabId = 'tab-a') => ({
  taskId: targetId,
  tabId,
  targetId,
  alt: '',
  title: '',
  fallbackImage: 'data:image/png;base64,AAAA',
  localImage: `/tmp/${targetId}.png`,
  localSrc: `/tmp/${targetId}.png`,
  docPathname: '/tmp/doc.md',
  preferences
})

beforeEach(() => {
  clearImageUploadTasks()
  const w = window as unknown as {
    path?: {
      sep: string
      join: (...parts: string[]) => string
      dirname: (path: string) => string
      basename: (path: string) => string
      resolve: (...parts: string[]) => string
      relative: (from: string, to: string) => string
      isAbsolute: (path: string) => boolean
    }
    electron?: { paths?: { userData?: string } }
    fileUtils?: {
      ensureDir: (path: string) => Promise<void>
      pathExists: (path: string) => Promise<boolean>
      copyImageAttachment: typeof saveAsCopy
      readFile: (path: string, encoding?: string) => Promise<string | Uint8Array>
    }
  }
  w.path = {
    sep: '/',
    join: (...parts: string[]) => parts.filter(Boolean).join('/'),
    dirname: (path: string) => path.split('/').slice(0, -1).join('/') || '/',
    basename: (path: string) => path.split('/').pop() || path,
    resolve: (...parts: string[]) => parts.filter(Boolean).join('/'),
    relative: (from, to) => to.slice(from.length + 1),
    isAbsolute: (path: string) => path.startsWith('/') || /^[A-Za-z]:\//.test(path)
  }
  w.electron = { paths: { userData: 'C:/Users/me/AppData/Folira' } }
  saveAsCopy.mockClear()
  w.fileUtils = {
    ensureDir: async() => undefined,
    pathExists: async(path: string) => !path.startsWith('/new/'),
    copyImageAttachment: saveAsCopy,
    readFile: async() => new Uint8Array([1, 2, 3])
  }
})

afterEach(() => {
  clearImageUploadTasks()
})

describe('image upload task state', () => {
  it('restores the original alt after undo without replaying a finished upload', async() => {
    const task = createImageUploadTask({ ...taskInput('loading-undo'), alt: 'screenshot' })
    task.status = 'done'
    settleImageUploadTask(task, 'https://example.test/new.png')
    const undo = '![loading-undo](assets/local.png "user title")'
    const clean = '![screenshot](assets/local.png "user title")'
    expect(materializePendingImageLocals('tab-a', undo)).toBe(clean)
    expect(await materializePendingImageLocalsForSave('tab-a', undo, '/docs/note.md')).toBe(clean)
    expect(materializePendingImageLocals('tab-b', undo)).toBe(undo)
    expect(materializePendingImageLocals('tab-a', '`' + undo + '`')).toBe('`' + undo + '`')
    cancelImageUploadTasksForTab('tab-a')
    expect(materializePendingImageLocals('tab-a', undo)).toBe(undo)
  })
  it('keeps two images in the same tab as independent tasks', async() => {
    const first = createImageUploadTask(taskInput('loading-a'))
    const second = createImageUploadTask(taskInput('loading-b'))

    expect(await Promise.race([
      first.promise.then(() => 'first'),
      Promise.resolve('pending')
    ])).toBe('pending')
    expect(imageUploadTasksForTab('tab-a')).toHaveLength(2)

    settleImageUploadTask(second, 'https://cdn/second.png')
    settleImageUploadTask(first, 'https://cdn/first.png')

    await expect(first.promise).resolves.toBe('https://cdn/first.png')
    await expect(second.promise).resolves.toBe('https://cdn/second.png')
  })

  it('settles a pending imageAction only once', async() => {
    const task = createImageUploadTask(taskInput('loading-a'))
    settleImageUploadTask(task, 'https://cdn/first.png')
    settleImageUploadTask(task, 'https://cdn/other.png')

    await expect(task.promise).resolves.toBe('https://cdn/first.png')
    expect(task.finalSrc).toBeNull()
  })

  it('releases retryable tasks whose editor target was replaced by a tab switch', async() => {
    const activeFailure = createImageUploadTask(taskInput('loading-a', 'tab-a'))
    const backgroundFailure = createImageUploadTask(taskInput('loading-b', 'tab-b'))
    activeFailure.status = 'retryable'
    backgroundFailure.status = 'retryable'

    releaseDetachedImageUploadTasks('tab-a')

    // The active tab keeps its pending promise: its target is still alive and
    // the user can choose retry/discard.
    expect(activeFailure.settled).toBe(false)
    // The other tab's old engine target is gone after setContent.
    expect(backgroundFailure.settled).toBe(true)
    await expect(backgroundFailure.promise).resolves.toBe('/tmp/loading-b.png')
    // Retrying after the old imageAction promise settled is intentional: the
    // retry applies the result through the target in the newly mounted tab,
    // not through that old promise.
    expect(beginImageUploadRetry(backgroundFailure)).toBe(true)
  })

  it('allows only one retry request per image', () => {
    const task = createImageUploadTask(taskInput('loading-a'))
    task.status = 'retryable'

    expect(beginImageUploadRetry(task)).toBe(true)
    expect(beginImageUploadRetry(task)).toBe(false)
    endImageUploadRetry(task)
    expect(beginImageUploadRetry(task)).toBe(true)
  })

  it('writes the local attachment path when saving a background pending upload', () => {
    const task = createImageUploadTask({
      ...taskInput('loading-bg'),
      localSrc: '/docs/assets/hash-image name.png'
    })
    task.status = 'uploading'

    const serialized = materializePendingImageLocals(
      'tab-a',
      '![loading-bg](data:image/png;base64,AAAA)\n'
    )

    expect(serialized).toBe('![](/docs/assets/hash-image%20name.png)\n')
  })

  it('preserves an image title while replacing its destination', () => {
    const task = createImageUploadTask({ ...taskInput('loading-title') })
    task.status = 'ready'
    task.finalSrc = 'https://cdn.example.com/image.png'

    expect(materializePendingImageLocals(
      'tab-a',
      '![loading-title](data:image/png;base64,AAAA "Draft (v2)")\n'
    )).toBe('![](https://cdn.example.com/image.png "Draft (v2)")\n')
  })

  it('restores the original alt instead of the internal target marker', () => {
    const task = createImageUploadTask({
      ...taskInput('loading-alt'),
      alt: '架构图'
    })
    task.status = 'ready'
    task.finalSrc = 'https://cdn.example.com/image.png'

    expect(materializePendingImageLocals(
      'tab-a',
      '![loading-alt](data:image/png;base64,AAAA "Draft (v2)")\n'
    )).toBe('![架构图](https://cdn.example.com/image.png "Draft (v2)")\n')
  })

  it('writes a project-relative attachment path when the task has one', () => {
    const task = createImageUploadTask({
      ...taskInput('loading-relative'),
      localSrc: '/project/docs/assets/hash.png',
      localMarkdownSrc: 'assets/hash.png'
    })
    task.status = 'uploading'

    expect(materializePendingImageLocals(
      'tab-a',
      '![loading-relative](data:image/png;base64,AAAA)\n'
    )).toBe('![](assets/hash.png)\n')
  })

  it('retains a hand-edited source while removing the marker even after a remote result arrives', async() => {
    const task = createImageUploadTask({ ...taskInput('loading-edit'), alt: 'chart' })
    const input = '![loading-edit](https://user/new.png "edited")'
    const expected = '![chart](https://user/new.png "edited")'
    expect(await materializePendingImageLocalsForSave('tab-a', input, '/new/doc.md')).toBe(expected)
    expect(saveAsCopy).not.toHaveBeenCalled()
    task.status = 'ready'
    task.finalSrc = 'https://cdn/old.png'
    expect(materializePendingImageLocals('tab-a', input)).toBe(expected)
  })

  it('saves a resized attachment and preserves alignment, width, title and surrounding markup', async() => {
    const task = createImageUploadTask({
      ...taskInput('loading-html'),
      localSrc: '/old/assets/image.png',
      localMarkdownSrc: 'assets/image.png',
      alt: 'A & B'
    })
    const tag = '<img src="assets/image.png" alt="loading-html" width="123" data-align="left" title="A &amp; B" />'
    const prefix = `<!-- ${tag} -->\n\n\`${tag}\`\n\n`
    const saved = await materializePendingImageLocalsForSave('tab-a', prefix + tag, '/new/note.md')
    expect(saveAsCopy).toHaveBeenCalledOnce()
    expect(saved).toBe(prefix + tag.replace('loading-html', 'A &amp; B').replace('image.png', 'digest.png'))
    task.status = 'ready'
    task.finalSrc = 'https://cdn/old.png'
    expect(materializePendingImageLocals('tab-a', tag.replace('assets/image.png', 'manual.png')))
      .toBe(tag.replace('assets/image.png', 'manual.png').replace('loading-html', 'A &amp; B'))
  })

  it('does not replace a marker inside a fenced block in a blockquote', () => {
    const task = createImageUploadTask({
      ...taskInput('loading-quote'),
      alt: '正文图'
    })
    task.status = 'ready'
    task.finalSrc = 'https://cdn.example.com/image.png'

    const markdown = [
      '> ```html',
      '> ![loading-quote](data:image/png;base64,AAAA)',
      '> ```',
      '![loading-quote](data:image/png;base64,AAAA "Real")',
      ''
    ].join('\n')

    expect(materializePendingImageLocals('tab-a', markdown)).toBe([
      '> ```html',
      '> ![loading-quote](data:image/png;base64,AAAA)',
      '> ```',
      '![正文图](https://cdn.example.com/image.png "Real")',
      ''
    ].join('\n'))
  })

  it('ignores the same marker inside fenced and inline code', () => {
    const task = createImageUploadTask({ ...taskInput('loading-code') })
    task.status = 'ready'
    task.finalSrc = 'https://cdn.example.com/image.png'

    const markdown = [
      '```md',
      '![loading-code](data:image/png;base64,AAAA "Fence")',
      '```',
      '`![loading-code](data:image/png;base64,AAAA)`',
      '![loading-code](data:image/png;base64,AAAA "Real")',
      ''
    ].join('\n')

    expect(materializePendingImageLocals('tab-a', markdown)).toBe([
      '```md',
      '![loading-code](data:image/png;base64,AAAA "Fence")',
      '```',
      '`![loading-code](data:image/png;base64,AAAA)`',
      '![](https://cdn.example.com/image.png "Real")',
      ''
    ].join('\n'))
  })

  it('does not replace a marker inside a fenced block inside a list', () => {
    const task = createImageUploadTask({ ...taskInput('loading-list'), alt: '正文图' })
    task.status = 'ready'
    task.finalSrc = 'https://cdn.example.com/image.png'

    const markdown = [
      '- item',
      '  ```md',
      '  ![loading-list](data:image/png;base64,AAAA)',
      '  ```',
      '![loading-list](data:image/png;base64,AAAA "Real")',
      ''
    ].join('\n')

    expect(materializePendingImageLocals('tab-a', markdown)).toBe([
      '- item',
      '  ```md',
      '  ![loading-list](data:image/png;base64,AAAA)',
      '  ```',
      '![正文图](https://cdn.example.com/image.png "Real")',
      ''
    ].join('\n'))
  })

  it('copies a pending attachment when Save-As changes directories', async() => {
    const task = createImageUploadTask({
      ...taskInput('loading-save-as'),
      localSrc: '/old/docs/assets/image.png',
      localMarkdownSrc: 'assets/image.png',
      docPathname: '/old/docs/note.md'
    })
    task.status = 'uploading'

    const afterWrite: Array<() => void> = []
    const result = await materializePendingImageLocalsForSave(
      'tab-a',
      '![loading-save-as](assets/image.png)\n',
      '/new/docs/note.md',
      afterWrite
    )

    expect(result).toBe('![](assets/digest.png)\n')
    expect(saveAsCopy).toHaveBeenCalledWith(
      '/old/docs/assets/image.png',
      '/new/docs/assets'
    )
    expect(task.localSrc).toBe('/old/docs/assets/image.png')
    afterWrite.forEach((adopt) => adopt())
    expect(task.docPathname).toBe('/new/docs/note.md')
    expect(task.localImage).toBe('/new/docs/assets/digest.png')
    task.status = 'ready-local'
    expect(materializePendingImageLocals('tab-a', '![loading-save-as](assets/image.png)'))
      .toBe('![](assets/digest.png)')
  })

  it('skips a residual task whose image is no longer in the Markdown', async() => {
    const task = createImageUploadTask({
      ...taskInput('loading-removed'),
      localSrc: '/old/docs/assets/image.png',
      localMarkdownSrc: 'assets/image.png',
      docPathname: '/old/docs/note.md'
    })
    task.status = 'uploading'

    const result = await materializePendingImageLocalsForSave(
      'tab-a',
      '# no image anymore\n',
      '/new/docs/note.md'
    )

    expect(result).toBe('# no image anymore\n')
    expect(saveAsCopy).not.toHaveBeenCalled()
  })

  it('still saves when the pending attachment was deleted', async() => {
    const task = createImageUploadTask({
      ...taskInput('loading-deleted'),
      localImage: 'data:image/png;base64,AAAA',
      fallbackImage: 'data:image/png;base64,AAAA',
      localSrc: '/old/docs/assets/image.png',
      localMarkdownSrc: 'assets/image.png',
      docPathname: '/old/docs/note.md'
    })
    task.status = 'uploading'
    // The attachment can disappear after pathExists, before the native copy.
    saveAsCopy.mockRejectedValueOnce(new Error('missing attachment'))

    const result = await materializePendingImageLocalsForSave(
      'tab-a',
      '![loading-deleted](data:image/png;base64,AAAA)\n',
      '/new/docs/note.md'
    )

    expect(result).toBe('![](data:image/png;base64,AAAA)\n')
  })

  it('uses the original path when the local attachment was deleted', async() => {
    const task = createImageUploadTask({
      ...taskInput('loading-path-fallback'),
      fallbackImage: '/pictures/original.png',
      localSrc: '/old/docs/assets/image.png',
      localMarkdownSrc: 'assets/image.png',
      docPathname: '/old/docs/note.md'
    })
    task.status = 'uploading'
    const w = window as unknown as {
      fileUtils: {
        pathExists: (path: string) => Promise<boolean>
        readFile: (path: string, encoding?: string) => Promise<string | Uint8Array>
      }
    }
    w.fileUtils = {
      ...w.fileUtils,
      pathExists: async(path: string) => path === '/pictures/original.png',
      readFile: async(path: string) => {
        if (path === '/pictures/original.png') return new Uint8Array([1, 2, 3])
        throw new Error('missing attachment')
      }
    }

    const result = await materializePendingImageLocalsForSave(
      'tab-a',
      '![loading-path-fallback](assets/image.png)\n',
      '/new/docs/note.md'
    )

    expect(result).toBe('![](assets/digest.png)\n')
    expect(saveAsCopy).toHaveBeenCalledWith(
      '/pictures/original.png',
      '/new/docs/assets'
    )
  })

  it('uses the original path when a normal Save finds the attachment deleted', async() => {
    const task = createImageUploadTask({
      ...taskInput('loading-normal-fallback'),
      fallbackImage: '/pictures/original.png',
      localSrc: '/old/docs/assets/image.png',
      localMarkdownSrc: 'assets/image.png',
      docPathname: '/old/docs/note.md'
    })
    task.status = 'uploading'
    const w = window as unknown as {
      fileUtils: {
        pathExists: (path: string) => Promise<boolean>
        readFile: (path: string, encoding?: string) => Promise<string | Uint8Array>
      }
    }
    w.fileUtils = {
      ...w.fileUtils,
      pathExists: async(path: string) => path === '/pictures/original.png',
      readFile: async() => {
        throw new Error('missing attachment')
      }
    }

    const result = await materializePendingImageLocalsForSave(
      'tab-a',
      '![loading-normal-fallback](assets/image.png)\n',
      '/old/docs/note.md'
    )

    expect(result).toBe('![](/pictures/original.png)\n')
  })

  it('does not replace a marker inside a backtick span that crosses lines', () => {
    const task = createImageUploadTask({ ...taskInput('loading-span') })
    task.status = 'ready'
    task.finalSrc = 'https://cdn.example.com/image.png'

    const markdown = [
      '`example',
      '![loading-span](data:image/png;base64,AAAA)',
      '`',
      '![loading-span](data:image/png;base64,AAAA "Real")',
      ''
    ].join('\n')

    expect(materializePendingImageLocals('tab-a', markdown)).toBe([
      '`example',
      '![loading-span](data:image/png;base64,AAAA)',
      '`',
      '![](https://cdn.example.com/image.png "Real")',
      ''
    ].join('\n'))
  })

  it('replaces a real image legally indented under a numbered list item', () => {
    const task = createImageUploadTask({ ...taskInput('loading-list-image') })
    task.status = 'ready'
    task.finalSrc = 'https://cdn.example.com/image.png'

    const markdown = [
      '1. item',
      '    ![loading-list-image](data:image/png;base64,AAAA "Real")',
      ''
    ].join('\n')

    expect(materializePendingImageLocals('tab-a', markdown)).toBe([
      '1. item',
      '    ![](https://cdn.example.com/image.png "Real")',
      ''
    ].join('\n'))
  })

  it('does not replace a marker inside an HTML comment', () => {
    const task = createImageUploadTask({ ...taskInput('loading-comment') })
    task.status = 'ready'
    task.finalSrc = 'https://cdn.example.com/image.png'

    const markdown = [
      '<!-- ![loading-comment](data:image/png;base64,AAAA) -->',
      '![loading-comment](data:image/png;base64,AAAA "Real")',
      ''
    ].join('\n')

    expect(materializePendingImageLocals('tab-a', markdown)).toBe([
      '<!-- ![loading-comment](data:image/png;base64,AAAA) -->',
      '![](https://cdn.example.com/image.png "Real")',
      ''
    ].join('\n'))
  })

  it('ignores a backslash-escaped image and replaces the real one', () => {
    const task = createImageUploadTask({ ...taskInput('loading-escaped') })
    task.status = 'ready'
    task.finalSrc = 'https://cdn.example.com/image.png'

    expect(materializePendingImageLocals(
      'tab-a',
      '\\![loading-escaped](data:image/png;base64,AAAA)\n' +
        '![loading-escaped](data:image/png;base64,AAAA "Real")\n'
    )).toBe(
      '\\![loading-escaped](data:image/png;base64,AAAA)\n' +
        '![](https://cdn.example.com/image.png "Real")\n'
    )
  })

  it('writes the remote URL when a background upload has already succeeded', () => {
    const task = createImageUploadTask({
      ...taskInput('loading-bg'),
      localSrc: '/docs/assets/hash-image.png'
    })
    task.status = 'ready'
    task.finalSrc = 'https://cdn.example.com/image.png'

    expect(materializePendingImageLocals('tab-a', '![loading-bg](data:image/png;base64,AAAA)\n'))
      .toBe('![](https://cdn.example.com/image.png)\n')
  })

  it('writes the local path when a background task was dismissed locally', () => {
    const task = createImageUploadTask({
      ...taskInput('loading-bg'),
      localSrc: '/docs/assets/hash-image.png'
    })
    task.status = 'ready-local'

    expect(materializePendingImageLocals('tab-a', '![loading-bg](data:image/png;base64,AAAA)\n'))
      .toBe('![](/docs/assets/hash-image.png)\n')
  })

  it('cancels every task for a closed tab', async() => {
    const first = createImageUploadTask(taskInput('loading-a'))
    const second = createImageUploadTask(taskInput('loading-b', 'tab-b'))

    cancelImageUploadTasksForTab('tab-a')

    expect(first.status).toBe('discarded')
    await expect(first.promise).resolves.toBe('/tmp/loading-a.png')
    expect(imageUploadTasksForTab('tab-a')).toHaveLength(0)

    cancelImageUploadTask(second)
    await expect(second.promise).resolves.toBe('/tmp/loading-b.png')
  })
})

describe('image upload local paths', () => {
  it('uses a configured image folder first', () => {
    expect(resolveFallbackImageFolder('/docs/note.md', {
      imageFolderPath: '/pictures',
      imageRelativeDirectoryName: 'assets',
      basePath: '/project',
      userDataPath: 'C:/Users/me/AppData/Folira'
    })).toBe('/pictures')
  })

  it('puts a saved document image beside the document by default', () => {
    expect(resolveFallbackImageFolder('/docs/note.md', {
      imageRelativeDirectoryName: 'assets',
      basePath: '/docs'
    })).toBe('/docs/assets')
  })

  it('puts an untitled document image into userData/images', () => {
    expect(resolveFallbackImageFolder(null, {
      userDataPath: 'C:/Users/me/AppData/Folira'
    })).toBe('C:/Users/me/AppData/Folira/images')
  })

  it('writes a File copy into the upload fallback folder', async() => {
    const ensureDir = vi.fn(async(_path: string) => undefined)
    const writeFile = vi.fn(async(_path: string, _data: Uint8Array) => undefined)
    ;(window as unknown as {
      fileUtils: { ensureDir: typeof ensureDir; writeFile: typeof writeFile }
    }).fileUtils = { ensureDir, writeFile }

    const file = new File([new Uint8Array([1, 2, 3])], 'shot image.png')
    const result = await persistLocalImageCopy('/docs/note.md', file, '/docs/assets')

    expect(ensureDir).toHaveBeenCalledWith('/docs/assets')
    expect(writeFile).toHaveBeenCalledTimes(1)
    expect(writeFile.mock.calls[0][0]).toMatch(/^\/docs\/assets\/.+shot image\.png$/)
    expect(result).toMatch(/^\/docs\/assets\/.+shot image\.png$/)
  })

  it('does not overwrite two same-named screenshots pasted in the same second', async() => {
    const writeFile = vi.fn(async(_path: string, _data: Uint8Array) => undefined)
    ;(window as unknown as {
      fileUtils: { ensureDir: () => Promise<void>; writeFile: typeof writeFile }
    }).fileUtils = { ensureDir: async() => undefined, writeFile }

    const first = new File([new Uint8Array([1, 2, 3])], 'image.png')
    const second = new File([new Uint8Array([4, 5, 6])], 'image.png')
    const firstPath = await persistLocalImageCopy('/docs/note.md', first, '/docs/assets')
    const secondPath = await persistLocalImageCopy('/docs/note.md', second, '/docs/assets')

    expect(firstPath).not.toBe(secondPath)
    expect(writeFile).toHaveBeenCalledTimes(2)
  })

  it('decodes a base64 data URL into a named image file', async() => {
    const file = dataUrlToFile(
      'data:image/png;base64,' + window.btoa(String.fromCharCode(137, 80, 78, 71)),
      'clipboard'
    )
    expect(file.name).toBe('clipboard.png')
    expect(file.type).toBe('image/png')
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([137, 80, 78, 71]))
  })
})

describe('image upload task preference snapshot', () => {
  it('keeps the uploader selected when the task started', () => {
    const live: UploadImagePreferences = { currentUploader: 'picgo', picgoCorePath: '' }
    const snapshot = uploadPreferencesSnapshot(live)

    // The settings window can switch the uploader while the upload is in
    // flight; the task must keep the uploader it started with, and so must its
    // retry, which reads `task.preferences` rather than the live store.
    live.currentUploader = 'picgoCore'
    live.picgoCorePath = '/opt/picgo'

    const task = createImageUploadTask({ ...taskInput('snapshot'), preferences: snapshot })

    expect(task.preferences).toEqual({ currentUploader: 'picgo', picgoCorePath: '' })
    expect(snapshot).not.toBe(live)
    expect(uploadPreferencesSnapshot(task.preferences)).toEqual({
      currentUploader: 'picgo',
      picgoCorePath: ''
    })
  })
})
