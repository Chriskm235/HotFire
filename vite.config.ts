import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  // Relative base so the built site works from any GitHub Pages sub-path.
  base: './',
  build: {
    target: 'es2022',
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL('./index.html', import.meta.url)),
        tests: fileURLToPath(new URL('./tests.html', import.meta.url)),
        gamemaster: fileURLToPath(new URL('./gamemaster.html', import.meta.url)),
        'example-postmessage': fileURLToPath(new URL('./examples/postmessage.html', import.meta.url)),
      },
    },
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    testTimeout: 120_000,
    hookTimeout: 60_000,
  },
});
