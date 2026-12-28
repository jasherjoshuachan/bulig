import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts', 'plugins/*/test/**/*.test.ts'],
    // plain-env: the tests get no GIT_* variables and an empty home, whoever runs them (not the opt-in live tests).
    // pg-notice: prints a note when there is no Postgres, so a skipped suite is never silent. See packages/core/test/pg-support.ts.
    // unix-sockets: skips the control socket tests, with a note, where a sandbox refuses unix sockets. In CI that is a failure.
    globalSetup: ['packages/core/test/plain-env.ts', 'packages/core/test/pg-notice.ts', 'packages/core/test/unix-sockets.ts'],
    // A run where zero tests executed is a failure, not a pass.
    passWithNoTests: false,
    // Several suites run real git processes. Under load a slow machine needs more than the 5s default.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
