import { pushReminderDailyMinutes, pushReminderEarlyMinutes, pushReminderMaxDays } from '../shared/push';

export const reminderWindowMinutes = pushReminderMaxDays * pushReminderDailyMinutes;

/** いま送る回だけを返す。見たら短い間隔の分はやめ、見た時刻から丸 1 日ずつ待つ。 */
export function reminderNo(createdAt: string, seenAt: string | null, now: string): number | null {
  const age = (Date.parse(now) - Date.parse(createdAt)) / 60000;
  if (age > reminderWindowMinutes || age < 0) return null;
  const elapsed = seenAt ? (Date.parse(now) - Date.parse(seenAt)) / 60000 : age;
  const days = Math.floor(elapsed / pushReminderDailyMinutes);
  if (days >= 1) return 10 + days;
  if (seenAt) return null;
  const index = pushReminderEarlyMinutes.findLastIndex((minutes) => age >= minutes);
  return index < 0 ? null : index + 1;
}
