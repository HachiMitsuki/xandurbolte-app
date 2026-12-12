import type { GoalPatch } from '../shared/goals';

export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validText(value: unknown, min: number, max: number): value is string {
  return typeof value === 'string' && !value.includes('\0') && [...value].length >= min && [...value].length <= max;
}

export function validDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function readGoalPatch(value: unknown): GoalPatch | null {
  if (!isObject(value) || Object.keys(value).some((key) => !['title', 'ideal', 'body', 'status', 'due_date', 'completed'].includes(key))) return null;
  const result: GoalPatch = {};
  if ('title' in value) {
    if (typeof value.title !== 'string' || !validText(value.title.trim(), 1, 128)) return null;
    result.title = value.title.trim();
  }
  if ('ideal' in value) {
    if (!validText(value.ideal, 0, 4000)) return null;
    result.ideal = value.ideal;
  }
  if ('body' in value) {
    if (!validText(value.body, 0, 100000)) return null;
    result.body = value.body;
  }
  if ('status' in value) {
    if (value.status !== 'none' && value.status !== 'doing') return null;
    result.status = value.status;
  }
  if ('due_date' in value) {
    if (value.due_date !== null && !validDate(value.due_date)) return null;
    result.due_date = value.due_date;
  }
  if ('completed' in value) {
    if (typeof value.completed !== 'boolean') return null;
    result.completed = value.completed;
  }
  return result;
}
