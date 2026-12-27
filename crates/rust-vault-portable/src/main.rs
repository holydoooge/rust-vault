#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    rust_vault_app_lib::run_portable(include_bytes!(concat!(env!("OUT_DIR"), "/portable.rgba")));
}
