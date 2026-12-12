export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function parseAllowedEmails(value: string | undefined): Set<string> {
  return new Set((value ?? '').split(',').map(normalizeEmail).filter(Boolean));
}

export function readCredentials(value: unknown): { email: string; password: string } | null {
  if (!value || typeof value !== 'object' || !('email' in value) || !('password' in value)
    || typeof value.email !== 'string' || typeof value.password !== 'string') return null;
  const email = normalizeEmail(value.email);
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    || value.password.length < 10 || value.password.length > 200) return null;
  return { email, password: value.password };
}
