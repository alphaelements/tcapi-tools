mod bus_commands;
mod commands;
mod events;
#[cfg(all(test, unix))]
mod fake_device;
mod instances;
mod state;

use std::sync::{Arc, Mutex};

use state::{AppInner, SharedState};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let shared: SharedState = Arc::new(Mutex::new(AppInner::default()));
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(shared)
        .invoke_handler(tauri::generate_handler![
            commands::discover,
            commands::connect,
            commands::disconnect,
            commands::get_version,
            commands::get_caps,
            commands::get_info,
            commands::set_device_number,
            commands::read_inputs,
            commands::write_outputs,
            commands::read_state,
            commands::subscribe,
            commands::map_get,
            commands::map_replace,
            commands::map_apply_file,
            instances::map_apply_instances,
            bus_commands::spi_caps,
            bus_commands::spi_cfg,
            bus_commands::spi_xfer,
            bus_commands::i2c_caps,
            bus_commands::i2c_cfg,
            bus_commands::i2c_xfer,
            bus_commands::i2c_scan,
            bus_commands::uart_caps,
            bus_commands::uart_cfg,
            bus_commands::uart_send,
            bus_commands::uart_rx,
            commands::map_usage,
            commands::map_fn,
            commands::caps_fn,
            commands::pwm_set,
            commands::servo_set,
            commands::clk_set,
            commands::fn_start,
            commands::fn_stop,
            commands::fn_state,
            commands::shift_set,
            commands::shift_state,
            commands::map_save,
            commands::map_default,
            commands::map_load_toml,
            commands::pattern_load,
            commands::pattern_load_toml,
            commands::pattern_run,
            commands::pattern_stop,
            commands::pattern_status,
            commands::pattern_reset,
            commands::system_reset,
            commands::bootsel_reset,
            commands::wdog,
            commands::get_safety,
            commands::failsafe_clear,
            commands::outputs_reset,
            commands::excl_set,
            commands::excl_clear,
            commands::excl_get,
            commands::usbsafe,
            commands::safety_load_toml,
            commands::apply_safety,
            commands::ts_arm,
            commands::ts_get,
            commands::ts_disarm,
            commands::sync_arm,
            commands::sync_master,
            commands::sync_start,
            commands::sync_stop,
            commands::sync_status,
            commands::sync_period,
            commands::sync_disarm,
            commands::raw_command,
            commands::write_text_file,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
