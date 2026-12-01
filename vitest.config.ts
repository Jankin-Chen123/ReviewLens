import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: [
      'apps/api/src/**/*.test.ts',
      'packages/contracts/src/**/*.test.ts',
    ],
    testTimeout: 15000,
  },
});
