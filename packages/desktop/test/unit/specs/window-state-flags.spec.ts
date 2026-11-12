// Where the window's geometry comes from now that the plugin is gone.
//
// `tauri-plugin-window-state` restored everything it could: size, position,
// decorations, visibility. Two of those break this window. It is
// `decorations: false` and draws its own title bar, so a restored
// `decorated: true` would put the OS frame back on top of ours; a restored
// `visible: false` would start the app with nothing on screen and no way to ask
// for it back. The plugin also wrote into the per-user config directory, which a
// portable install must not touch.
//
// So the app carries its own state file next to the data root. These assertions
// keep that replacement honest: every one of them fails if the geometry handling
// is swapped for the plugin's defaults.

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'fs'
import { resolve } from 'path'

const srcDir = resolve(__dirname, '../../../src-tauri/src')
const read = (name: string): string => readFileSync(resolve(srcDir, name), 'utf-8')

const lib = read('lib.rs')
const window = read('window.rs')
const paths = read('paths.rs')

describe('window state', () => {
  it('no longer depends on the plugin that restored everything', () => {
    expect(lib).not.toContain('tauri_plugin_window_state')

    const cargo = readFileSync(resolve(__dirname, '../../../src-tauri/Cargo.toml'), 'utf-8')
    expect(cargo).not.toContain('tauri-plugin-window-state')
  })

  it('keeps its state next to the rest of the portable data', () => {
    expect(paths).toContain('window_state')
    expect(window).toContain('window-state.json')
  })

  it('restores size, position and the maximized state', () => {
    expect(window).toContain('inner_size(')
    expect(window).toContain('set_position(')
    expect(window).toContain('.maximize()')
    expect(window).toContain('maximized')
  })

  it('does not restore decorations or a saved visibility flag', () => {
    // Only the editor window is restored from state; the settings window is
    // built with fixed flags, and `.decorations(false)` there is a choice rather
    // than something the state file can flip. The editor is built hidden on
    // purpose so its native backdrop can be painted before the first frame,
    // then shown; that is not a restored visibility flag.
    const editor = window.slice(window.indexOf('pub fn create('), window.indexOf('pub fn save('))
    expect(editor).not.toContain('.decorations(')
    expect(editor).toContain('.visible(false)')
    expect(editor).toContain('.show()')
  })

  it('only restores a position on a monitor that still exists', () => {
    // A state file can outlive the monitor it was written on.
    expect(window).toContain('is_on_a_monitor(app, x, y)')
    expect(window).toContain('fn is_on_a_monitor')
    // The legacy conversion is the one place that reads a physical point.
    expect(window).toContain('monitor_from_point')
  })

  it('saves while the window still exists, and again on exit', () => {
    expect(lib).toContain('WindowEvent::CloseRequested')
    expect(lib).toContain('RunEvent::Exit')
    expect(lib).toContain('window::save')
  })

  it('stores the rectangle in the unit the builder reads it back in', () => {
    // `inner_size` takes logical pixels and `inner_size()` reports physical
    // ones. Mixing them restores a window that is the right size only at 100 %
    // scaling.
    expect(window).toContain('scale_factor()')
    expect(window).toContain('logical')
    expect(window).toContain('fn update_bounds')
    expect(window).toContain('/ scale')
  })

  it('stores the position in physical pixels', () => {
    // A global logical position names two different points across displays with
    // different scale factors, so a window saved on a 200 % monitor came back on
    // the 100 % one. Physical coordinates identify the point itself.
    const update = window.slice(window.indexOf('fn update_bounds'), window.indexOf('fn fills_screen'))
    expect(update).toContain('state.x = Some(f64::from(x))')
    expect(update).not.toContain('f64::from(x) / scale')

    // The builder only takes logical coordinates, so the saved point is applied
    // after the window exists.
    expect(window).toContain('PhysicalPosition::new(x.round() as i32, y.round() as i32)')
    expect(window).toContain('fn normalize')
    expect(window).toContain('STATE_VERSION')
  })

  it('re-applies the logical size after moving across a mixed-DPI boundary', () => {
    // Tao can retain the creation monitor's physical size when the window is
    // moved to a different DPI without redraw-on-drag; the post-move set_size
    // makes the target DPI convert the intended logical size.
    const create = window.slice(window.indexOf('pub fn create('), window.indexOf('pub fn save('))
    const position = create.indexOf('set_position(')
    const size = create.indexOf('set_size(LogicalSize::new(')
    expect(size).toBeGreaterThan(position)
    // Maximized/fullscreen start from this normal rectangle too; skipping the
    // reset would let Tao restore the old mixed-DPI size on exit.
    expect(create).not.toContain('if !state.fullscreen && !state.maximized')
  })

  it('saves while the renderer can still measure the window', () => {
    // The editor closes through `destroy()`, which raises no close request;
    // `RunEvent::Exit` then finds nothing to measure. The renderer asks for the
    // save first, and quitting from the menu gets a measurement at
    // `ExitRequested`.
    expect(window).toContain('fn remember_window_state')
    expect(lib).toContain('window::remember_window_state')
    expect(lib).toContain('RunEvent::ExitRequested')

    const bridge = readFileSync(
      resolve(__dirname, '../../../src/renderer/src/tauri-bridge/window.ts'),
      'utf-8'
    )
    expect(bridge).toContain("invoke('remember_window_state')")
  })

  it('records the zoom flags even when the rectangle is not recorded', () => {
    // A window destroyed by the menu close leaves only the cache behind, so the
    // maximized/fullscreen flags have to be written on the resize that follows.
    const track = window.slice(window.indexOf('pub fn track('), window.indexOf('pub fn save('))
    expect(track).toContain('state.maximized = maximized')
    expect(track).toContain('state.fullscreen = fullscreen')
  })

  it('remembers fullscreen and the rectangle to come back to', () => {
    expect(window).toContain('fullscreen')
    expect(window).toContain('is_fullscreen')
    expect(window).toContain('set_fullscreen(')
    // The last free-floating rectangle is recorded as it changes, so quitting
    // from a maximized window still restores what the user chose.
    expect(lib).toContain('WindowEvent::Resized')
    expect(lib).toContain('WindowEvent::Moved')
    expect(lib).toContain('window::track')
  })

  it('keeps the preferences window inside the work area', () => {
    expect(window).toContain('work_area()')
    expect(window).toContain('clamp(')
  })

  it('tests the saved corner in the unit the file stores', () => {
    // `monitor_from_point` reads physical pixels; feeding it a logical corner
    // misjudges the monitor on a scaled display and can drop the position.
    const create = window.slice(window.indexOf('pub fn create('), window.indexOf('pub fn save('))
    expect(create).not.toContain('monitor_from_point(')
    expect(window).toContain('available_monitors()')
  })

  it('does not record the screen-sized rectangle a zoom reports first', () => {
    // The platform resizes the window before `is_maximized()` turns true, so
    // the free-floating rectangle would be overwritten by the maximized one.
    expect(window).toContain('fn fills_screen')
    expect(window).toContain('work_area().size')
    expect(window).toContain('if fills_screen(window, ')
  })

  it('does not record the off-screen rectangle a minimized window reports', () => {
    // Minimizing resizes the window to the taskbar's idea of a rectangle;
    // storing that would bring the editor back at the wrong size.
    const track = window.slice(window.indexOf('pub fn track('), window.indexOf('pub fn save('))
    expect(track).toContain('is_minimized')
  })

  it('still writes the state when quitting destroyed the window first', () => {
    // Quitting from the menu tears the windows down before `RunEvent::Exit`,
    // so `save` must fall back to the rectangle `track` recorded rather than
    // return early when the window is gone.
    const save = window.slice(window.indexOf('pub fn save('), window.indexOf('fn update_bounds'))
    expect(save).toContain('if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL)')
    expect(save).toContain('data.window_state()')
  })

  it('follows the dev server only in a development build', () => {
    // `devUrl` stays in the packaged config; opening the settings window on it
    // would point a shipped app at a localhost page that no longer exists.
    expect(window).toContain('tauri::is_dev()')
  })

  it('does not put data inside a macOS application bundle', () => {
    // `Folira.app/Contents/MacOS/folira` is writable, but writing there breaks
    // the signature and loses the data on the next update.
    expect(paths).toContain('inside_app_bundle')
    expect(paths).toContain('extension().is_some_and(|ext| ext == "app")')
  })
})
