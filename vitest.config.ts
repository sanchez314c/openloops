import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: [
        'src/cli/main.ts',
        'src/cli/watch.ts',
        'src/adapters/types.ts',
        // UI files require Electron runtime, not coverable in unit tests
        'src/ui/main.ts',
        'src/ui/preload.ts',
        'src/ui/ipc-channels.ts',
      ],
      thresholds: {
        statements: 80,
        branches: 75,
        functions: 80,
        lines: 80,
      },
    },
    testTimeout: 30_000,
  },
});
