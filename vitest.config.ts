import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// 报销单模块（app/src/reimbursement）的 Vitest 配置。
// RHF 仓库自身的单测走 Jest（scripts/jest），这里只收集报销模块的 vitest 用例，
// 并把 `react-hook-form` 直接别名到仓库源码，避免依赖未构建的 dist。
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: [
      {
        find: /^react-hook-form$/,
        replacement: fileURLToPath(new URL('./src/index.ts', import.meta.url)),
      },
      {
        find: /^react-hook-form\/devtools$/,
        replacement: fileURLToPath(
          new URL('./src/devtools/index.ts', import.meta.url),
        ),
      },
    ],
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./app/src/reimbursement/vitest.setup.ts'],
    include: [
      'app/src/reimbursement/**/*.test.{ts,tsx}',
      'app/**/*.vitest.{ts,tsx}',
      'tests/**/*.test.{ts,tsx}',
    ],
    exclude: ['**/node_modules/**', '**/dist/**'],
    clearMocks: true,
    restoreMocks: true,
  },
});
