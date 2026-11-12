// The uploader bridge is the seam between `util/fileSystem.uploadImage` and the
// Rust PicGo commands. The renderer can hand over a local path, a File or a
// pasted data URL, while the backend accepts exactly one transport per request;
// the bridge also owns error mapping, because a rejected invoke becomes the
// message the editor shows the user. Both halves are pinned here.

import { readFileSync } from 'fs'
import { resolve } from 'path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const invoke = vi.fn()
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => invoke(...args) }))

interface EnglishLocale {
  notifications: { imageUpload: Record<string, string> }
}

const en = JSON.parse(
  readFileSync(resolve(__dirname, '../../../static/locales/en.json'), 'utf8')
) as EnglishLocale
const messages = en.notifications.imageUpload

const load = () => import('@/tauri-bridge/upload')

const picgo = { currentUploader: 'picgo', cliScript: '' }

beforeEach(() => {
  invoke.mockReset()
})

describe('normalizeUploadRequest', () => {
  it('sends a local path as path + file name', async() => {
    const { normalizeUploadRequest } = await load()

    expect(
      normalizeUploadRequest({
        pathname: '/notes/a.md',
        image: '/pics/photo.jpg',
        isPath: true,
        preferences: picgo
      })
    ).toEqual({ path: '/pics/photo.jpg', fileName: 'photo.jpg' })
  })

  it('sends a File as base64 + file name', async() => {
    const { normalizeUploadRequest } = await load()
    // `util/fileSystem.uploadImage` reads the File and forwards `{data, name}`;
    // the bridge cannot await `file.arrayBuffer()` because normalization is
    // synchronous, so this is the shape it actually receives.
    const image = { data: new Uint8Array([1, 2, 3]), name: 'pic.png' }

    const request = normalizeUploadRequest({
      pathname: '/notes/a.md',
      image,
      isPath: false,
      preferences: picgo
    }) as { base64: string; fileName: string }

    expect(request.fileName).toBe('pic.png')
    expect(request.base64).toBe('AQID')
    expect(Object.keys(request).sort()).toEqual(['base64', 'fileName'])
    // Decoding proves the transport is real base64, not the byte string itself.
    expect(atob(request.base64)).toBe('\u0001\u0002\u0003')
  })

  it('accepts the byte shapes a bridge serialization can produce', async() => {
    const { normalizeUploadRequest } = await load()
    const request = { isPath: false, preferences: picgo }

    for (const data of [
      new Uint8Array([1, 2, 3]).buffer,
      [1, 2, 3],
      { type: 'Buffer', data: [1, 2, 3] }
    ]) {
      expect(
        normalizeUploadRequest({ ...request, image: { data, name: 'pic.png' } })
      ).toEqual({ base64: 'AQID', fileName: 'pic.png' })
    }
  })

  it('sends a pasted data URL as dataUrl with a derived name', async() => {
    const { normalizeUploadRequest } = await load()
    const dataUrl = 'data:image/png;base64,iVBORw0KGgo='

    expect(
      normalizeUploadRequest({ image: dataUrl, isPath: false, preferences: picgo })
    ).toEqual({ dataUrl, fileName: 'image.png' })

    expect(
      normalizeUploadRequest({
        image: 'data:image/jpeg;base64,AAAA',
        isPath: false,
        preferences: picgo
      })
    ).toEqual({ dataUrl: 'data:image/jpeg;base64,AAAA', fileName: 'image.jpg' })
  })

  it('refuses the CLI-script uploader with a localized reason', async() => {
    const { normalizeUploadRequest } = await load()

    expect(() =>
      normalizeUploadRequest({
        image: '/pics/a.png',
        isPath: true,
        preferences: { currentUploader: 'cliScript' }
      })
    ).toThrow(messages.unsupported)
  })
})

describe('uploadErrorMessage', () => {
  it('maps every backend code to its locale key', async() => {
    const { uploadErrorMessage } = await load()
    const codes = [
      'notRunning',
      'timeout',
      'httpStatus',
      'rejected',
      'invalidResponse',
      'invalidUrl',
      'authRequired',
      'unsupportedSource',
      'writeFailed'
    ] as const

    for (const code of codes) {
      expect(uploadErrorMessage({ code }), code).toBe(messages[code])
    }
  })

  it('keeps the provider detail after the localized reason', async() => {
    const { uploadErrorMessage } = await load()

    expect(uploadErrorMessage({ code: 'rejected', detail: 'blocked by host' })).toBe(
      `${messages.rejected}: blocked by host`
    )
    expect(uploadErrorMessage({ code: 'httpStatus', detail: '503' })).toBe(
      `${messages.httpStatus}: 503`
    )
  })

  it('uses the dedicated sign-in message for an auth failure', async() => {
    const { uploadErrorMessage } = await load()

    // The Rust HTTP layer reports 401/403 as `authRequired`, not as
    // `httpStatus` with a 401 detail.
    expect(uploadErrorMessage({ code: 'authRequired', detail: '401' })).toBe(
      `${messages.authRequired}: 401`
    )
    expect(uploadErrorMessage({ code: 'authRequired' })).toBe(messages.authRequired)
    // Other statuses stay generic HTTP failures.
    expect(uploadErrorMessage({ code: 'httpStatus', detail: '503' })).toBe(
      `${messages.httpStatus}: 503`
    )
  })

  it('falls back to the generic message for unknown codes and bare failures', async() => {
    const { uploadErrorMessage } = await load()

    expect(uploadErrorMessage({ code: 'mystery' })).toBe(messages.generic)
    expect(uploadErrorMessage({ code: 'mystery', detail: 'why' })).toBe(`${messages.generic}: why`)
    expect(uploadErrorMessage(new Error('boom'))).toBe(`${messages.generic}: boom`)
    expect(uploadErrorMessage('plain rejection')).toBe(`${messages.generic}: plain rejection`)
    expect(uploadErrorMessage(null)).toBe(messages.generic)
  })
})

describe('invoke-backed uploader', () => {
  it('reports PicGo status through picgo_status', async() => {
    invoke.mockResolvedValueOnce({ running: true, port: 36677 })
    const { picgoStatus } = await load()

    await expect(picgoStatus()).resolves.toEqual({ running: true, port: 36677 })
    expect(invoke).toHaveBeenCalledWith('picgo_status', undefined)
  })

  it('uploads through picgo_upload with the normalized request', async() => {
    invoke.mockResolvedValueOnce('https://cdn.example/pic.png')
    const { uploadImage } = await load()

    const url = await uploadImage({
      pathname: '/notes/a.md',
      image: '/pics/pic.png',
      isPath: true,
      preferences: picgo
    })

    expect(url).toBe('https://cdn.example/pic.png')
    expect(invoke).toHaveBeenCalledWith('picgo_upload', {
      request: { path: '/pics/pic.png', fileName: 'pic.png' }
    })
  })

  it('returns the URL from picgo_test_upload', async() => {
    invoke.mockResolvedValueOnce('https://cdn.example/test.png')
    const { picgoTestUpload } = await load()

    await expect(picgoTestUpload()).resolves.toBe('https://cdn.example/test.png')
    expect(invoke).toHaveBeenCalledWith('picgo_test_upload', undefined)
  })

  it('localizes a rejected invoke instead of leaking the raw object', async() => {
    invoke.mockRejectedValueOnce({ code: 'authRequired', detail: 'Unauthorized' })
    const { picgoTestUpload } = await load()

    await expect(picgoTestUpload()).rejects.toThrow(messages.authRequired)
  })

  it('does not invoke anything for an unsupported uploader', async() => {
    const { uploadImage } = await load()

    await expect(
      uploadImage({ image: '/pics/a.png', isPath: true, preferences: { currentUploader: 'cliScript' } })
    ).rejects.toThrow(messages.unsupported)
    expect(invoke).not.toHaveBeenCalled()
  })
})
