// The image uploader crosses three boundaries: `util/fileSystem.uploadImage`
// builds a renderer-side payload, the Rust command accepts one transport per
// request (a path, a data URL or base64 bytes), and a failure has to reach the
// editor as a localized message rather than a raw backend object. Normalization,
// uploader routing and error mapping live here, outside the bridge installer, so
// both the installer and the unit tests can use them without booting the whole
// renderer.
//
// Two uploaders exist: the PicGo desktop app's local HTTP server ("picgo") and
// the PicGo-Core command line ("picgoCore"). The CLI-script uploader from the
// Electron build is retired; a stored `cliScript` value is refused rather than
// executed, and the store migrates it once when the user data file is read.

import { invoke } from '@tauri-apps/api/core'
import pathe from 'pathe'
import { t } from '@/i18n'

export interface UploadPreferences {
  currentUploader: string
  picgoCorePath?: string
  /** Deprecated: kept only so older callers keep compiling. Never forwarded. */
  cliScript?: string
}

export type PicgoCoreProbeStatus =
  | 'ready'
  | 'pathInvalid'
  | 'runtimeMissing'
  | 'unsupportedVersion'

/** What probing a chosen PicGo-Core executable found. */
export interface PicgoCoreProbe {
  status: PicgoCoreProbeStatus
  /** Version reported by a ready executable. */
  version?: string
  /** Diagnostic suffix; shown under a failure, never used as the whole message. */
  detail?: string
}

/**
 * What the shell still remembers about this process's picked Core path.
 *
 * Read-only snapshot: `selected` says the path came from this process's native
 * picker, `ready` says its probe succeeded. Neither implies execution now.
 */
export interface PicgoCoreSessionStatus {
  selected: boolean
  ready: boolean
  version?: string
}

/** Which backend command satisfies one upload request. */
export type UploadTarget =
  | { kind: 'desktop' }
  | { kind: 'core'; corePath: string }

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
  'writeFailed',
  'coreNotConfigured',
  'coreNotReady',
  'coreNotExecutable',
  'coreSpawnFailed',
  'coreTimeout',
  'coreExit',
  'coreNoUrl',
  'coreConfig',
  'coreNetwork',
  'coreUploadFailed'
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
 * editor can show. Which uploader receives the request is decided separately by
 * `resolveUploadTarget`.
 */
export const normalizeUploadRequest = (request: unknown): PicgoUploadRequest => {
  if (!request || typeof request !== 'object') {
    throw new Error(t('notifications.imageUpload.generic'))
  }
  const input = request as RendererUploadRequest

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

/**
 * Route one upload to the uploader the caller asked for.
 *
 * The preference is read synchronously, from the snapshot the image task took
 * when it started: a document can change its uploader in the settings window
 * while an upload is in flight, and that change belongs to the next image. A
 * retired or unknown id is refused here rather than executed.
 */
export const resolveUploadTarget = (preferences?: UploadPreferences): UploadTarget => {
  const uploader = preferences?.currentUploader
  if (uploader === 'picgo') return { kind: 'desktop' }
  if (uploader === 'picgoCore') {
    const corePath = preferences?.picgoCorePath?.trim() ?? ''
    if (!corePath) throw new Error(t('notifications.imageUpload.coreNotConfigured'))
    return { kind: 'core', corePath }
  }
  throw new Error(t('notifications.imageUpload.unsupported'))
}

export const uploadImage = async(request: unknown): Promise<string> => {
  // Normalization runs first: an unsupported source must not reach invoke and
  // must throw the localized reason it built.
  const normalized = normalizeUploadRequest(request)
  const target = resolveUploadTarget((request as RendererUploadRequest).preferences)
  if (target.kind === 'core') {
    return invokeUpload<string>('picgo_core_upload', {
      corePath: target.corePath,
      request: normalized
    })
  }
  return invokeUpload<string>('picgo_upload', { request: normalized })
}

export const picgoStatus = (): Promise<PicgoStatus> => invokeUpload<PicgoStatus>('picgo_status')

export const picgoTestUpload = (): Promise<string> => invokeUpload<string>('picgo_test_upload')

export const picgoCoreProbe = (path: string): Promise<PicgoCoreProbe> =>
  invokeUpload<PicgoCoreProbe>('picgo_core_probe', { path })

export const picgoCoreTestUpload = (corePath: string): Promise<string> =>
  invokeUpload<string>('picgo_core_test_upload', { corePath })

/**
 * Read what the shell remembers about the picked Core path.
 *
 * Read-only: reports whether this process still holds the path as its selected
 * one and whether its probe is still ready. It never executes the executable,
 * so reopening settings can restore the panel without spawning anything.
 */
export const picgoCoreSessionStatus = (
  path: string
): Promise<PicgoCoreSessionStatus> =>
  invokeUpload<PicgoCoreSessionStatus>('picgo_core_session_status', { path })

/**
 * Open the native picker for the PicGo-Core executable.
 *
 * The shell records the choice, and only a path picked here in this process may
 * be probed or uploaded: the backend keeps a process-local "ready" gate that a
 * path read from disk cannot open. Resolves to `null` when the user cancels.
 */
export const pickPicgoCorePath = (): Promise<string | null> =>
  invokeUpload<string | null>('pick_picgo_core_path')
