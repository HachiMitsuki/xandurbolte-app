function errorMessages(error: unknown): string[] {
  const messages: string[] = [];
  const seen = new Set<object>();
  while (typeof error === 'object' && error !== null && !seen.has(error)) {
    seen.add(error);
    const entry = error as { message?: unknown; cause?: unknown };
    if (typeof entry.message === 'string') messages.push(entry.message.toLowerCase());
    error = entry.cause;
  }
  return messages;
}

export function dailyLimitMessage(error: unknown): string | null {
  const message = errorMessages(error).join(' ');
  if (!message.includes('limit') || (!message.includes('daily') && !message.includes('free tier'))) return null;
  const operation = message.includes('write') || message.includes('written') ? '書き込み' : '読み取り';
  return `今日のデータベースの${operation}上限に達しました。日本時間の午前9時ごろに戻ります。`;
}

export function logUnexpectedError(error: unknown): void {
  // エラー本体・stack・cause・リクエストは出さず、メッセージ中の値も伏せる。
  const name = error instanceof Error ? error.name.replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 100) : 'UnknownError';
  const message = error instanceof Error ? error.message
    .replace(/\b(?:authorization|cookie|set-cookie|password|token|secret|key|key_hash|body|ideal|text|title|query|values|params|bindings)\s*[:=][\s\S]*/gi, '[redacted]')
    .replace(/\b(?:SELECT|INSERT INTO|UPDATE|DELETE FROM|WITH RECURSIVE)\s[\s\S]*/gi, '[SQL redacted]')
    .replace(/\bBearer\s+\S+|\bxb[kmic]_[A-Za-z0-9_-]+|\bxb_session=[^\s;]+/gi, '[redacted]')
    .replace(/'[^']*'|"[^"]*"|`[^`]*`/g, '[redacted]')
    .slice(0, 300) : 'Unexpected error';
  console.error(name, message);
}
