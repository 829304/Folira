// Local-image authorization shared by the preview resolver and the upload
// path. Rust validates every request again through the `foliraimg` protocol and
// `picgo_upload`; this module only decides which paths the renderer is willing
// to turn into preview URLs.

import { convertFileSrc, invoke } from '@tauri-apps/api/core'

const roots = new Set<string>()
const files = new Set<string>()

const normalizePath = (value: string): string => {
  let resolved = value
  try {
    resolved = window.path?.resolve ? window.path.resolve(value) : value
  } catch {
    // Keep the original value; a malformed path fails closed below.
  }
  return resolved
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase()
}

const isUnderRoot = (candidate: string, root: string): boolean =>
  candidate === root || candidate.startsWith(`${root}/`)

export const isImagePathAllowed = (path: string): boolean => {
  if (!path) return false
  const candidate = normalizePath(path)
  if (files.has(candidate)) return true
  return [...roots].some((root) => isUnderRoot(candidate, root))
}

export const imagePreviewSrc = (path: string): string | null =>
  isImagePathAllowed(path) ? convertFileSrc(path, 'foliraimg') : null

export const setImageAccessRoots = async(paths: string[]): Promise<void> => {
  roots.clear()
  for (const path of paths) {
    if (path) roots.add(normalizePath(path))
  }
  if (!('__TAURI_INTERNALS__' in window)) return
  try {
    await invoke('image_access_set_roots', { roots: paths.filter(Boolean) })
  } catch (error) {
    console.warn('[tauri-bridge] cannot update image access roots:', error)
  }
}

/** Allow one image the user explicitly picked or dropped. */
export const allowImageFile = async(path: string): Promise<void> => {
  if (!path) return
  files.add(normalizePath(path))
  if (!('__TAURI_INTERNALS__' in window)) return
  try {
    await invoke('image_access_allow_file', { path })
  } catch (error) {
    console.warn('[tauri-bridge] cannot allow the selected image:', error)
  }
}
