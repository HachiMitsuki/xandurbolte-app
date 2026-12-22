export function describeCredential(value: string | undefined) {
  if (value === undefined) return 'none';
  if (value.includes(',') || /\bbearer\b.*\bbearer\b/i.test(value)) return 'multiple';
  if (/^basic(?:\s|$)/i.test(value)) return 'basic';
  if (!/^bearer(?:\s|$)/i.test(value)) return 'other';
  return /^bearer\s+(xb[kor])_/i.exec(value)?.[1]?.toLowerCase() ?? 'bearer_other';
}

// 別のヘッダーに転記された認証情報やクエリも、切り詰める前に除く。
function sensitive(value: string) {
  return /xb[kor]_|xb_session=|(?:^|[^a-z0-9_-])(?:[a-z0-9_-]{43}|[a-f0-9]{64})(?![a-z0-9_-])|@|\?|(?:basic|bearer)\s|(?:cookie|password|secret|code|code_verifier|token)\s*[:=]/i.test(value);
}

export function originHost(origin: string | undefined) {
  if (origin === undefined) return 'none';
  if (origin === 'null') return 'null';
  try {
    const host = new URL(origin).hostname;
    return host && !sensitive(host) ? host : 'invalid';
  } catch {
    return 'invalid';
  }
}

export function safeUserAgent(ua: string | undefined) {
  if (ua === undefined) return 'none';
  if (sensitive(ua)) return '[redacted]';
  return ua.slice(0, 80).replace(/[^\x20-\x7e]/g, '?');
}

export function describeClient(id: string) {
  if (!id) return 'none';
  return /^https:\/\//i.test(id) ? originHost(id) : 'registered';
}

export function describeGrant(grant: string | null) {
  if (grant === null) return 'none';
  return grant === 'authorization_code' || grant === 'refresh_token' ? grant : 'other';
}
