export const minTreeWidth = 240;

// 境目の 9px と中身の 320px を残す。狭い窓で開いても保存値は縮めない。
export const maxTreeWidth = (screen: number) => Math.max(minTreeWidth, Math.floor(screen) - 9 - 320);

export function clampTreeWidth(width: number, screen: number) {
  return Math.max(minTreeWidth, Math.min(Math.round(width), maxTreeWidth(screen)));
}

export function readTreeWidth(value: string | null) {
  if (!value || !/^\d+$/.test(value)) return null;
  const width = Number(value);
  return Number.isSafeInteger(width) && width >= minTreeWidth ? width : null;
}
