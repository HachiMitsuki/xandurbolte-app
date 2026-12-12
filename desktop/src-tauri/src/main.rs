// Windows のリリース版ではコンソールの黒い窓を表示しない。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    xandurbolte_desktop_lib::run();
}
