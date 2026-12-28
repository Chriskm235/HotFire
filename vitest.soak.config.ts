import { defineConfig } from 'vitest/config';

/** `npm run soak`: the long-running leak and slowdown check in test/soak.ts (not part of `npm test`). */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/soak.ts'],
    testTimeout: 3_600_000,
    execArgv: ['--expose-gc'],
  },
});
