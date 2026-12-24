import { readFileSync, readdirSync } from 'node:fs';
import { expect, it } from 'vitest';
import { splitSqlStatements } from '../src/server/auto-migrate';

const reviewed = new Map([
  ['0013_claude_request_haiku_effort.sql', 'Haiku と作業量に対応するため、依頼を新しい表に移して入れ替えた。'],
  ['0022_request_signing.sql', '署名に対応するため、依頼とお知らせを移し、連番を引き継いで表を入れ替えた。'],
]);

// release-gate は足すだけと確認できた文だけを通す。ここでは既存データを壊し得る文を検出する。
function destructive(sql: string) {
  return splitSqlStatements(sql).some((statement) => {
    const code = statement.replace(/--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]/g,
      (token) => token.startsWith('--') || token.startsWith('/*') ? ' ' : '?')
      .replace(/\s+/g, ' ').trim().toUpperCase();
    // 外部キーの ON DELETE / ON UPDATE は更新文ではない。
    return /\bDROP (?:TABLE|COLUMN)\b|\bDELETE FROM\b|(?<!\bON )\bUPDATE\b|\bREPLACE\b/.test(code)
      || /\bPRAGMA (?:[\w?]+ *\. *)?WRITABLE_SCHEMA\b|\bALTER TABLE\b.*\bRENAME\b/.test(code);
  });
}

function check(name: string, sql: string) {
  if (!reviewed.has(name) && destructive(sql)) throw new Error(name + ' に既存データを変える文があります');
}

it('未確認の移行に壊す文がない', () => {
  const dir = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(dir).filter((file) => file.endsWith('.sql'))) {
    check(name, readFileSync(new URL(name, dir), 'utf8'));
  }
});

it.each([
  'drop/* note */table x', 'ALTER TABLE x DROP COLUMN a', 'DELETE FROM x',
  'WITH t AS (SELECT 1) UPDATE x SET a=0', 'REPLACE INTO x VALUES(1)', 'INSERT OR REPLACE INTO x VALUES(1)',
  'PRAGMA writable_schema=ON', 'PRAGMA main.writable_schema=1',
  'ALTER TABLE"x" RENAME TO y', 'ALTER TABLE x RENAME COLUMN a TO b',
])('新しい移行で拒否する文 %s', (sql) => {
  expect(() => check('9999_example.sql', 'SELECT 1; ' + sql)).toThrow('9999_example.sql');
});

it.each([
  'CREATE TABLE x (a REFERENCES y ON DELETE CASCADE ON UPDATE SET NULL)',
  'ALTER TABLE x ADD COLUMN "rename" TEXT', 'SELECT `DROP TABLE`, [UPDATE], "DELETE FROM"',
  "SELECT 'it''s; DROP TABLE x'; -- UPDATE x\n/* DELETE FROM x */ SELECT 1",
])('対象外の文 %s', (sql) => expect(destructive(sql)).toBe(false));
