fn main() {
    // 住所を保存する命令などを、アプリの中のページ（local）だけに許すため、許可の名前を作る。
    // 許可は capabilities/default.json（local: true）で付ける。サーバーのページには付けない。
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "get_server_url",
                "save_server_url",
                "return_to_server",
            ]),
        ),
    )
    .expect("tauri の組み立ての準備に失敗しました。");
}
