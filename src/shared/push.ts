// スマホへの通知（FCM）の約束の形。サーバー（src/server）・画面（src/client）・Android 版（desktop/src-tauri/gen/android）で同じ形を使う。
// 設計の正本はゴール「知らせ箱の知らせをスマホアプリに通知して取りこぼしを無くす」（69fb53d1-d914-4a8a-9024-75c706355af7）の本文。
import type { RequestEventKind, RequestStatus } from './claude-requests';

/** 通知を受け取る端末の種類。今は Android 版だけ。 */
export const pushPlatforms = ['android'] as const;
export type PushPlatform = typeof pushPlatforms[number];
export const isPushPlatform = (value: unknown): value is PushPlatform => typeof value === 'string' && (pushPlatforms as readonly string[]).includes(value);
/** FCM の登録トークンの長さの上限（実物は 150〜200 字ほど。余裕を持たせる）。 */
export const pushTokenMax = 4096;

/** 送り直しの間（分）。attempts 回目の失敗のあと、この表の attempts-1 番目（表の外は最後の値）だけ待つ。 */
export const pushRetryMinutes = [1, 2, 5, 15, 30, 60, 120, 240, 480, 720] as const;
/** 知らせができてからこの時間（分）たっても届かなければ「届けられなかった」（failed）にする。 */
export const pushGiveUpMinutes = 24 * 60;
/** 429（混んでいる）で Retry-After が無いときに待つ最短の秒数（FCM の決まり）。 */
export const pushRateLimitMinSeconds = 60;
/** 送り中（sending）にした行の持ち時間（秒）。過ぎたらほかの見回りが取り直せる。 */
export const pushSendingLeaseSeconds = 120;
/** 見回り（tick）の間（秒）。この間に 2 回は動かさない。 */
export const pushTickSeconds = 55;

/**
 * 返事待ちのリマインド。依頼がまだ返事待ち（waiting）のあいだだけ送る。
 * 見ていない: 知らせができてから 30 分・2 時間・8 時間、そのあとは 1 日ごと（7 日まで）。
 * 見た（seen_at あり）けれど返事待ちのまま: 見てから 1 日ごと（7 日まで）。
 * reminder_no は、見ていないときの 30 分・2 時間・8 時間が 1・2・3、日ごとの分は 10 + 日数（1〜7）。
 * 見回りが止まっていた間の分はまとめて送らず、いちばん新しい 1 回だけ送る。
 */
export const pushReminderEarlyMinutes = [30, 120, 480] as const;
export const pushReminderDailyMinutes = 24 * 60;
export const pushReminderMaxDays = 7;

/** 通知の中身（FCM の data・値はすべて文字列）。Android 版はこの形だけを受け付ける。 */
export interface PushData {
  /** request_event＝知らせ箱の知らせ／reminder＝返事待ちのリマインド／test＝試し。 */
  type: 'request_event' | 'reminder' | 'test';
  /** 知らせの番号（test は空）。開いたときに「見た」印を付けるのに使う。 */
  seq: string;
  request_id: string;
  goal_id: string;
  /** グループのゴールならグループの ID（個人のゴールは空）。 */
  team_id: string;
  /** 知らせの種類（test は空）。 */
  kind: RequestEventKind | '';
  /** 通知の題（100 字まで）。 */
  title: string;
  /** 通知の本文（400 字まで）。 */
  body: string;
  /** 同じ依頼の通知を 1 つにまとめる印（request-<依頼ID>。test は test）。 */
  tag: string;
}
export const pushTitleMax = 100;
export const pushBodyMax = 400;

/** 通知を押したときに開く先。Android 版が takeOpenTarget() で JSON にして渡す。 */
export interface PushOpenTarget {
  goal_id: string;
  request_id: string;
  /** グループのゴールならグループの ID（個人は空）。 */
  team_id: string;
  /** 知らせの番号（無ければ空）。 */
  seq: string;
}

/**
 * Android 版がページに渡す窓口（window.XandurbolteAndroid）。ページは無いときも動く（ブラウザ・パソコン版）。
 * 通知を押して新しく開く先ができたら window に 'xandurbolte-open'、トークンが届いた・変わったら 'xandurbolte-token' を出す。
 */
export interface AndroidPushBridge {
  /** FCM の登録トークン。まだ無い・通知の設定が無い版は空。 */
  pushToken(): string;
  /** この版に通知の設定（Firebase）が入っているか。 */
  pushConfigured(): boolean;
  /** スマホの設定で通知が許されているか。 */
  notificationsEnabled(): boolean;
  /** 通知の許可を求める（Android 13 以降の確認の窓）。 */
  requestNotificationPermission(): void;
  /** スマホの、このアプリの通知の設定画面を開く。 */
  openNotificationSettings(): void;
  /** 通知を押して開く先（PushOpenTarget の JSON）。無ければ空。読んだら消える。 */
  takeOpenTarget(): string;
}
/** スマホで依頼に署名できるか: ready（鍵あり）／nokey（鍵を作れば署名できる）／unavailable（この端末ではできない）。 */
export type AndroidSigningState = 'ready' | 'nokey' | 'unavailable';

/**
 * Android 版の依頼の署名の窓口（署名に対応した版だけにある・同じ XandurbolteAndroid の上）。
 * 署名する中身と鍵はページに渡さない。開いたアプリの画面がサーバーから中身を取り直し、指紋か顔で署名する。
 */
export interface AndroidSigningBridge {
  signingState(): AndroidSigningState;
  /** 依頼の署名の画面を開く。 */
  openSign(requestId: string): void;
  /** この端末の登録（鍵を作る・見本を届ける）の画面を開く。 */
  openSigner(): void;
}

export const androidBridgeName = 'XandurbolteAndroid';
export const androidOpenEvent = 'xandurbolte-open';
export const androidTokenEvent = 'xandurbolte-token';

/** 送る予定の表の 1 行の様子。 */
export type PushDeliveryStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'skipped';

export interface PushDevice {
  id: string;
  platform: PushPlatform;
  created_at: string;
  updated_at: string;
  last_sent_at: string | null;
  disabled_at: string | null;
  /** 止めた理由（removed＝ログアウトなどで外した／unregistered＝Google が「このスマホはもう無い」と返した）。 */
  disabled_reason: string | null;
}

/** アプリの「見ていない知らせ」の 1 件（GET /api/push/inbox）。 */
export interface PushInboxEvent {
  seq: number;
  request_id: string;
  goal_id: string;
  goal_title: string;
  team_id: string | null;
  machine_name: string;
  kind: RequestEventKind;
  summary: string;
  created_at: string;
  /** 依頼の今の状態（返事待ちのままか、などを出すため）。 */
  request_status: RequestStatus | null;
}
export interface PushInbox { events: PushInboxEvent[]; more: boolean }

/** GET /api/push/status。 */
export interface PushStatus {
  /** サーバーに FCM の鍵が入っているか。 */
  configured: boolean;
  devices: PushDevice[];
  /** 直近 24 時間に届けられなかった（failed）数。 */
  failed_24h: number;
  /** まだ送っていない・送り直し待ちの数。 */
  pending: number;
}
