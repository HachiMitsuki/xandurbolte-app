const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** 1 バイトの下 5 ビットを 1 文字にする。25 文字で 125 ビット。 */
export function createRecoveryCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(25));
  return Array.from(bytes, (byte) => alphabet[byte & 31]).join('').match(/.{5}/g)!.join('-');
}

export function normalizeRecoveryCode(code: string): string | null {
  const value = code.normalize('NFKC').replace(/[\s-]/g, '');
  if (!/^[A-Za-z0-9]{25}$/.test(value)) return null;
  const normalized = value.toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1');
  return [...normalized].every((char) => alphabet.includes(char)) ? normalized : null;
}

/** 整えた 25 文字から、表に残す印を作る。 */
export async function hashRecoveryCode(normalized: string): Promise<string> {
  const data = new TextEncoder().encode('yuirelay-recovery|' + normalized);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
