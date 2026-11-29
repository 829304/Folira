import type { UploadImagePreferences } from './fileSystem'

export interface FallbackImageFolderOptions {
  /** The resolved global image folder preference, already expanded. */
  imageFolderPath?: string
  /** Directory name such as `assets`, already expanded. */
  imageRelativeDirectoryName?: string
  /** Project root or document directory used for the relative folder. */
  basePath?: string | null
  /** Tauri user-data directory, used for untitled documents. */
  userDataPath?: string
}

/**
 * The folder used when an upload has to fall back to a local image.
 *
 * Uploads start by copying the image into this folder, so the Markdown written
 * by an auto-save during the request already points at a usable local file.
 */
export const resolveFallbackImageFolder = (
  docPath: string | null | undefined,
  options: FallbackImageFolderOptions
): string => {
  const configured = options.imageFolderPath?.trim()
  if (configured) return configured

  const relativeName = options.imageRelativeDirectoryName?.trim() || 'assets'
  const base = options.basePath || (docPath ? window.path.dirname(docPath) : '')
  if (base) return window.path.join(base, relativeName)

  const userData = options.userDataPath || window.electron.paths?.userData || ''
  return window.path.join(userData, 'images')
}

const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg'
}

const dataUrlMime = (dataUrl: string): string =>
  /^data:([^;,]+)[;,]/.exec(dataUrl)?.[1]?.toLowerCase() || ''

export const dataUrlToFile = (dataUrl: string, fallbackName = 'image'): File => {
  const comma = dataUrl.indexOf(',')
  if (!dataUrl.startsWith('data:') || comma < 0) {
    throw new Error('Not a data URL')
  }
  const metadata = dataUrl.slice(5, comma)
  const isBase64 = /;base64/i.test(metadata)
  const mime = dataUrlMime(dataUrl)
  const encoded = dataUrl.slice(comma + 1)
  const binary = isBase64 ? window.atob(encoded) : decodeURIComponent(encoded)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  const extension = IMAGE_EXTENSIONS[mime] || 'png'
  const name = /\.[a-z0-9]+$/i.test(fallbackName) ? fallbackName : `${fallbackName}.${extension}`
  return new File([bytes], name, { type: mime || 'application/octet-stream' })
}

/** Serializable preferences captured when an upload task starts. */
export const uploadPreferencesSnapshot = (
  preferences: UploadImagePreferences
): UploadImagePreferences => ({
  currentUploader: preferences.currentUploader,
  picgoCorePath: preferences.picgoCorePath ?? ''
})
