import { describe, expect, it, vi } from 'vitest';
import { desktopConnectUrl, desktopNonce, scrubDesktopConnectLocation } from '../src/client/desktop-connect';

const nonce = 'a1'.repeat(32);
const code = 'xbc_' + 'A'.repeat(43);
describe('パソコン版でつなぐボタンの部品', () => {
  it('合言葉は 64 字の 16 進だけを受け取る', () => {
    expect(desktopNonce({ __XANDURBOLTE_DESKTOP__: { v: 1, nonce } })).toBe(nonce);
    expect(desktopNonce({})).toBeNull();
    expect(desktopNonce(undefined)).toBeNull();
    expect(desktopNonce({ __XANDURBOLTE_DESKTOP__: { v: 1, nonce: 'abc' } })).toBeNull();
    expect(desktopNonce({ __XANDURBOLTE_DESKTOP__: { v: 1, nonce: nonce.toUpperCase() } })).toBeNull();
    expect(desktopNonce({ __XANDURBOLTE_DESKTOP__: 'x' })).toBeNull();
  });
  it('移動先は鍵と合言葉が正しい形のときだけ作る', () => {
    expect(desktopConnectUrl(code, nonce)).toBe(`/desktop-connect#code=${code}&n=${nonce}`);
    expect(desktopConnectUrl('xbc_short', nonce)).toBeNull();
    expect(desktopConnectUrl(code + 'x', nonce)).toBeNull();
    expect(desktopConnectUrl(code, 'zz')).toBeNull();
    expect(desktopConnectUrl(code, nonce + '&x=1')).toBeNull();
  });
  it('/desktop-connect が開いたら # 以降を消す。ほかの道では何もしない', () => {
    const history = { replaceState: vi.fn() };
    expect(scrubDesktopConnectLocation({ pathname: '/desktop-connect' }, history)).toBe(true);
    expect(history.replaceState).toHaveBeenCalledWith(null, '', '/');
    history.replaceState.mockClear();
    expect(scrubDesktopConnectLocation({ pathname: '/' }, history)).toBe(false);
    expect(history.replaceState).not.toHaveBeenCalled();
  });
});
