import path from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  allowImageFile,
  isImagePathAllowed,
  setImageAccessRoots
} from '@/tauri-bridge/image-access'

beforeEach(async() => {
  ;(window as unknown as { path: typeof path }).path = path
  await setImageAccessRoots([])
})

describe('local image access allowlist', () => {
  it('allows only opened roots and explicit selections', async() => {
    await setImageAccessRoots(['/project', '/docs'])

    expect(isImagePathAllowed('/project/assets/image.png')).toBe(true)
    expect(isImagePathAllowed('/docs/note.png')).toBe(true)
    expect(isImagePathAllowed('/project-other/image.png')).toBe(false)
    expect(isImagePathAllowed('/outside/image.png')).toBe(false)

    await allowImageFile('/outside/selected.png')
    expect(isImagePathAllowed('/outside/selected.png')).toBe(true)
    expect(isImagePathAllowed('/outside/other.png')).toBe(false)
  })

  it('normalizes traversal before checking a root', async() => {
    await setImageAccessRoots(['/project'])

    expect(isImagePathAllowed('/project/../secret.png')).toBe(false)
    expect(isImagePathAllowed('/project/./assets/image.png')).toBe(true)
  })
})
