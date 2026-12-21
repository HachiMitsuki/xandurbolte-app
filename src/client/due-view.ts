/** 日付だけの値なので、端末の時差で曜日がずれないようにする。 */
export function dueChipLabel(value: string, now = new Date()): string {
  const date = new Date(value);
  const year = date.getUTCFullYear();
  const prefix = year === now.getFullYear() ? '' : year + '/';
  const weekday = '日月火水木金土'[date.getUTCDay()];
  return `${prefix}${date.getUTCMonth() + 1}/${date.getUTCDate()}（${weekday}）`;
}
