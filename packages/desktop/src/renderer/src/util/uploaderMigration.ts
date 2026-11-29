// One-time normalization of the uploader settings read from `dataCenter.json`.
//
// Two stored values cannot be executed by this build: the retired CLI-script
// uploader and (after a downgrade) an id from a newer build. Rewriting them in
// the bag keeps the store truthful. Only the CLI-script case is written back —
// leaving the file saying `cliScript` would repeat the migration on every
// launch. The `cliScript` value itself is kept on disk for downgrade
// compatibility and is never executed or forwarded.

export interface StoredUploaderNormalization {
  /** The bag as the store should apply it. */
  patch: Record<string, unknown>
  /** Keys to write back in one patch when the stored file is still wrong. */
  persist?: Record<string, unknown>
}

const isSupportedUploader = (value: unknown): value is 'picgo' | 'picgoCore' =>
  value === 'picgo' || value === 'picgoCore'

/**
 * Normalize a stored user-data bag before it reaches the preferences store.
 *
 * The retired CLI-script uploader maps to PicGo-Core with an empty path: those
 * users asked for a command-line uploader, and PicGo-Core is the command-line
 * successor, but their old script is not a PicGo-Core executable and must not
 * be smuggled into `picgoCorePath`.
 */
export const normalizeStoredUploader = (
  stored: Record<string, unknown> | null | undefined
): StoredUploaderNormalization => {
  const patch: Record<string, unknown> = { ...(stored ?? {}) }
  const uploader = patch.currentUploader

  if (uploader === 'cliScript') {
    // An existing Core path survives the migration; only an absent one is
    // defaulted. Both keys are written back together so the file stops naming
    // the retired uploader and keeps the path the user chose earlier.
    patch.currentUploader = 'picgoCore'
    if (typeof patch.picgoCorePath !== 'string') patch.picgoCorePath = ''
    return {
      patch,
      persist: {
        currentUploader: 'picgoCore',
        picgoCorePath: patch.picgoCorePath
      }
    }
  }

  if (!isSupportedUploader(uploader)) patch.currentUploader = 'picgo'
  if (typeof patch.picgoCorePath !== 'string') patch.picgoCorePath = ''

  return { patch }
}
