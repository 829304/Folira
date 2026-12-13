// Pure state helpers for the PicGo-Core settings panel.
//
// The panel maps an empty path to its own `unconfigured` state and keeps the
// four probe results it gets from Rust. These are the rules that decide which
// status the user sees and whether Detect / Test upload are enabled, so they are
// tested directly rather than through a mounted component (the repo has no Vue
// test-utils dependency).

import { readFileSync } from 'fs'
import { resolve } from 'path'
import { describe, expect, it } from 'vitest'
import {
  canProbePicgoCore,
  canTestPicgoCore,
  createCoreRequests,
  isPicgoCoreProbeStatus,
  normalizeCorePath,
  picgoCoreUiStatus,
  restoreSelectedSession
} from '@/prefComponents/image/components/uploader/picgoCore'

describe('PicGo-Core request ownership', () => {
  it('invalidates the old test and probe even when re-selecting the same path', () => {
    const requests = createCoreRequests()
    const testA = requests.start()
    requests.invalidate()
    const probeB = requests.start()
    const testB = requests.start()
    expect(testA()).toBe(false)
    expect(probeB()).toBe(false)
    expect(testB()).toBe(true)
    requests.invalidate()
    expect(testB()).toBe(false)
  })
})

describe('normalizeCorePath', () => {
  it('trims strings and rejects non-strings', () => {
    expect(normalizeCorePath('  /opt/picgo  ')).toBe('/opt/picgo')
    expect(normalizeCorePath('')).toBe('')
    expect(normalizeCorePath(undefined)).toBe('')
    expect(normalizeCorePath(42)).toBe('')
  })
})

describe('picgoCoreUiStatus', () => {
  it('derives unconfigured from the path before consulting the probe', () => {
    expect(picgoCoreUiStatus('', { status: 'ready', version: '1.0' }, false, true)).toBe(
      'unconfigured'
    )
    expect(picgoCoreUiStatus('   ', null, true, true)).toBe('unconfigured')
  })

  it('reports needsSelection for a stored path the picker did not return', () => {
    expect(picgoCoreUiStatus('/opt/picgo', null, false, false)).toBe('needsSelection')
    // Even a previous probe cannot authorize a path that was merely stored.
    expect(picgoCoreUiStatus('/opt/picgo', { status: 'ready' }, false, false)).toBe(
      'needsSelection'
    )
  })

  it('reports checking and notChecked for a selected path without a fresh answer', () => {
    expect(picgoCoreUiStatus('/opt/picgo', null, true, true)).toBe('checking')
    expect(picgoCoreUiStatus('/opt/picgo', null, false, true)).toBe('notChecked')
  })

  it('passes every probe result through', () => {
    for (const status of [
      'ready',
      'pathInvalid',
      'runtimeMissing',
      'unsupportedVersion'
    ] as const) {
      expect(picgoCoreUiStatus('/opt/picgo', { status }, false, true)).toBe(status)
    }
  })
})

describe('panel enablement', () => {
  it('probes only a selected, non-blank path that is not already being probed', () => {
    expect(canProbePicgoCore('/opt/picgo', false, true)).toBe(true)
    expect(canProbePicgoCore('/opt/picgo', false, false)).toBe(false)
    expect(canProbePicgoCore('  ', false, true)).toBe(false)
    expect(canProbePicgoCore('/opt/picgo', true, true)).toBe(false)
  })

  it('tests uploads only after a ready probe on a selected path', () => {
    expect(canTestPicgoCore('/opt/picgo', { status: 'ready' }, false, false, true)).toBe(true)
    expect(canTestPicgoCore('/opt/picgo', { status: 'pathInvalid' }, false, false, true)).toBe(
      false
    )
    expect(canTestPicgoCore('/opt/picgo', null, false, false, true)).toBe(false)
    expect(canTestPicgoCore('', { status: 'ready' }, false, false, true)).toBe(false)
    expect(canTestPicgoCore('/opt/picgo', { status: 'ready' }, true, false, true)).toBe(false)
    expect(canTestPicgoCore('/opt/picgo', { status: 'ready' }, false, true, true)).toBe(false)
    expect(canTestPicgoCore('/opt/picgo', { status: 'ready' }, false, false, false)).toBe(false)
  })
})

describe('isPicgoCoreProbeStatus', () => {
  it('accepts exactly the four probe results', () => {
    for (const status of ['ready', 'pathInvalid', 'runtimeMissing', 'unsupportedVersion']) {
      expect(isPicgoCoreProbeStatus(status)).toBe(true)
    }
    expect(isPicgoCoreProbeStatus('unconfigured')).toBe(false)
    expect(isPicgoCoreProbeStatus('needsSelection')).toBe(false)
    expect(isPicgoCoreProbeStatus('checking')).toBe(false)
    expect(isPicgoCoreProbeStatus(undefined)).toBe(false)
  })
})

describe('session status restore', () => {
  const path = '/opt/picgo'

  it('reopen with a selected ready path restores ready and enables test upload', () => {
    const restored = restoreSelectedSession({ selected: true, ready: true, version: '3.2.0' })

    expect(restored.selected).toBe(true)
    expect(restored.probe).toEqual({ status: 'ready', version: '3.2.0' })
    expect(picgoCoreUiStatus(path, restored.probe, false, restored.selected)).toBe('ready')
    expect(canProbePicgoCore(path, false, restored.selected)).toBe(true)
    expect(canTestPicgoCore(path, restored.probe, false, false, restored.selected)).toBe(true)
  })

  it('selected but not ready still allows Detect and blocks test upload', () => {
    const restored = restoreSelectedSession({ selected: true, ready: false })

    expect(restored).toEqual({ selected: true, probe: null })
    expect(picgoCoreUiStatus(path, restored.probe, false, restored.selected)).toBe('notChecked')
    expect(canProbePicgoCore(path, false, restored.selected)).toBe(true)
    expect(canTestPicgoCore(path, restored.probe, false, false, restored.selected)).toBe(false)
  })

  it('unselected keeps needsSelection and disables Detect', () => {
    const restored = restoreSelectedSession({ selected: false, ready: false, version: '3.2.0' })

    expect(restored).toEqual({ selected: false, probe: null })
    expect(picgoCoreUiStatus(path, restored.probe, false, restored.selected)).toBe(
      'needsSelection'
    )
    expect(canProbePicgoCore(path, false, restored.selected)).toBe(false)
    expect(canTestPicgoCore(path, restored.probe, false, false, restored.selected)).toBe(false)
  })
})

describe('panel wiring', () => {
  const panel = readFileSync(
    resolve(
      __dirname,
      '../../../src/renderer/src/prefComponents/image/components/uploader/PicgoCorePanel.vue'
    ),
    'utf8'
  )

  it('uses the native pick command and keeps the path read-only', () => {
    expect(panel).toContain('window.uploader.pickPicgoCorePath()')
    expect(panel).not.toContain('@tauri-apps/plugin-dialog')
    expect(panel).toContain(':model-value="path"')
    expect(panel).toContain('readonly')
  })

  it('never probes a path only loaded from storage', () => {
    // Mounting shows the stored path but must not run it; a probe needs the
    // native picker to return the path in this process first.
    const mounted = panel.slice(panel.indexOf('onMounted(() => {'), panel.indexOf('// Another window'))
    expect(mounted).not.toContain('picgoCoreProbe')
    expect(mounted).not.toContain('detect(')
    expect(panel).toContain('!selectedThisSession.value')
  })

  it('reads the shell session status on mount and on path change without probing', () => {
    const mounted = panel.slice(panel.indexOf('onMounted(() => {'), panel.indexOf('// Another window'))
    expect(mounted).toContain('restoreSessionStatus')

    const watcher = panel.slice(panel.indexOf('watch(picgoCorePath'), panel.indexOf('</script>'))
    expect(watcher).toContain('restoreSessionStatus')

    expect(panel).toContain('window.uploader.picgoCoreSessionStatus')
  })
})
