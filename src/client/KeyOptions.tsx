export function KeyOptions({ busy }: { busy: boolean }) {
  return <>
    <div className="terms-consent">
      <input id="key-can-request" type="checkbox" name="can_request" autoComplete="off" disabled={busy} />
      <label htmlFor="key-can-request">パソコンへの依頼も出せる</label>
    </div>
    <p className="field-hint">入れると、この鍵を持つ AI が、つないだパソコンの Claude Code・Codex を動かせます。</p>
    <label>期限<select name="expires_days" defaultValue="365" disabled={busy}>
      <option value="30">30 日</option>
      <option value="90">90 日</option>
      <option value="365">1 年</option>
      <option value="">期限なし</option>
    </select></label>
  </>;
}

export function readKeyOptions(form: HTMLFormElement) {
  const data = new FormData(form);
  const days = data.get('expires_days');
  return { can_request: data.has('can_request'), expires_days: days === '' ? null : Number(days) };
}
