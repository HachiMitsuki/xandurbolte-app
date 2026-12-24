// Minimal types for the Node 24 built-ins used by the SQLite tests.
// The project does not install @types/node; no runtime package is needed.
// Used by the push notification tests (only the three checks they call).
declare module 'node:assert/strict' {
  interface Assert {
    equal(actual: unknown, expected: unknown, message?: string): void;
    deepEqual(actual: unknown, expected: unknown, message?: string): void;
    ok(value: unknown, message?: string): asserts value;
    // security-headers.test.ts（2026-12-21 の PR #135）が使う。足すまで main の型の確かめ（npm run build）が落ちていた。
    match(value: string, regExp: RegExp, message?: string): void;
  }
  const assert: Assert;
  export default assert;
}

declare module 'node:fs' {
  export function readFileSync(path: URL, encoding: 'utf8'): string;
  // update.test.ts は encoding: 'utf8' も渡す（名前を文字で受け取るため）。
  export function readdirSync(path: URL, options?: { recursive?: boolean; encoding?: 'utf8' }): string[];
}

declare module 'node:process' {
  export const execPath: string;
}

// パスワードの作り直しのテストで、端末の署名と復旧コードの印を作る。
declare module 'node:crypto' {
  interface Hash {
    update(data: string): Hash;
    digest(): Uint8Array;
    digest(encoding: 'hex'): string;
  }
  export function createHash(algorithm: 'sha256'): Hash;
  interface PrivateKey { readonly type: 'private' }
  export function generateKeyPairSync(type: 'ec', options: { namedCurve: 'prime256v1' }): {
    privateKey: PrivateKey;
    publicKey: { export(options: { type: 'spki'; format: 'der' }): Uint8Array };
  };
  export function sign(algorithm: 'sha256', data: Uint8Array, key: PrivateKey): Uint8Array;
}

declare module 'node:child_process' {
  export function spawnSync(
    command: string,
    args: string[],
    options?: { encoding: 'utf8'; timeout?: number },
  ): { status: number | null; stdout: string | null; stderr: string | null };
  // clean-pc-check.test.ts が、Mac の点検の偽サーバーを動かすために使う。
  export function spawn(command: string, args: string[]): {
    stdout: { on(event: 'data', listener: (chunk: unknown) => void): void };
    kill(): boolean;
  };
}

declare module 'node:url' {
  export function fileURLToPath(url: URL | string): string;
}

// theme.test.ts で初期描画用のスクリプトを試すために使う。
declare module 'node:vm' {
  export function runInNewContext(code: string, contextObject?: object): unknown;
}

declare module 'node:sqlite' {
  export type SQLInputValue = string | number | bigint | null | Uint8Array;
  interface StatementSync {
    all(...values: SQLInputValue[]): Record<string, unknown>[];
    get(...values: SQLInputValue[]): Record<string, unknown> | undefined;
    run(...values: SQLInputValue[]): { changes: number | bigint };
  }
  export class DatabaseSync {
    constructor(path: string);
    exec(sql: string): void;
    prepare(sql: string): StatementSync;
    close(): void;
  }
}
