import type { SignupLimits, UserRecord } from './types';

/**
 * 登録の上限（合計・1 日・同じ回線）を、ユーザーを足す INSERT の WHERE に入れる条件。
 * 数えることと足すことを 1 つの文にして、同時に申し込まれても上限を超えないようにする。
 * bind は signupLimitValues の順（10 個）。
 */
export const signupLimitCondition = `(? = 0 OR (SELECT COUNT(*) FROM users) < ?)
  AND (? = 0 OR (SELECT COUNT(*) FROM users WHERE created_at >= ?) < ?)
  AND (? = 0 OR ? IS NULL OR (SELECT COUNT(*) FROM users WHERE signup_ip_hash = ? AND created_at >= ?) < ?)`;

export const signupLimitValues = (limits: SignupLimits): (string | number | null)[] => [
  limits.total, limits.total,
  limits.daily, limits.dailySince, limits.daily,
  limits.hourly, limits.ipHash, limits.ipHash, limits.hourlySince, limits.hourly,
];

/** メモリ版: いまの人数で、もう 1 人足してよいか（D1 版の signupLimitCondition と同じ決まり）。 */
export function withinSignupLimits(users: Iterable<UserRecord>, limits: SignupLimits): boolean {
  const all = [...users];
  if (limits.total > 0 && all.length >= limits.total) return false;
  if (limits.daily > 0 && all.filter((user) => user.created_at >= limits.dailySince).length >= limits.daily) return false;
  if (limits.hourly > 0 && limits.ipHash !== null
    && all.filter((user) => user.signup_ip_hash === limits.ipHash && user.created_at >= limits.hourlySince).length >= limits.hourly) return false;
  return true;
}
