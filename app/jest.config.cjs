/**
 * Standalone Jest config for the checkout module unit tests.
 * The repository-wide `pnpm test` uses scripts/jest/jest.config.js and
 * only collects files under `src`; this config runs the app-level guard
 * tests directly with the root-installed Jest + SWC toolchain.
 */
module.exports = {
  rootDir: __dirname,
  testEnvironment: 'node',
  transform: {
    '^.+\\.tsx?$': require.resolve('@swc/jest'),
  },
  testMatch: ['<rootDir>/src/checkout/**/*.test.ts'],
  clearMocks: true,
  restoreMocks: true,
};
