// Pure state helpers for the PicGo-Core panel. The panel itself is thin on
// purpose, so the parts that decide what the user sees — an empty path, a stale
// probe, a probe that failed — are unit-testable without mounting Vue.
import type {
  PicgoCoreProbe,
  PicgoCoreProbeStatus,
  PicgoCoreSessionStatus,
} from '@/tauri-bridge/upload'

/**
 * The panel's own status: the four probe results plus three states the probe
 * cannot report. `unconfigured` is derived from the path and wins over any
 * probe; `needsSelection` means a stored path is shown but the native picker has
 * not authorized it in this process; `checking` and `notChecked` describe a path
 * that has not answered yet.
 */
export type PicgoCoreUiStatus =
  | 'unconfigured'
  | 'needsSelection'
  | 'checking'
  | 'notChecked'
  | PicgoCoreProbeStatus

export const normalizeCorePath = (value: unknown): string =>
  typeof value === 'string' ? value.trim() : ''

// A re-pick of the same executable invalidates earlier checks too. Only the
// latest operation may publish a result or clear another operation's busy flag.
export const createCoreRequests = () => {
  let generation = 0
  return {
    invalidate: () => { generation++ },
    start: () => {
      const ticket = ++generation
      return () => ticket === generation
    }
  }
}

/**
 * A probe belongs to the exact path it ran against, and the backend only accepts
 * paths the native picker returned in this process. Callers clear the probe on
 * every change of path, so a status can never describe a file the user replaced
 * or a path that was merely loaded from `dataCenter.json`.
 */
export const picgoCoreUiStatus = (
  path: string,
  probe: PicgoCoreProbe | null,
  checking: boolean,
  selected: boolean
): PicgoCoreUiStatus => {
  if (!normalizeCorePath(path)) return 'unconfigured'
  if (!selected) return 'needsSelection'
  if (checking) return 'checking'
  return probe?.status ?? 'notChecked'
}

export const canProbePicgoCore = (
  path: string,
  checking: boolean,
  selected: boolean
): boolean => normalizeCorePath(path) !== '' && selected && !checking

export const canTestPicgoCore = (
  path: string,
  probe: PicgoCoreProbe | null,
  checking: boolean,
  testing: boolean,
  selected: boolean
): boolean =>
  !checking &&
  !testing &&
  selected &&
  picgoCoreUiStatus(path, probe, checking, selected) === 'ready'

/**
 * Translate the shell's read-only session status into panel authorization and a
 * restored probe. A selected ready path gives the panel its ready state without
 * running the executable; a selected path without a ready probe still lets the
 * user Detect it. An unselected path stays display-only.
 */
export const restoreSelectedSession = (
  session: PicgoCoreSessionStatus
): { selected: boolean; probe: PicgoCoreProbe | null } => {
  if (!session.selected) return { selected: false, probe: null }
  return {
    selected: true,
    probe: session.ready ? { status: 'ready', version: session.version } : null
  }
}

export const isPicgoCoreProbeStatus = (value: unknown): value is PicgoCoreProbeStatus =>
  value === 'ready' ||
  value === 'pathInvalid' ||
  value === 'runtimeMissing' ||
  value === 'unsupportedVersion'
