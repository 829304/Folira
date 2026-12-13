// What actually reaches disk when a document is saved.
//
// Every case here is one where being wrong corrupts a file rather than failing:
// a line ending silently rewritten, a byte-order mark dropped or doubled, or a
// GBK document re-encoded as UTF-8 because the save path assumed everything was
// UTF-8 anyway.

import { describe, it, expect, beforeEach, vi } from 'vitest'

const invoke = vi.fn()
let savePath: string | null = null

vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => invoke(...args) }))

const UTF8 = { encoding: 'utf8', isBom: false }

const load = async() => {
  vi.resetModules()
  const save = await import('../../../src/renderer/src/tauri-bridge/save')
  const bus = (await import('../../../src/renderer/src/bus')).default
  return { ...save, bus }
}

/** The bytes handed to `write_file`, decoded back for readable assertions. */
const written = (): { path: string; bytes: number[] } => {
  const call = invoke.mock.calls.find(([command]) => command === 'write_file')
  if (!call) throw new Error('nothing was written')
  const { path, data } = call[1] as { path: string; data: number[] }
  return { path, bytes: data }
}

const asText = (bytes: number[]): string => new TextDecoder().decode(new Uint8Array(bytes))

describe('saving a document', () => {
  beforeEach(() => {
    invoke.mockReset()
    savePath = null
    invoke.mockImplementation((command: string) => command === 'pick_save_path'
      ? Promise.resolve(savePath)
      : command === 'stat'
        ? Promise.resolve({ mtimeMs: 1, size: 10 })
        : Promise.resolve(undefined))
  })

  it('writes an already-saved document straight back', async() => {
    const { saveDocument } = await load()
    const dispatch = vi.fn()

    const result = await saveDocument(
      {
        id: 't1',
        filename: 'notes.md',
        pathname: '/docs/notes.md',
        markdown: 'hello',
        options: { encoding: UTF8, lineEnding: 'lf' }
      },
      dispatch
    )

    expect(invoke, 'an existing path needs no dialog').not.toHaveBeenCalledWith('pick_save_path', expect.anything())
    expect(written().path).toBe('/docs/notes.md')
    expect(asText(written().bytes)).toBe('hello')
    expect(dispatch).toHaveBeenCalledWith('mt::tab-saved', ['t1'])
    expect(result).toBe('/docs/notes.md')
  })

  it('converts line endings only when the document asks', async() => {
    const { saveDocument } = await load()
    const document = {
      id: 't1',
      filename: 'notes.md',
      pathname: '/docs/notes.md',
      markdown: 'a\nb\n'
    }

    await saveDocument(
      { ...document, options: { encoding: UTF8, lineEnding: 'crlf', adjustLineEndingOnSave: true } },
      vi.fn()
    )
    expect(asText(written().bytes)).toBe('a\r\nb\r\n')

    invoke.mockClear()
    await saveDocument(
      { ...document, options: { encoding: UTF8, lineEnding: 'crlf', adjustLineEndingOnSave: false } },
      vi.fn()
    )
    expect(asText(written().bytes), 'left alone without the flag').toBe('a\nb\n')
  })

  it('writes a byte-order mark when the document had one', async() => {
    const { saveDocument } = await load()

    await saveDocument(
      {
        id: 't1',
        filename: 'notes.md',
        pathname: '/docs/notes.md',
        markdown: 'hi',
        options: { encoding: { encoding: 'utf8', isBom: true }, lineEnding: 'lf' }
      },
      vi.fn()
    )

    expect(written().bytes.slice(0, 3)).toEqual([0xef, 0xbb, 0xbf])
    expect(asText(written().bytes.slice(3))).toBe('hi')
  })

  it('asks before converting a non-UTF-8 document and then overwrites in UTF-8', async() => {
    const { saveDocument, ENCODING_CONVERSION_ASK_EVENT, bus } = await load()
    const dispatch = vi.fn()
    let request: { respond: (choice: string) => void; sourceLabel: string; targetLabel: string; allowOverwrite: boolean } | null = null
    bus.on(ENCODING_CONVERSION_ASK_EVENT, (payload) => {
      request = payload as typeof request
    })

    const saving = saveDocument(
      {
        id: 't1',
        filename: 'legacy.md',
        pathname: '/docs/legacy.md',
        markdown: '中文😀',
        options: { encoding: { encoding: 'gbk', isBom: false }, lineEnding: 'lf' }
      },
      dispatch
    )

    await vi.waitFor(() => expect(request).not.toBeNull())
    expect(invoke.mock.calls.some(([command]) => command === 'write_file')).toBe(false)
    expect(request!.sourceLabel).toBe('Simplified Chinese (GBK)')
    expect(request!.targetLabel).toBe('UTF-8')
    expect(request!.allowOverwrite).toBe(true)
    request!.respond('overwrite')

    await expect(saving).resolves.toBe('/docs/legacy.md')
    expect(asText(written().bytes)).toBe('中文😀')
    expect(written().bytes.slice(0, 3)).not.toEqual([0xef, 0xbb, 0xbf])
    expect(dispatch.mock.calls).toEqual([
      ['mt::tab-saved', ['t1', { encoding: 'utf8', isBom: false }]]
    ])
  })

  it('writes a converted legacy document to a new path without touching the original', async() => {
    const { saveDocument, ENCODING_CONVERSION_ASK_EVENT, bus } = await load()
    const dispatch = vi.fn()
    savePath = '/docs/converted.md'
    let request: { respond: (choice: string) => void } | null = null
    bus.on(ENCODING_CONVERSION_ASK_EVENT, (payload) => {
      request = payload as typeof request
    })

    const saving = saveDocument(
      {
        id: 't1',
        filename: 'legacy.md',
        pathname: '/docs/legacy.md',
        markdown: '中文',
        options: { encoding: { encoding: 'big5', isBom: false }, lineEnding: 'lf' }
      },
      dispatch
    )

    await vi.waitFor(() => expect(request).not.toBeNull())
    request!.respond('saveAs')
    await expect(saving).resolves.toBe('/docs/converted.md')

    expect(written().path).toBe('/docs/converted.md')
    expect(asText(written().bytes)).toBe('中文')
    expect(invoke.mock.calls.some(([command, args]) => command === 'write_file' && args.path === '/docs/legacy.md')).toBe(false)
    expect(dispatch).toHaveBeenCalledWith('mt::set-pathname', [
      {
        id: 't1',
        pathname: '/docs/converted.md',
        filename: 'converted.md',
        encoding: { encoding: 'utf8', isBom: false }
      }
    ])
  })

  it('leaves a legacy document untouched when conversion is cancelled', async() => {
    const { saveDocument, ENCODING_CONVERSION_ASK_EVENT, bus } = await load()
    const dispatch = vi.fn()
    bus.on(ENCODING_CONVERSION_ASK_EVENT, (payload) => {
      ;(payload as { respond: (choice: string) => void }).respond('cancel')
    })

    const result = await saveDocument(
      {
        id: 't1',
        filename: 'legacy.md',
        pathname: '/docs/legacy.md',
        markdown: '中文',
        options: { encoding: { encoding: 'gbk', isBom: false }, lineEnding: 'lf' }
      },
      dispatch
    )

    expect(result).toBeNull()
    expect(invoke.mock.calls.some(([command]) => command === 'write_file')).toBe(false)
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('does not offer to overwrite the original when saving as', async() => {
    const { saveDocument, ENCODING_CONVERSION_ASK_EVENT, bus } = await load()
    let request: { allowOverwrite: boolean; respond: (choice: string) => void } | null = null
    savePath = '/docs/legacy-copy.md'
    bus.on(ENCODING_CONVERSION_ASK_EVENT, (payload) => {
      request = payload as typeof request
    })

    const saving = saveDocument(
      {
        id: 't1',
        filename: 'legacy.md',
        pathname: '/docs/legacy.md',
        markdown: '中文',
        options: { encoding: { encoding: 'gbk', isBom: false }, lineEnding: 'lf' }
      },
      vi.fn(),
      true
    )

    await vi.waitFor(() => expect(request).not.toBeNull())
    expect(request!.allowOverwrite).toBe(false)
    request!.respond('saveAs')
    await expect(saving).resolves.toBe('/docs/legacy-copy.md')
    expect(written().path).toBe('/docs/legacy-copy.md')
  })

  it('keeps the old encoding after a conversion write fails', async() => {
    const { saveDocument, ENCODING_CONVERSION_ASK_EVENT, bus } = await load()
    const dispatch = vi.fn()
    invoke.mockImplementation((command: string) => command === 'stat'
      ? Promise.resolve({ mtimeMs: 1, size: 10 })
      : command === 'write_file'
        ? Promise.reject(new Error('disk full'))
        : Promise.resolve())
    bus.on(ENCODING_CONVERSION_ASK_EVENT, (payload) => {
      ;(payload as { respond: (choice: string) => void }).respond('overwrite')
    })

    const result = await saveDocument(
      {
        id: 't1',
        filename: 'legacy.md',
        pathname: '/docs/legacy.md',
        markdown: '中文',
        options: { encoding: { encoding: 'gbk', isBom: false }, lineEnding: 'lf' }
      },
      dispatch
    )

    expect(result).toBeNull()
    expect(dispatch.mock.calls).toEqual([['mt::tab-save-failure', ['t1', 'disk full']]])
  })

  it('does not acknowledge a revision that became stale during the conversion prompt', async() => {
    const { saveDocument, noteDocumentRevision, ENCODING_CONVERSION_ASK_EVENT, bus } = await load()
    const dispatch = vi.fn()
    noteDocumentRevision('t1', 1)
    let request: { respond: (choice: string) => void } | null = null
    bus.on(ENCODING_CONVERSION_ASK_EVENT, (payload) => { request = payload as typeof request })

    const saving = saveDocument({
      id: 't1',
      filename: 'legacy.md',
      pathname: '/docs/legacy.md',
      markdown: 'old',
      options: { encoding: { encoding: 'gbk', isBom: false }, lineEnding: 'lf', revision: 1 }
    }, dispatch)
    await vi.waitFor(() => expect(request).not.toBeNull())
    noteDocumentRevision('t1', 2)
    request!.respond('overwrite')

    await expect(saving).resolves.toBeNull()
    expect(invoke.mock.calls.some(([command]) => command === 'write_file')).toBe(false)
    expect(dispatch.mock.calls[0][0]).toBe('mt::tab-save-failure')
  })

  it('rejects a queued save whose path or encoding state changed', async() => {
    const { saveDocument, noteDocumentStateRevision } = await load()
    const dispatch = vi.fn()
    noteDocumentStateRevision('t1', 2)

    await expect(saveDocument({
      id: 't1',
      filename: 'legacy.md',
      pathname: '/docs/legacy.md',
      markdown: 'old',
      options: {
        encoding: { encoding: 'gbk', isBom: false },
        lineEnding: 'lf',
        revision: 1,
        stateRevision: 1
      }
    }, dispatch)).resolves.toBeNull()

    expect(invoke.mock.calls.some(([command]) => command === 'write_file')).toBe(false)
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('does not acknowledge a revision that changed while the converted bytes were being written', async() => {
    const { saveDocument, noteDocumentRevision, ENCODING_CONVERSION_ASK_EVENT, bus } = await load()
    const write = pendingWrite()
    const dispatch = vi.fn()
    noteDocumentRevision('t1', 1)
    invoke.mockImplementation((command: string) => command === 'stat'
      ? Promise.resolve({ mtimeMs: 1, size: 10 })
      : command === 'write_file' ? write.promise : Promise.resolve(undefined))
    bus.on(ENCODING_CONVERSION_ASK_EVENT, (payload) => {
      ;(payload as { respond: (choice: string) => void }).respond('overwrite')
    })

    const saving = saveDocument({
      id: 't1',
      filename: 'legacy.md',
      pathname: '/docs/legacy.md',
      markdown: 'old',
      options: { encoding: { encoding: 'gbk', isBom: false }, lineEnding: 'lf', revision: 1, historyId: 42 }
    }, dispatch)
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('write_file', expect.anything()))
    noteDocumentRevision('t1', 2)
    write.resolve()

    await expect(saving).resolves.toBeNull()
    expect(dispatch.mock.calls).toEqual([
      ['mt::tab-saved', ['t1', { encoding: 'utf8', isBom: false }, false, 42]]
    ])
  })

  it('reports the written history point when a UTF-8 overwrite becomes stale', async() => {
    const { saveDocument, noteDocumentRevision } = await load()
    const write = pendingWrite()
    const dispatch = vi.fn()
    noteDocumentRevision('t1', 1)
    invoke.mockImplementation((command: string) => command === 'write_file'
      ? write.promise
      : Promise.resolve(undefined))

    const saving = saveDocument({
      id: 't1',
      filename: 'a.md',
      pathname: '/docs/a.md',
      markdown: 'B',
      options: {
        encoding: { encoding: 'utf8', isBom: false },
        lineEnding: 'lf',
        revision: 1,
        historyId: 7
      }
    }, dispatch)
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('write_file', expect.anything()))
    noteDocumentRevision('t1', 2)
    write.resolve()

    await expect(saving).resolves.toBeNull()
    expect(dispatch.mock.calls).toEqual([
      ['mt::tab-saved', ['t1', undefined, false, 7]]
    ])
  })

  it('moves a Save As tab to the written path while keeping later edits dirty', async() => {
    const { saveDocument, noteDocumentRevision, ENCODING_CONVERSION_ASK_EVENT, bus } = await load()
    const write = pendingWrite()
    const dispatch = vi.fn()
    savePath = '/docs/new.md'
    noteDocumentRevision('t1', 1)
    invoke.mockImplementation((command: string) => command === 'pick_save_path'
      ? Promise.resolve(savePath)
      : command === 'stat'
        ? Promise.resolve({ mtimeMs: 1, size: 10 })
        : command === 'write_file' ? write.promise : Promise.resolve(undefined))
    bus.on(ENCODING_CONVERSION_ASK_EVENT, (payload) => {
      ;(payload as { respond: (choice: string) => void }).respond('saveAs')
    })

    const saving = saveDocument({
      id: 't1',
      filename: 'legacy.md',
      pathname: '/docs/legacy.md',
      markdown: 'old',
      options: { encoding: { encoding: 'gbk', isBom: false }, lineEnding: 'lf', revision: 1, historyId: 42 }
    }, dispatch)
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('write_file', expect.anything()))
    noteDocumentRevision('t1', 2)
    write.resolve()

    await expect(saving).resolves.toBeNull()
    expect(dispatch).toHaveBeenCalledWith('mt::set-pathname', [{
      id: 't1',
      pathname: '/docs/new.md',
      filename: 'new.md',
      encoding: { encoding: 'utf8', isBom: false },
      isSaved: false,
      historyId: 42
    }])
  })

  it('refuses to overwrite a source file that changed while the conversion prompt was open', async() => {
    const { saveDocument, ENCODING_CONVERSION_ASK_EVENT, bus } = await load()
    const dispatch = vi.fn()
    let statCalls = 0
    invoke.mockImplementation((command: string) => {
      if (command === 'stat') {
        statCalls += 1
        return Promise.resolve(statCalls === 1 ? { mtimeMs: 1, size: 10 } : { mtimeMs: 2, size: 11 })
      }
      return Promise.resolve(undefined)
    })
    bus.on(ENCODING_CONVERSION_ASK_EVENT, (payload) => {
      ;(payload as { respond: (choice: string) => void }).respond('overwrite')
    })

    await expect(saveDocument({
      id: 't1',
      filename: 'legacy.md',
      pathname: '/docs/legacy.md',
      markdown: 'old',
      options: { encoding: { encoding: 'gbk', isBom: false }, lineEnding: 'lf', revision: 0 }
    }, dispatch)).resolves.toBeNull()

    expect(statCalls).toBe(2)
    expect(invoke.mock.calls.some(([command]) => command === 'write_file')).toBe(false)
    expect(dispatch.mock.calls[0][0]).toBe('mt::tab-save-failure')
  })

  it('hands an external source change to the existing conflict flow', async() => {
    const { saveDocument, ENCODING_CONVERSION_ASK_EVENT, bus } = await load()
    const dispatch = vi.fn()
    let statCalls = 0
    invoke.mockImplementation((command: string) => {
      if (command === 'stat') {
        statCalls += 1
        return Promise.resolve(statCalls === 1 ? { mtimeMs: 1, size: 10 } : { mtimeMs: 2, size: 11 })
      }
      if (command === 'read_markdown_file') {
        return Promise.resolve({
          markdown: 'external content',
          filename: 'legacy.md',
          pathname: '/docs/legacy.md',
          encoding: { encoding: 'gbk', isBom: false },
          lineEnding: 'lf',
          adjustLineEndingOnSave: false,
          trimTrailingNewline: 0,
          isMixedLineEndings: false
        })
      }
      return Promise.resolve(undefined)
    })
    bus.on(ENCODING_CONVERSION_ASK_EVENT, (payload) => {
      ;(payload as { respond: (choice: string) => void }).respond('overwrite')
    })

    await expect(saveDocument({
      id: 't1',
      filename: 'legacy.md',
      pathname: '/docs/legacy.md',
      markdown: 'old',
      options: { encoding: { encoding: 'gbk', isBom: false }, lineEnding: 'lf', revision: 0 }
    }, dispatch)).resolves.toBeNull()

    expect(dispatch.mock.calls[0][0]).toBe('mt::update-file')
    expect(dispatch.mock.calls[0][1][0]).toMatchObject({ type: 'change', change: { pathname: '/docs/legacy.md' } })
    expect(invoke.mock.calls.some(([command]) => command === 'write_file')).toBe(false)
  })

  it('refuses conversion when the source version cannot be read', async() => {
    const { saveDocument, ENCODING_CONVERSION_ASK_EVENT, bus } = await load()
    const dispatch = vi.fn()
    invoke.mockImplementation((command: string) => {
      if (command === 'stat') return Promise.reject(new Error('network path unavailable'))
      return Promise.resolve(undefined)
    })
    bus.on(ENCODING_CONVERSION_ASK_EVENT, (payload) => {
      ;(payload as { respond: (choice: string) => void }).respond('overwrite')
    })

    await expect(saveDocument({
      id: 't1',
      filename: 'legacy.md',
      pathname: '/docs/legacy.md',
      markdown: 'old',
      options: { encoding: { encoding: 'gbk', isBom: false }, lineEnding: 'lf', revision: 0 }
    }, dispatch)).resolves.toBeNull()

    expect(invoke.mock.calls.some(([command]) => command === 'write_file')).toBe(false)
    expect(dispatch.mock.calls[0][0]).toBe('mt::tab-save-failure')
  })

  it('rejects Save As when the chosen path is the source file', async() => {
    const { saveDocument, ENCODING_CONVERSION_ASK_EVENT, bus } = await load()
    const dispatch = vi.fn()
    savePath = '/docs/legacy.md'
    bus.on(ENCODING_CONVERSION_ASK_EVENT, (payload) => {
      ;(payload as { respond: (choice: string) => void }).respond('saveAs')
    })

    await expect(saveDocument({
      id: 't1',
      filename: 'legacy.md',
      pathname: '/docs/legacy.md',
      markdown: 'old',
      options: { encoding: { encoding: 'gbk', isBom: false }, lineEnding: 'lf', revision: 0 }
    }, dispatch, true)).resolves.toBeNull()

    expect(invoke.mock.calls.some(([command]) => command === 'write_file')).toBe(false)
    expect(dispatch.mock.calls[0][0]).toBe('mt::tab-save-failure')
  })

  it('writes the live tab Markdown and its save point after the dialog', async() => {
    const { saveDocument } = await load()
    const dispatch = vi.fn()
    savePath = '/docs/new.md'
    const getter = window as unknown as {
      __FOLIRA_GET_TAB_SAVE_SNAPSHOT__?: (id: string) => {
        markdown: string
        options: typeof UTF8 & { lineEnding: 'lf'; revision: number; stateRevision: number; historyId: number }
      } | null
    }
    getter.__FOLIRA_GET_TAB_SAVE_SNAPSHOT__ = (id: string) =>
      id === 't1'
        ? {
          markdown: '![done](https://cdn.example.com/image.png)\n',
          options: { ...UTF8, lineEnding: 'lf', revision: 0, stateRevision: 0, historyId: 42 }
        }
        : null

    await saveDocument(
      { id: 't1', filename: 'old.md', pathname: '/docs/old.md', markdown: '![loading](data:image/png;base64,AAAA)\n' },
      dispatch,
      true
    )

    expect(asText(written().bytes)).toBe('![done](https://cdn.example.com/image.png)\n')
    expect(dispatch).toHaveBeenCalledWith('mt::set-pathname', [
      expect.objectContaining({ historyId: 42 })
    ])
    delete getter.__FOLIRA_GET_TAB_SAVE_SNAPSHOT__
  })

  it('accepts the upload revision bump that happens while Save As is open', async() => {
    const { saveDocument, noteDocumentRevision, noteDocumentStateRevision } = await load()
    const dispatch = vi.fn()
    noteDocumentStateRevision('t1', 0)
    noteDocumentRevision('t1', 0)
    savePath = '/docs/new.md'
    const getter = window as unknown as {
      __FOLIRA_GET_TAB_SAVE_SNAPSHOT__?: (id: string) => {
        markdown: string
        options: typeof UTF8 & { lineEnding: 'lf'; revision: number; stateRevision: number; historyId: number }
      } | null
    }
    getter.__FOLIRA_GET_TAB_SAVE_SNAPSHOT__ = (id: string) => {
      noteDocumentStateRevision(id, 1)
      noteDocumentRevision(id, 2)
      return {
        markdown: '![done](https://cdn.example.com/image.png)\n',
        options: { ...UTF8, lineEnding: 'lf', revision: 2, stateRevision: 1, historyId: 7 }
      }
    }

    await saveDocument(
      {
        id: 't1',
        filename: 'old.md',
        pathname: '/docs/old.md',
        markdown: '![loading](data:image/png;base64,AAAA)\n',
        options: { revision: 0, stateRevision: 0 }
      },
      dispatch,
      true
    )

    expect(asText(written().bytes)).toBe('![done](https://cdn.example.com/image.png)\n')
    expect(dispatch.mock.calls).not.toContainEqual(['mt::tab-save-failure', expect.anything()])
    expect(dispatch).toHaveBeenCalledWith('mt::set-pathname', [
      expect.objectContaining({ historyId: 7 })
    ])
    delete getter.__FOLIRA_GET_TAB_SAVE_SNAPSHOT__
  })

  it('adopts the copied image only when Save As successfully writes the document', async() => {
    const { saveDocument } = await load()
    const { createImageUploadTask, clearImageUploadTasks } = await import('@/services/imageUploadTasks')
    const path = (await import('pathe')).default
    const localSrc = '/old/assets/photo.png'
    const file = { id: 'image-tab', filename: 'old.md', pathname: '/old/old.md', markdown: '![loading-1](assets/photo.png)' }
    const task = createImageUploadTask({
      taskId: 'loading-1',
      targetId: 'loading-1',
      tabId: file.id,
      alt: 'photo',
      title: '',
      localSrc,
      localMarkdownSrc: 'assets/photo.png',
      localImage: localSrc,
      docPathname: file.pathname,
      preferences: { currentUploader: 'picgo' }
    })
    vi.stubGlobal('path', path)
    vi.stubGlobal('fileUtils', {
      pathExists: async() => true,
      ensureDir: async() => undefined,
      copyImageAttachment: async() => '/new/assets/digest.png'
    })
    try {
      const dispatch = vi.fn()
      await expect(saveDocument(file, dispatch, true)).resolves.toBeNull()
      expect(task.localSrc).toBe(localSrc)
      savePath = '/new/new.md'
      invoke.mockResolvedValueOnce(savePath).mockRejectedValueOnce(new Error('write failed'))
      await expect(saveDocument(file, dispatch, true)).resolves.toBeNull()
      expect(task.localSrc).toBe(localSrc)
      expect(task.docPathname).toBe(file.pathname)
      await expect(saveDocument(file, dispatch, true)).resolves.toBe(savePath)
      expect(task.localSrc).toBe('/new/assets/digest.png')
      expect(task.localMarkdownSrc).toBe('assets/digest.png')
      expect(task.docPathname).toBe(savePath)
    } finally {
      vi.unstubAllGlobals()
      clearImageUploadTasks()
    }
  })

  it('adopts the path chosen for an untitled document', async() => {
    const { saveDocument } = await load()
    const dispatch = vi.fn()
    savePath = '/docs/chosen.md'

    await saveDocument({ id: 't1', filename: 'Untitled', markdown: '# Title\n' }, dispatch)

    expect(written().path).toBe('/docs/chosen.md')
    expect(dispatch).toHaveBeenCalledWith('mt::set-pathname', [
      { id: 't1', pathname: '/docs/chosen.md', filename: 'chosen.md' }
    ])
  })

  it('suggests the first heading as the filename', async() => {
    const { saveDocument } = await load()
    savePath = null

    await saveDocument({ id: 't1', filename: 'Untitled', markdown: '## Sub\n# Main\n' }, vi.fn())

    // The top-level heading wins over the earlier but deeper one.
    expect(invoke).toHaveBeenCalledWith('pick_save_path', { defaultPath: 'Main.md' })
  })

  it('appends .md when the chosen name has no extension', async() => {
    const { saveDocument } = await load()
    savePath = '/docs/no-extension'

    await saveDocument({ id: 't1', filename: 'Untitled', markdown: 'x' }, vi.fn())

    expect(written().path).toBe('/docs/no-extension.md')
  })

  it('says nothing when the save dialog is dismissed', async() => {
    const { saveDocument } = await load()
    const dispatch = vi.fn()
    savePath = null

    const result = await saveDocument({ id: 't1', filename: 'Untitled', markdown: 'x' }, dispatch)

    expect(invoke.mock.calls.some(([command]) => command === 'write_file')).toBe(false)
    // Cancelling is not a failure; a notification here would be noise.
    expect(dispatch).not.toHaveBeenCalled()
    expect(result).toBeNull()
  })
})

// Resolve writes explicitly: these contracts must not depend on timer speed.
const pendingWrite = () => {
  let resolve!: () => void
  let reject!: (error: Error) => void
  const promise = new Promise<void>((_resolve, _reject) => { resolve = _resolve; reject = _reject })
  return { promise, resolve, reject }
}

describe('save completion boundaries', () => {
  beforeEach(() => {
    invoke.mockReset()
    savePath = null
    invoke.mockImplementation((command: string) => command === 'pick_save_path'
      ? Promise.resolve(savePath)
      : command === 'stat'
        ? Promise.resolve({ mtimeMs: 1, size: 10 })
        : Promise.resolve(undefined))
  })

  it('does not acknowledge an existing file until its write completes', async() => {
    const { saveDocument } = await load()
    const write = pendingWrite()
    invoke.mockImplementation((command: string) => command === 'write_file' ? write.promise : Promise.resolve())
    const dispatch = vi.fn()
    const saving = saveDocument({ id: 'a', filename: 'a.md', pathname: '/docs/a.md', markdown: 'A' }, dispatch)
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('write_file', expect.anything()))

    expect(written().path).toBe('/docs/a.md')
    expect(dispatch).not.toHaveBeenCalled()
    write.resolve()
    await expect(saving).resolves.toBe('/docs/a.md')
    expect(dispatch.mock.calls).toEqual([['mt::tab-saved', ['a']]])
  })

  it('reports a delayed write failure without emitting a saved event', async() => {
    const { saveDocument } = await load()
    const write = pendingWrite()
    invoke.mockImplementation((command: string) => command === 'write_file' ? write.promise : Promise.resolve())
    const dispatch = vi.fn()
    const saving = saveDocument({ id: 'a', filename: 'a.md', pathname: '/docs/a.md', markdown: 'A' }, dispatch)

    expect(dispatch).not.toHaveBeenCalled()
    write.reject(new Error('disk full'))
    await expect(saving).resolves.toBeNull()
    expect(dispatch.mock.calls).toEqual([['mt::tab-save-failure', ['a', 'disk full']]])
  })

  it('keeps the original identity when save-as fails after choosing a new path', async() => {
    const { saveDocument } = await load()
    savePath = '/docs/new.md'
    invoke.mockImplementation((command: string) => command === 'pick_save_path'
      ? Promise.resolve(savePath)
      : command === 'write_file'
        ? Promise.reject(new Error('permission denied'))
        : Promise.resolve())
    const dispatch = vi.fn()
    const file = { id: 'a', filename: 'old.md', pathname: '/docs/old.md', markdown: 'A' }

    await expect(saveDocument(file, dispatch, true)).resolves.toBeNull()
    expect(written().path).toBe('/docs/new.md')
    expect(file.pathname).toBe('/docs/old.md')
    expect(dispatch.mock.calls).toEqual([['mt::tab-save-failure', ['a', 'permission denied']]])
  })

  it('preserves Unicode text and normalizes mixed line endings without doubling CR', async() => {
    const { saveDocument } = await load()
    await saveDocument({
      id: 'a',
      filename: 'a.md',
      pathname: '/docs/a.md',
      markdown: '中文😀\r\ne\u0301\n末行',
      options: { encoding: UTF8, lineEnding: 'crlf', adjustLineEndingOnSave: true }
    }, vi.fn())

    expect(asText(written().bytes)).toBe('中文😀\r\ne\u0301\r\n末行')
  })
})
