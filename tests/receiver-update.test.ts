// receiver/update.ps1 (the receiver's replace tool) is a PowerShell script for Windows. These tests run
// the real script as a child process through tests/receiver-update.harness.ps1: only the three wrappers
// around the task scheduler are fake, the old receiver and the kept hidden console are real pwsh
// processes. Skipped where PowerShell 7 or Windows is missing (the harness says so).
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const harness = fileURLToPath(new URL('./receiver-update.harness.ps1', import.meta.url));
const updateScript = fileURLToPath(new URL('../receiver/update.ps1', import.meta.url));

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

interface Outcome {
  skipped: boolean;
  checks: Check[];
  raw: string;
}

const hasPwsh = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], { encoding: 'utf8' }).status === 0;

function runScenario(scenario: string): Outcome {
  const run = spawnSync(
    'pwsh',
    ['-NoProfile', '-NonInteractive', '-File', harness, '-Scenario', scenario, '-UpdateScript', updateScript],
    { encoding: 'utf8', timeout: 90_000 },
  );
  const raw = `${run.stdout ?? ''}${run.stderr ?? ''}`;
  const line = raw.split('\n').filter((text) => text.startsWith('RESULT_JSON=')).pop();
  if (!line) return { skipped: false, checks: [{ name: 'the harness printed a result', ok: false, detail: raw.slice(0, 2000) }], raw };
  const parsed = JSON.parse(line.slice('RESULT_JSON='.length)) as { skipped: boolean; checks: Check[] };
  return { skipped: parsed.skipped, checks: parsed.checks, raw };
}

function expectAllChecks(scenario: string): void {
  const outcome = runScenario(scenario);
  if (outcome.skipped) return;
  expect(outcome.checks.length, 'the harness reported no checks').toBeGreaterThan(0);
  const failed = outcome.checks.filter((check) => !check.ok).map((check) => `${check.name} -- ${check.detail}`);
  expect(failed).toEqual([]);
}

describe.skipIf(!hasPwsh)('receiver/update.ps1', () => {
  it('counts only a receiver loop as a receiver, not the kept hidden console (-RemoteJob)', () => {
    expectAllChecks('command-lines');
  }, 60_000);

  it('replaces the receiver and starts it again', () => {
    expectAllChecks('plain-update');
  }, 90_000);

  it('goes on with the update while a kept hidden console is open, and leaves that console open', () => {
    expectAllChecks('kept-console-update');
  }, 90_000);

  it('does not leave the task stopped when the old receiver does not end', () => {
    expectAllChecks('old-receiver-stays');
  }, 90_000);

  it('does not start a second receiver next to an old one that runs in another Windows session', () => {
    expectAllChecks('old-receiver-other-session');
  }, 90_000);

  it('leaves a task that is still running as it is when the stop did not take', () => {
    expectAllChecks('task-stays-running');
  }, 90_000);

  it('puts the old receiver back and starts it when the new one will not start', () => {
    expectAllChecks('new-receiver-wont-start');
  }, 90_000);

  it('starts the task again when the copy fails after the task was stopped', () => {
    expectAllChecks('failed-copy');
  }, 90_000);

  it('stops nothing while a request is running', () => {
    expectAllChecks('request-running');
  }, 90_000);

  it('updates when no receiver is running', () => {
    expectAllChecks('receiver-not-running');
  }, 90_000);
});
