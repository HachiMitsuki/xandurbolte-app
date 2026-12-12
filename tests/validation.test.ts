import { describe, expect, it } from 'vitest';
import { parseAllowedEmails, readCredentials } from '../src/server/validation';

describe('許可リスト', () => {
  it('カンマで分割し、前後空白・大小文字・空の項目・重複を無視する', () => {
    expect([...parseAllowedEmails(' YOU@EXAMPLE.COM , ,you@example.com, ')]).toEqual(['you@example.com']);
  });
  it.each([undefined, '', ' , \n, '])('空の設定では誰も許可しない (%s)', (value) => {
    expect(parseAllowedEmails(value).size).toBe(0);
  });
});

describe('入力検査', () => {
  it('メールの前後空白を除き小文字にし、パスワードはそのまま扱う', () => {
    expect(readCredentials({ email: ' YOU@EXAMPLE.COM ', password: '  test-password  ' }))
      .toEqual({ email: 'you@example.com', password: '  test-password  ' });
  });
  it.each([10, 200])('パスワードの境界 %i 文字を許可する', (length) => {
    expect(readCredentials({ email: 'you@example.com', password: 'a'.repeat(length) })).not.toBeNull();
  });
  it.each([0, 9, 201])('パスワード %i 文字を拒否する', (length) => {
    expect(readCredentials({ email: 'you@example.com', password: 'a'.repeat(length) })).toBeNull();
  });
  it.each([null, [], {}, { email: 'invalid', password: 'test-password' }, { email: 'you@example.com', password: 1234567890 }])
    ('不正な入力を拒否する (%j)', (value) => { expect(readCredentials(value)).toBeNull(); });
});
