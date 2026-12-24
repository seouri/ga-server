import { defineConfig } from 'vitest/config';
// Integration tests share long-lived ga-test* projects and Medplum's login limit: always one file at a time.
// Medplum mode: global-setup.ts points the whole run at the ga-test project (never the live record) and empties it after.
// GA_STORE=sqlite: store-setup.ts gives each file its own temp SQLite store instead.
export default defineConfig({
  test: {
    testTimeout: 30000,
    projects: [
      { test: { name: 'unit', globalSetup: ['tests/tmp-setup.ts'], include: ['tests/**/*.test.ts', 'vendor/**/test/*.test.ts'], exclude: ['tests/integration/**', '**/node_modules/**'], testTimeout: 30000 } },
      { test: { name: 'integration', include: ['tests/integration/**/*.test.ts'], globalSetup: ['tests/tmp-setup.ts', 'tests/integration/global-setup.ts'], setupFiles: ['tests/integration/store-setup.ts'], fileParallelism: false, testTimeout: 30000 } },
    ],
  },
});
