import { defineConfig } from '@playwright/test';

// 浏览器用例按领域（@files/@editor/@forwarding/...）与关键性（@critical）打标签：
// PR 的 ci.yml 只跑 desktop 的 @critical 子集；main 部署前由 deploy.yml 跑 desktop+mobile 全量。
export default defineConfig({
  testDir: './tests/browser',
  fullyParallel: true,
  use: {
    channel: process.env.PLAYWRIGHT_CHANNEL,
    baseURL: 'http://127.0.0.1:5173',
    locale: 'zh-CN',
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'desktop', use: { viewport: { width: 1440, height: 1000 } } },
    { name: 'mobile', use: { viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true } },
  ],
  webServer: [
    {
      command: 'npm run dev:web -- --host 127.0.0.1',
      url: 'http://127.0.0.1:5173',
      reuseExistingServer: !process.env.CI,
    },
    {
      // PWA 离线外壳只在生产构建注册 Service Worker；build 与 preview 由第二台静态服务器提供。
      command: 'npm run build:web && npm run preview:web -- --host 127.0.0.1 --port 4173',
      url: 'http://127.0.0.1:4173',
      reuseExistingServer: !process.env.CI,
    },
  ],
});
