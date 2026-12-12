/** @type {import('vitest/config').ViteUserConfig} */
module.exports = {
  test: {
    environment: 'node',
    include: ['bench/**/*.test.ts'],
    exclude: ['bench/tmp/**', '**/node_modules/**'],
    testTimeout: 600_000,
    hookTimeout: 600_000,
    fileParallelism: false,
  },
};
