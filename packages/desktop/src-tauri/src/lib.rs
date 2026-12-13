// Tauri entry point. Registers the plugin set and the command surface that the
// renderer's bridge shim (src/renderer/src/tauri-bridge) invokes in place of the
// old Electron preload → ipcMain path.

mod commands;
mod menu;
mod paths;
mod startup;
mod window;

// Embed Tauri's Common Controls v6 manifest in the MSVC unit-test executable
// as well. A sidecar .manifest would stop working on the next Cargo hash.
#[cfg(all(test, windows, target_env = "msvc"))]
#[link(name = "resource", kind = "static", modifiers = "-bundle")]
extern "C" {}

use tauri::{Emitter, Manager};

/// A second launch (CLI, file association, dock/taskbar) must not start another
/// process: opening several documents means several tabs in the one window.
///
/// The files go to the queue rather than being pushed straight at the editor.
/// A window existing does not mean its renderer is listening — a rebuild has
/// the native window up well before `mt::open-new-tab` has a listener, and
/// Tauri does not replay an event to one registered later — so the renderer
/// pulls the queue instead (`take_pending_open_files`). The emit below is only
/// a nudge for an editor that is already listening; losing it costs nothing
/// because the next pull finds the queue.
fn handle_second_instance(app: &tauri::AppHandle, argv: Vec<String>, cwd: &str) {
    // Relative arguments belong to the caller's directory, not this process's:
    // `folira note.md` typed in another folder names that folder's file.
    let paths =
        commands::boot::paths_from_args(argv.into_iter().skip(1), Some(std::path::Path::new(cwd)));
    commands::boot::queue_open_files(paths);

    if let Err(err) = window::focus_or_create_editor(app) {
        eprintln!("[single-instance] cannot focus the editor: {err}");
    }
    if let Err(err) = app.emit("mt::pending-open", ()) {
        eprintln!("[single-instance] failed to announce queued files: {err}");
    }
}

pub fn run() {
    startup::begin();

    tauri::Builder::default()
        // Must be registered first — plugins run in registration order and this
        // one decides whether the process survives at all.
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            handle_second_instance(app, argv, &cwd);
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        // Registered last, so its setup runs once every other plugin is
        // initialised. That splits the stretch before the app's own `setup`:
        // process spawn and plugin init up to here, window and WebView
        // creation after it. The first trace put 1.2 s in that range without
        // saying which half, and on Windows the second half is WebView2
        // starting, which is not ours to speed up.
        .plugin(
            // The config type has to be named: a plugin with no configuration
            // gives the compiler nothing to infer `C` from (E0283).
            tauri::plugin::Builder::new("startup-probe")
                .setup(|_app, _api: tauri::plugin::PluginApi<_, ()>| {
                    startup::trace("plugins ready");
                    Ok(())
                })
                .build(),
        )
        // Preview files are served through a validating custom protocol rather
        // than the asset protocol, whose scope would have to cover the disk.
        .register_asynchronous_uri_scheme_protocol("foliraimg", |ctx, request, responder| {
            commands::image_access::handle_image_request(ctx.app_handle(), request, responder)
        })
        .setup(|app| {
            // Resolve where this install keeps its data before anything writes
            // a file: portable installs use `<exe>/data`, and the log itself
            // lives there so the choice is visible in the first bug report.
            let handle = app.handle().clone();
            let data = paths::resolve(|| handle.path().app_data_dir().ok());
            startup::attach(data.logs());
            startup::trace(&format!(
                "data root: {} ({})",
                data.dir.display(),
                data.origin.label()
            ));

            // A pre-green install kept its preferences in the per-user
            // directory. Copy them across once — the original stays in place,
            // so a downgrade still finds them.
            paths::migrate_legacy_file(
                handle
                    .path()
                    .app_data_dir()
                    .ok()
                    .map(|dir| dir.join("preferences.json")),
                &data.preferences(),
            );
            paths::migrate_legacy_window_state(
                handle
                    .path()
                    .app_config_dir()
                    .ok()
                    .map(|dir| dir.join(".window-state.json")),
                &data.window_state(),
            );

            let image_root = data.dir.join("images");
            app.manage(commands::image_access::ImageAccess::default());
            commands::image_access::init(&data.dir);
            window::create(&handle, &data)?;
            startup::trace("window created");
            // Grants can include several MiB of session documents on slow or
            // disconnected media. Restore them off the setup thread; the
            // preview protocol and the bridge wait for `restore_ready`.
            app.state::<commands::image_access::ImageAccess>()
                .record_data_root(&image_root);
            let restore_handle = app.handle().clone();
            let preferences_path = data.preferences();
            let session_path = data.dir.join("session.json");
            std::thread::spawn(move || {
                let preferences = std::fs::read_to_string(preferences_path)
                    .ok()
                    .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok());
                let start_up = preferences
                    .as_ref()
                    .and_then(|value| value.get("startUpAction"))
                    .and_then(|value| value.as_str())
                    .unwrap_or("restoreAll");
                let start_up = commands::image_access::normalize_startup_action(start_up);
                let expected_project = match start_up {
                    "folder" => preferences
                        .as_ref()
                        .and_then(|value| value.get("defaultDirectoryToOpen"))
                        .and_then(|value| value.as_str())
                        .map(str::to_owned),
                    "restoreAll" | "openLastFolder" => std::fs::read_to_string(&session_path)
                        .ok()
                        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
                        .and_then(|value| {
                            value
                                .get("project")
                                .and_then(|value| value.as_str())
                                .map(str::to_owned)
                        }),
                    _ => None,
                };
                let expected_image_folder = preferences
                    .as_ref()
                    .and_then(|value| value.get("imageFolderPath"))
                    .and_then(|value| value.as_str());
                commands::image_access::restore(
                    &restore_handle.state::<commands::image_access::ImageAccess>(),
                    start_up,
                    expected_project.as_deref(),
                    expected_image_folder,
                );
            });
            app.manage(data);
            let menu = menu::build_menu(app.handle())?;
            app.set_menu(menu)?;
            startup::trace("menu built");

            Ok(())
        })
        .on_window_event(|window, event| match event {
            // Save while the window still exists: `RunEvent::Exit` fires after
            // the window is gone, which would leave nothing to measure.
            tauri::WindowEvent::CloseRequested { .. } => {
                window::save(&window.app_handle().clone());
            }
            // A window quit while maximized or full-screen reports the screen
            // instead of the rectangle the user chose, so keep the last
            // free-floating one current as it changes.
            // The OS drag source is the user's selection, so a dropped
            // Markdown document may authorize its own directory, and a dropped
            // image is an explicit file selection (never a renderer claim).
            tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) => {
                if let Some(access) = window
                    .app_handle()
                    .try_state::<commands::image_access::ImageAccess>()
                {
                    for path in paths {
                        access.authorize_document(&path.to_string_lossy());
                        let _ = access.allow_file(path);
                        commands::image_access::remember_document(path);
                        commands::image_access::remember_file(path);
                    }
                }
            }
            tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Moved(_) => window::track(window),
            // The editor is the first window a quit closes; once it is gone the
            // rest of the quit continues here.
            tauri::WindowEvent::Destroyed => {
                window::finish_quit(&window.app_handle().clone(), window.label());
                // The watcher outlives the window, so the only honest moment to
                // drop it is here. Doing it from the renderer meant a close that
                // failed had already stopped the watch.
                if window::is_editor_window(window.label()) {
                    commands::watcher::unwatch_open_files(window.app_handle().clone());
                }
            }
            _ => {}
        })
        .on_menu_event(|app, event| {
            menu::handle_menu_event(app, event.id().as_ref());
        })
        .invoke_handler(tauri::generate_handler![
            startup::startup_trace,
            startup::startup_log_path,
            // Files another launch queued; the editor pulls them once its
            // listeners are registered, which a pushed event cannot guarantee.
            commands::boot::take_pending_open_files,
            // The preferences window shares the editor's WebView2 data directory,
            // so it has to be built on this side.
            window::open_settings_window,
            // Geometry is written before the editor destroys itself; the exit
            // hook alone is too late once the window is gone.
            window::remember_window_state,
            window::remember_splash_theme,
            // A quit the user cancelled must not linger: the next plain close
            // of the editor would take the settings window down with it.
            window::cancel_quit,
            commands::drafts::draft_write,
            commands::drafts::draft_remove,
            commands::drafts::draft_list,
            // fs::* — mirror of the mt::fs:: channels
            commands::fs::is_file,
            commands::fs::is_directory,
            commands::fs::path_exists,
            commands::fs::is_executable,
            commands::fs::read_file,
            commands::history::write_file,
            commands::history::history_list,
            commands::history::history_stamp,
            commands::history::history_read,
            commands::history::history_checkpoint,
            commands::history::history_clear,
            commands::history::history_export,
            commands::fs::output_file,
            // Merges a preference patch into the stored file, so two windows
            // writing at once do not replace each other's keys.
            commands::fs::merge_json_file,
            commands::fs::prune_json_file,
            commands::fs::ensure_dir,
            commands::fs::empty_dir,
            commands::fs::copy_path,
            commands::attachment::copy_image_attachment,
            commands::fs::move_path,
            commands::fs::move_open_document,
            commands::fs::unlink,
            commands::fs::trash_item,
            commands::fs::readdir,
            commands::fs::readdir_kinds,
            commands::fs::stat,
            // Loading a markdown document: encoding detection, BOM stripping
            // and line-ending normalisation, which `read_file` does not do.
            commands::markdown::read_markdown_file,
            // project tree
            commands::project::scan_project,
            // project-wide search (replaces the bundled ripgrep binary)
            commands::search::rg_start,
            commands::search::rg_cancel,
            // filesystem watching for the sidebar tree
            commands::watcher::watch_project,
            commands::watcher::unwatch_project,
            commands::watcher::watch_open_files,
            // paths::*
            commands::paths::is_image,
            commands::paths::is_same_path,
            // Preview/upload authorization for local images
            commands::image_access::image_access_allow_local_copy,
            commands::image_access::pick_image_path,
            commands::image_access::image_access_files,
            commands::image_access::image_access_startup_mismatch,
            commands::image_access::image_access_ready,
            commands::image_access::image_access_wait_ready,
            commands::image_access::pick_image_folder,
            commands::image_access::pick_markdown_file,
            commands::image_access::pick_save_path,
            commands::image_access::pick_project_folder,
            commands::image_access::pick_default_directory,
            // cmd::*
            commands::cmd::command_exists,
            commands::cmd::pandoc_to_markdown,
            // PicGo uploader — talks to PicGo's own local upload server
            commands::picgo::picgo_status,
            commands::picgo::picgo_upload,
            commands::picgo::picgo_test_upload,
            // PicGo-Core uploader — runs the CLI the user installed
            commands::picgo_core::pick_picgo_core_path,
            commands::picgo_core::picgo_core_probe,
            commands::picgo_core::picgo_core_upload,
            commands::picgo_core::picgo_core_test_upload,
            // Read-only recovery of the picker/probe state for the panel.
            commands::picgo_core::picgo_core_session_status,
            // boot
            commands::boot::boot_info,
            commands::boot::load_locale,
            // custom top menu bar (frameless Windows/Linux)
            menu::dispatch_menu,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Folira")
        .run(|app, event| {
            // Written once, on the way out, while the window still reports the
            // geometry the user last saw. `ExitRequested` runs before the
            // windows are torn down, so a quit from the menu — which destroys
            // them without a close request — still gets one measurement.
            match event {
                // A quit from the app menu never asks the editor about unsaved
                // work, so hold the exit and let its own close handshake decide.
                //
                // Only two paths produce this event (tauri 2.12.5): the last
                // window being destroyed, and `AppHandle::exit`. The order is
                // load-bearing — `on_event_loop_event` drops the window from the
                // manager before this fires, which is why `veto_exit` sees no
                // editor once the close handshake has finished. Re-check that
                // order when bumping the tauri version: if it flips, closing the
                // last window would re-enter the close handshake.
                tauri::RunEvent::ExitRequested { api, .. } => {
                    window::save(app);
                    if window::veto_exit(app) {
                        api.prevent_exit();
                    }
                }
                tauri::RunEvent::Exit => window::save(app),
                _ => {}
            }
        });
}
