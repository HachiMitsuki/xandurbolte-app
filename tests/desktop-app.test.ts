import { afterEach, describe, expect, it, vi } from 'vitest';
import { isDesktopApp } from '../src/client/desktop-app';

afterEach(() => vi.unstubAllGlobals());

describe('パソコン版の窓の判定', () => {
  it('window がない環境では false', () => {
    vi.stubGlobal('window', undefined);
    expect(isDesktopApp()).toBe(false);
  });

  it('通常の Web ブラウザーでは false', () => {
    vi.stubGlobal('window', {});
    expect(isDesktopApp()).toBe(false);
  });

  it.each([
    { __TAURI_INTERNALS__: {} },
    { __TAURI__: {} },
    { __TAURI_INTERNALS__: {}, __TAURI__: {} },
  ])('Tauri の目印があれば true (%j)', (desktopWindow) => {
    vi.stubGlobal('window', desktopWindow);
    expect(isDesktopApp()).toBe(true);
  });
});
