// third-party-notices.mjs の、テストから使う物の型（tests は TypeScript なので）。
export const outputPath: string;
export const lockFiles: string[];
export function lockedParts(file: string, content: string): string[];
export function lockFingerprint(base?: string): string;
export function withoutEmails(body: string): string;
