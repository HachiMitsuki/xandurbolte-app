import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';
import { startThemeSync } from './theme';
import { scrubDesktopConnectLocation } from './desktop-connect';

// ふつうのブラウザや古いパソコン版で /desktop-connect が開いたとき、# 以降（鍵）をすぐ住所と履歴から消す。
scrubDesktopConnectLocation(window.location, window.history);

startThemeSync(window);
createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
