/**
 * 健澜科技数智医院智能体
 * Copyright (c) 2026 杭州健澜科技有限公司. All Rights Reserved.
 *
 * Vitest 单元 / 组件测试配置
 * - 环境：jsdom
 * - 路径别名：@/* -> src/*
 * - 覆盖率：v8，行≥80% / 分支≥70% / 函数≥80% / 语句≥80%
 */
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { fileURLToPath, URL } from 'node:url';

export default defineConfig({
  plugins: [react()],
  resolve: {
    // 与 vite.config.ts / tsconfig.json 同一解析口径：'@/bff' 先于 '@' 匹配，
    // 复用仓库根 src/bff 的聚合器（web/src 下无同目录）。
    alias: [
      { find: '@/bff', replacement: fileURLToPath(new URL('../src/bff', import.meta.url)) },
      { find: '@', replacement: fileURLToPath(new URL('./src', import.meta.url)) },
      { find: '@test-utils', replacement: fileURLToPath(new URL('./tests/test-utils.tsx', import.meta.url)) },
      { find: '@fixtures', replacement: fileURLToPath(new URL('./tests/fixtures', import.meta.url)) },
      { find: '@mocks', replacement: fileURLToPath(new URL('./tests/mocks', import.meta.url)) },
    ],
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./tests/setup.ts'],
    include: ['tests/**/*.{test,spec}.{ts,tsx}', 'src/**/__tests__/**/*.{test,spec}.{ts,tsx}'],
    exclude: ['tests/e2e/**', 'node_modules/**', 'dist/**'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    expect: {
      requireAssertions: false,
    },
    css: false,
    clearMocks: true,
    restoreMocks: true,
    coverage: {
      provider: 'v8',
      all: false,
      reporter: ['text', 'json', 'html', 'lcov'],
      reportsDirectory: './coverage',
      include: ['src/**/*.{ts,tsx}'],
      exclude: [
        'src/**/*.{test,spec}.{ts,tsx}',
        'src/**/__tests__/**',
        'src/mock/**',
        'src/main.tsx',
        'src/vite-env.d.ts',
        'src/**/index.ts',
        'src/router/**',
        'src/types/**',
      ],
      thresholds: {
        lines: 80,
        branches: 70,
        functions: 80,
        statements: 80,
      },
    },
  },
});
