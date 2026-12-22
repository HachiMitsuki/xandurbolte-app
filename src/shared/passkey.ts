/** 一覧と登録の返事に出すパスキー。公開鍵は返さない。 */
export interface PasskeyView {
  id: string;
  name: string;
  /** 登録した住所（ホスト名）。この住所でだけ使える。 */
  rp_id: string;
  created_at: string;
  last_used_at: string | null;
}
/** 登録で画面がサーバーに送る物（alg のほかは base64url）。 */
export interface PasskeyRegistration {
  name: string; id: string; client_data: string; auth_data: string; public_key: string; alg: number;
}
/** ログインで画面がサーバーに送る物（どれも base64url）。 */
export interface PasskeyAssertion {
  id: string; client_data: string; auth_data: string; signature: string; user_handle: string | null;
}
export interface PasskeyRegistrationOptions {
  challenge: string; rp_id: string; user: { id: string; name: string }; exclude: string[];
}
export interface PasskeyLoginOptions { challenge: string; rp_id: string }
