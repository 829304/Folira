// The image uploader crosses three boundaries: `util/fileSystem.uploadImage`
// builds a renderer-side payload, the Rust command accepts one transport per
// request (a path, a data URL or base64 bytes), and a failure has to reach the
// editor as a localized message rather than a raw backend object. Normalization
// and error mapping live here, outside the bridge installer, so both the
// installer and the unit tests can use them without booting the whole renderer.

import { invoke } from '@tauri-apps/api/core'
import pathe from 'pathe'
import { t } from '@/i18n'

export interface UploadPreferences {
  currentUploader: string
  cliScript?: string
}

interface RendererUploadRequest {
  pathname?: string
  image?: unknown
  isPath?: boolean
  preferences?: UploadPreferences
}

export interface PicgoUploadRequestPath {
  path: string
  fileName: string
}

export interface PicgoUploadRequestDataUrl {
  dataUrl: string
  fileName: string
}

export interface PicgoUploadRequestBase64 {
  base64: string
  fileName: string
}

export type PicgoUploadRequest =
  | PicgoUploadRequestPath
  | PicgoUploadRequestDataUrl
  | PicgoUploadRequestBase64

export interface PicgoStatus {
  running: boolean
  port: number
}

/** The port PicGo's local HTTP server listens on when its settings were not changed. */
export const PICGO_DEFAULT_PORT = 36677

const KNOWN_ERROR_CODES = [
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

type KnownErrorCode = (typeof KNOWN_ERROR_CODES)[number]

const isKnownErrorCode = (code: string): code is KnownErrorCode =>
  (KNOWN_ERROR_CODES as readonly string[]).includes(code)

const MIME_EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/svg+xml': 'svg',
  'image/tiff': 'tif',
  'image/x-icon': 'ico'
}

const extensionOfMime = (mime: string): string => {
  const known = MIME_EXTENSIONS[mime]
  if (known) return known
  const subtype = mime.split('/')[1] ?? ''
  return subtype.split('+')[0] || 'png'
}

const fileNameFromDataUrl = (dataUrl: string): string => {
  const mime = /^data:([^;,]+)/i.exec(dataUrl)?.[1]?.toLowerCase() ?? 'image/png'
  return `image.${extensionOfMime(mime)}`
}

const toBytes = (data: unknown): Uint8Array | null => {
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  }
  if (Array.isArray(data)) return Uint8Array.from(data)
  // A structured-clone of a bridge value can arrive as `{type: 'Buffer', data}`;
  // accepting it here keeps the image from being rejected as empty bytes.
  if (data && typeof data === 'object') {
    const wrapped = (data as { data?: unknown }).data
    if (wrapped instanceof Uint8Array) return wrapped
    if (wrapped instanceof ArrayBuffer) return new Uint8Array(wrapped)
    if (Array.isArray(wrapped)) return Uint8Array.from(wrapped)
  }
  return null
}

export const bytesToBase64 = (bytes: Uint8Array): string => {
  // Chunked because spreading a multi-megabyte image into `String.fromCharCode`
  // exceeds the argument limit; PicGo uploads camera-sized files regularly.
  const chunkSize = 0x8000
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...Array.from(bytes.subarray(offset, offset + chunkSize)))
  }
  return btoa(binary)
}

/**
 * Turn the renderer's `{pathname, image, isPath, preferences}` payload into the
 * one transport the Tauri command takes.
 *
 * `image` is a path string, a data URL string or a File (from `util/fileSystem`,
 * which forwards File bytes as a Uint8Array). Anything else would be sent as a
 * shape the Rust side cannot read, so it is rejected here with a message the
 * editor can show.
 */
export const normalizeUploadRequest = (request: unknown): PicgoUploadRequest => {
  if (!request || typeof request !== 'object') {
    throw new Error(t('notifications.imageUpload.generic'))
  }
  const input = request as RendererUploadRequest
  if (input.preferences?.currentUploader !== 'picgo') {
    throw new Error(t('notifications.imageUpload.unsupported'))
  }

  const image = input.image
  if (typeof image === 'string') {
    if (/^data:image\//i.test(image)) {
      return { dataUrl: image, fileName: fileNameFromDataUrl(image) }
    }
    const fileName = pathe.basename(image)
    if (!fileName) throw new Error(t('notifications.imageUpload.generic'))
    return { path: image, fileName }
  }

  const file = image as { data?: unknown; name?: unknown } | null | undefined
  const name = typeof file?.name === 'string' ? file.name.trim() : ''
  const bytes = toBytes(file?.data)
  if (!bytes || bytes.length === 0) throw new Error(t('notifications.imageUpload.rejected'))

  return { base64: bytesToBase64(bytes), fileName: name || 'image.png' }
}

interface BackendFailure {
  code?: string
  detail?: string
}

const failureOf = (error: unknown): BackendFailure => {
  if (!error || typeof error !== 'object') return {}
  const value = error as { code?: unknown; detail?: unknown }
  return {
    code: typeof value.code === 'string' ? value.code : undefined,
    detail: typeof value.detail === 'string' ? value.detail : undefined
  }
}

/**
 * The message the editor shows for a rejected upload.
 *
 * Rust reports failures as `{code, detail}`. Every code the backend can emit has
 * a locale key, so the UI never renders a raw key or an `[object Object]`; the
 * provider's own detail is kept as a suffix because it is the only part that
 * varies (which host, which status). HTTP 401/403 arrive as `authRequired`
 * rather than `httpStatus`, so the sign-in text is chosen by the code alone;
 * `httpStatus` covers every other unexpected status.
 */
export const uploadErrorMessage = (error: unknown): string => {
  const { code, detail } = failureOf(error)
  const message = code && isKnownErrorCode(code)
    ? t(`notifications.imageUpload.${code}`)
    : t('notifications.imageUpload.generic')
  const reason = detail ?? (typeof error === 'string' ? error : error instanceof Error ? error.message : '')
  return reason ? `${message}: ${reason}` : message
}

const invokeUpload = async<T>(command: string, args?: Record<string, unknown>): Promise<T> => {
  try {
    return (await invoke(command, args)) as T
  } catch (error) {
    throw new Error(uploadErrorMessage(error))
  }
}

export const uploadImage = async(request: unknown): Promise<string> => {
  // Normalization runs first: an unsupported uploader must not reach invoke and
  // must throw the localized reason it built.
  const normalized = normalizeUploadRequest(request)
  return invokeUpload<string>('picgo_upload', { request: normalized })
}

export const picgoStatus = (): Promise<PicgoStatus> => invokeUpload<PicgoStatus>('picgo_status')

export const picgoTestUpload = (): Promise<string> => invokeUpload<string>('picgo_test_upload')
