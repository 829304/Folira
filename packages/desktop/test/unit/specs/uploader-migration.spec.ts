// The uploader settings live in `dataCenter.json` (user data), not in
// `preferences.json`, and older builds could store two ids this build cannot
// execute: the retired CLI-script uploader and (after a downgrade) an id from a
// newer build. The store applies the normalized bag; only the CLI-script case is
// written back once so the migration does not repeat on every launch. The
// `cliScript` value itself stays on disk for downgrade compatibility.

import { readFileSync } from 'fs'
import { resolve } from 'path'
import { describe, expect, it } from 'vitest'
import { normalizeStoredUploader } from '@/util/uploaderMigration'

describe('normalizeStoredUploader', () => {
  it('migrates the retired CLI-script uploader to PicGo-Core with an empty path', () => {
    const stored = { currentUploader: 'cliScript', cliScript: '/tmp/upload.sh', imageFolderPath: '' }

    const { patch, persist } = normalizeStoredUploader(stored)

    expect(patch.currentUploader).toBe('picgoCore')
    // The old script is not a PicGo-Core executable and must not be executed as
    // one; the user picks the Core path in the panel.
    expect(patch.picgoCorePath).toBe('')
    // Both keys are written back together so one launch finishes the migration.
    expect(persist).toEqual({ currentUploader: 'picgoCore', picgoCorePath: '' })
    // Kept for a downgraded build to still find its key.
    expect(patch.cliScript).toBe('/tmp/upload.sh')
    expect(patch.imageFolderPath).toBe('')
  })

  it('preserves an existing Core path when migrating the CLI-script uploader', () => {
    const stored = {
      currentUploader: 'cliScript',
      picgoCorePath: '/opt/picgo',
      cliScript: '/tmp/upload.sh'
    }

    const { patch, persist } = normalizeStoredUploader(stored)

    expect(patch.currentUploader).toBe('picgoCore')
    expect(patch.picgoCorePath).toBe('/opt/picgo')
    expect(persist).toEqual({ currentUploader: 'picgoCore', picgoCorePath: '/opt/picgo' })
    expect(patch.cliScript).toBe('/tmp/upload.sh')
  })

  it('falls back to the desktop PicGo server for unknown or missing ids', () => {
    const storedValues: Array<Record<string, unknown> | null | undefined> = [
      { currentUploader: 'mystery' },
      { currentUploader: '' },
      { currentUploader: undefined },
      {},
      null,
      undefined
    ]

    for (const stored of storedValues) {
      const { patch, persist } = normalizeStoredUploader(stored)
      expect(patch.currentUploader).toBe('picgo')
      expect(persist).toBeUndefined()
    }
  })

  it('leaves supported settings alone except for a missing path default', () => {
    const stored = {
      currentUploader: 'picgoCore',
      picgoCorePath: '/opt/picgo',
      cliScript: '/tmp/upload.sh'
    }

    const { patch, persist } = normalizeStoredUploader(stored)

    expect(patch.currentUploader).toBe('picgoCore')
    expect(patch.picgoCorePath).toBe('/opt/picgo')
    expect(persist).toBeUndefined()
    expect(patch).toEqual(stored)
  })

  it('defaults picgoCorePath to an empty string and copies the bag', () => {
    const stored = { currentUploader: 'picgo' }

    const { patch } = normalizeStoredUploader(stored)

    expect(patch).toEqual({ currentUploader: 'picgo', picgoCorePath: '' })
    expect(patch).not.toBe(stored)
    expect(stored).toEqual({ currentUploader: 'picgo' })
  })
})

describe('store wiring', () => {
  it('normalizes on the stored-user-data path and writes the migration once', () => {
    const store = readFileSync(
      resolve(__dirname, '../../../src/renderer/src/store/preferences.ts'),
      'utf8'
    )

    expect(store).toContain('const { patch, persist } = normalizeStoredUploader(stored)')
    expect(store).toContain('this.SET_USER_DATA_PATCH(persist)')
    // Broadcasts carry another window's real edit and must not be rewritten.
    expect(store).not.toContain('normalizeStoredUploader(incoming)')
  })
})
