import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { env } from 'node:process';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

export default defineConfig({
  plugins: [react()],
  cacheDir: '.cache/vite',
  define: {
    __APP_VERSION__: JSON.stringify(version),
    __APP_COMMIT__: JSON.stringify((env.CF_PAGES_COMMIT_SHA || env.WORKERS_CI_COMMIT_SHA || '').slice(0, 7)),
    __UPDATE_UPSTREAM__: JSON.stringify(env.UPDATE_UPSTREAM || 'HachiMitsuki/xandurbolte-app'),
    __UPDATE_BRANCH__: JSON.stringify(env.UPDATE_BRANCH || 'release'),
    __UPDATE_REPO_URL__: JSON.stringify(env.UPDATE_REPO_URL || ''),
  },
  server: {
    proxy: { '/api': { target: 'http://localhost:8788', changeOrigin: false }, '/mcp': { target: 'http://localhost:8788', changeOrigin: false } },
  },
});
