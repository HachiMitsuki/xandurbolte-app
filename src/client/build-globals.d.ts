declare const __APP_VERSION__: string;
declare const __APP_COMMIT__: string;
declare const __UPDATE_UPSTREAM__: string;
declare const __UPDATE_BRANCH__: string;
declare const __UPDATE_REPO_URL__: string;

// @types/node を追加せず、Vite の設定で使う環境変数だけを宣言する。
declare module 'node:process' {
  export const env: Record<string, string | undefined>;
}
