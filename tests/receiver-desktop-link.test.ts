// receiver/xandurbolte-receiver.ps1 (the older PowerShell receiver) checks that a program opens claude:// links
// (the Claude desktop app) before it opens one: on a PC without it, Windows showed a dialog after every request
// (seen in Windows Sandbox on 2026-12-18). These tests run the real functions, taken out of the script by
// tests/receiver-desktop-link.harness.ps1. Skipped where PowerShell 7 or Windows is missing (the harness says so).
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const harness = fileURLToPath(new URL('./receiver-desktop-link.harness.ps1', import.meta.url));

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

const hasPwsh = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], { encoding: 'utf8' }).status === 0;

describe.skipIf(!hasPwsh)('receiver/xandurbolte-receiver.ps1 desktop app check', () => {
  it('opens no claude:// link when no program would open it, and still opens it when the app is there', () => {
    const run = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', harness], { encoding: 'utf8', timeout: 60_000 });
    const raw = `${run.stdout ?? ''}${run.stderr ?? ''}`;
    const line = raw.split('\n').filter((text) => text.startsWith('RESULT_JSON=')).pop();
    expect(line, raw.slice(0, 2000)).toBeDefined();
    const parsed = JSON.parse((line as string).slice('RESULT_JSON='.length)) as { skipped: boolean; checks: Check[] };
    if (parsed.skipped) return;
    expect(parsed.checks.length, 'the harness reported no checks').toBeGreaterThan(0);
    const failed = parsed.checks.filter((check) => !check.ok).map((check) => `${check.name} -- ${check.detail}`);
    expect(failed).toEqual([]);
  }, 60_000);
});
