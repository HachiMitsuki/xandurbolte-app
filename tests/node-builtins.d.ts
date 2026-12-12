// Minimal types for the Node 24 built-ins used by the SQLite tests.
// The project does not install @types/node; no runtime package is needed.
declare module 'node:fs' {
  export function readFileSync(path: URL, encoding: 'utf8'): string;
  export function readdirSync(path: URL, options?: { recursive: boolean }): string[];
}

declare module 'node:child_process' {
  export function spawnSync(
    command: string,
    args: string[],
    options?: { encoding: 'utf8'; timeout?: number },
  ): { status: number | null; stdout: string | null; stderr: string | null };
}

declare module 'node:url' {
  export function fileURLToPath(url: URL | string): string;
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
