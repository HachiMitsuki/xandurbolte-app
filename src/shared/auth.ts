export interface PublicUser {
  id: string;
  email: string;
}

/**
 * ログイン・登録・me が返す、画面用のユーザー。
 * trusted は「持ち主が費用と鍵を預けている人」。登録を開いている（SIGNUP_MODE=open）サーバーでは、
 * 許可リスト（ALLOWED_EMAILS）のメールの人だけ true。登録を開いていないサーバーでは全員 true
 * （今までと同じく、入れた人は更新の帯・Grok・文字起こしを使える）。
 * false の人には、新しい版にする帯などの持ち主向けの機能を画面に出さず、サーバーも断る。
 */
export interface SessionUser extends PublicUser {
  trusted: boolean;
  /** 「PCとつなぐ」ゴールの ID（まだ無ければ null）。 */
  connect_goal_id: string | null;
  /** 「PCとつなぐ」ゴールを用意する手続きを済ませたか（上限で作れなかった場合も true）。 */
  connect_goal_offered: boolean;
  /** 使い方のチュートリアル。1〜5＝次に出す画面・0＝見終わったか飛ばした・null＝前から登録している人。 */
  tutorial_step: number | null;
}

export interface AuthResponse {
  user: SessionUser;
}

/** ログイン前に画面が読む、登録まわりの設定。GET /api/auth/config。 */
export interface AuthConfig {
  /** open＝だれでも登録できる（規約への同意つき）。restricted＝許可リストか招待だけ（今までどおり）。 */
  signup: 'open' | 'restricted';
  /** 利用規約とプライバシーの案内の住所（同じサーバーの中）。 */
  terms_url: string;
  turnstile_site_key?: string;
}
