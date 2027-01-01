// Vite 构建产物体积预算检查：读取 dist/ 的入口与 assets 实际大小，超限时非零退出。
// 预算基于 2026-12-28 当前产物大小上浮约 14-15%，集中在此处维护。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(repoRoot, 'dist');
const assetsDir = join(distDir, 'assets');

// 大小单位均为 KiB (1024 bytes)。
const BUDGETS = {
  // C3 定时任务页新增页面 chunk 与入口装配（路由/壳层/导航），总 JS 上调约 18 KiB。
  // Q1 云端备份覆盖面扩展：恢复端新增片段/转发规则/定时任务三段的白名单校验与重建
  // （备份懒加载 chunk 约 +7.0 KiB、备份与安全对话框约 +0.8 KiB），总 JS 上调约 8 KiB。
  // Q3 主机库导出与批量运维：批量面板/导出 API 懒加载 chunk 约 +4.3 KiB、首页批量入口
  // 与选中态约 +2.3 KiB，总 JS 上调约 6 KiB。
  // Q4 定时任务增强与批量历史导出：scheduled 页面（once 表单/运行记录）、batch 页面
  // （导出按钮/定时徽标）与 ops 页面（定时任务段）均为既有懒加载 chunk，实测总 JS
  // 2017.26 KiB（新增约 5.3 KiB，无新增首屏/入口代码），总 JS 上调 8 KiB 至 2020 KiB。
  // Q6 Web Push 告警通道：Web Push 订阅客户端与状态/订阅管理均位于按需加载的安全面板
  // chunk（push-browser.ts / push-api.ts / 安全对话框与视图增约 9.7 KiB），已把入口中的
  // 推送辅助移出到懒加载模块（入口 55.50 → 53.62 KiB，未上调 entryJs）；实测总 JS
  // 2027.00 KiB，预算按先例上调 12 KiB 至 2032 KiB。
  // B3 存储水位：新增展示位于既有 /ops 懒加载页面 chunk（无新增首屏/入口代码），
  // 实测总 JS 2035.63 KiB（+3.63 KiB），按先例上调 8 KiB 至 2040 KiB。
  // B2 大目录后台导出：文件管理器新增 folder-export-controller（约 8.5 KiB，位于 manager
  // chunk）与懒加载 folder-export-api（约 2.2 KiB），加工具栏/队列模板与控件约 15.6 KiB；
  // 在 B3 基础上实测总 JS 2046.64 KiB、manager chunk 111.94 KiB（无新增首屏/入口代码），
  // 按先例上调 totalJs 16 KiB 至 2056 KiB、defaultJsChunk 12 KiB 至 116 KiB。
  // C9 SFTP 增强（chown/解压/保留 mtime）：文件管理器操作控制器、工具栏按钮与状态提示位于既有
  // manager/actions chunk（+约 0.2 KiB），实测总 JS 略超 2056 KiB；按先例上调 8 KiB 至 2064 KiB。
  // C4 主机标签编辑与 CSV 导入导出补齐：编辑器标签输入/解析与导入向导新列展示、host-csv 解析校验/序列化
  // 均为懒加载模块，实测总 JS 2061.07 KiB（无新增首屏/入口代码），仍在 2064 KiB 预算内。
  // C10 进程日志跟随：日志抽屉与状态机（process-logs-panel.ts / logs-model.ts）随进程管理器
  // 懒加载 chunk 按需加载（无新增首屏/入口代码），在 C4 基础上实测总 JS 2074.64 KiB（约 +6.8 KiB），
  // 按先例上调 totalJs 12 KiB 至 2076 KiB。
  // C11 前端 UI 国际化补齐：所有硬编码中文补齐英文译文（bilingual 静态对照与
  // data-i18n 英文属性），不引入新依赖；与 main 的 C4/C9/C10 合并后实测总 JS 2192.47 KiB，
  // 入口 57.53 KiB、首页 chunk 67.89 KiB、precache 258.30 KiB，按实测上调对应预算。
  totalJs: 2200,
  // C-4 运维状态中心页新增约 4.7 KiB 总 CSS，预算同步上调 5 KiB。
  // C2 批量执行历史标签新增约 1.2 KiB 总 CSS，预算再上调 3 KiB。
  // C9 主机标签筛选与标签徽标新增约 0.7 KiB 入口 CSS（总 CSS 同步上调）。
  // C3 定时任务页新增约 2.5 KiB 总 CSS，预算上调 3 KiB。
  // B3 存储水位新增约 0.26 KiB 总 CSS（实测 161.26 KiB），预算按先例上调 2 KiB 至 163 KiB。
  // B2 大目录后台导出新增导出队列行与操作按钮样式约 0.21 KiB（实测合计 161.50 KiB），仍在 163 KiB 预算内。
  // C10 进程日志抽屉样式（workspace.css）新增约 2.86 KiB（实测合计 164.36 KiB、runtime CSS 40.35 KiB），
  // 按先例上调 totalCss 3 KiB 至 166 KiB、defaultCssChunk 1 KiB 至 41 KiB。
  totalCss: 166,
  // C-4 运维状态中心路由与页面装配使入口 chunk 增加约 0.7 KiB（基线 51.94 KiB）。
  // C3 定时任务路由/壳层接线再增加约 0.7 KiB。
  // C11 国际化使入口壳层与共享助手增加约 3.5 KiB（实测 57.53 KiB），预算上调至 58 KiB。
  entryJs: 58,
  entryCss: 65,
  // C9 入口 CSS +0.7 KiB 连带 precache 同步上调 4 KiB。
  // C3 入口 JS 上调 1.5 KiB 连带 precache 同步上调 2 KiB。
  // Q3 首页 chunk 增加约 2.3 KiB 连带 precache 同步上调 3 KiB（批量面板本身不预缓存）。
  // C11 国际化后入口与首页预缓存资源合计实测 258.30 KiB，同步上调至 260 KiB。
  precacheTotal: 260,
  // M-3 远端搜索与符号链接控件使 manager chunk 增加约 4 KiB，保留与其余 chunk 一致的余量。
  // B2 大目录后台导出控制器加入文件管理器 chunk（实测 111.94 KiB），预算上调至 116 KiB。
  // C11 国际化后实测 116.07 KiB，按先例上调 4 KiB 至 120 KiB。
  defaultJsChunk: 120,
  defaultCssChunk: 41,
  // 按 chunk 基础名匹配（Vite 文件名形如 name-HASH.js），每个规则约束匹配项中最大的 chunk。
  // Q3 首页列表新增批量模式开关、选中态与导出入口（约 +2.4 KiB；批量面板与导出 API 按需加载不在此 chunk），
  // 首页 chunk 预算 53 → 57 KiB。
  namedChunks: [
    { label: 'xterm terminal chunk (xterm-*.js)', pattern: /^xterm-.*\.js$/, budgetKb: 372 },
    { label: 'code editor chunk (editor-*.js)', pattern: /^editor-.*\.js$/, budgetKb: 412 },
    { label: 'app runtime chunk (runtime-*.js)', pattern: /^runtime-.*\.js$/, budgetKb: 144 },
    // C11 国际化补齐首页模板与主机列表文案（实测 67.89 KiB），预算上调至 68 KiB。
    { label: 'home page chunk (home-page-*.js)', pattern: /^home-page-.*\.js$/, budgetKb: 68 },
    { label: 'globe chunk (globe-*.js)', pattern: /^globe-.*\.js$/, budgetKb: 66 },
    { label: 'markdown chunk (marked.esm-*.js)', pattern: /^marked\.esm-.*\.js$/, budgetKb: 53 },
    { label: 'sanitizer chunk (purify.es-*.js)', pattern: /^purify\.es-.*\.js$/, budgetKb: 38 },
  ],
};

if (!existsSync(assetsDir)) {
  console.error(`Missing build output at ${assetsDir}. Run "npm run build:web" first.`);
  process.exit(1);
}

const indexHtml = readFileSync(join(distDir, 'index.html'), 'utf8');
const entryJsMatch = indexHtml.match(/<script\s+type="module"[^>]*\ssrc="(\/assets\/[^"]+\.js)"/);
const entryCssMatch = indexHtml.match(/<link\s+rel="stylesheet"[^>]*\shref="(\/assets\/[^"]+\.css)"/);
if (!entryJsMatch || !entryCssMatch) {
  console.error('Could not locate entry JS/CSS in dist/index.html.');
  process.exit(1);
}
const entryJs = entryJsMatch[1].replace(/^\/assets\//, '');
const entryCss = entryCssMatch[1].replace(/^\/assets\//, '');

const assetNames = readdirSync(assetsDir)
  .filter((name) => /\.(?:js|css)$/.test(name))
  .sort();
const sizesKb = new Map(assetNames.map((name) => [name, statSync(join(assetsDir, name)).size / 1024]));

const totalJs = assetNames.filter((n) => n.endsWith('.js')).reduce((sum, n) => sum + sizesKb.get(n), 0);
const totalCss = assetNames.filter((n) => n.endsWith('.css')).reduce((sum, n) => sum + sizesKb.get(n), 0);

let precacheNames = [];
let precacheTotal = 0;
const precachePath = join(distDir, 'pwa-precache-manifest.json');
if (existsSync(precachePath)) {
  precacheNames = JSON.parse(readFileSync(precachePath, 'utf8')).map((p) => p.replace(/^\/assets\//, ''));
  precacheTotal = precacheNames
    .filter((n) => sizesKb.has(n))
    .reduce((sum, n) => sum + sizesKb.get(n), 0);
}

const checks = [];
const matched = new Set();

for (const rule of BUDGETS.namedChunks) {
  // 同名基础前缀可能对应多个 chunk（例如 editor 入口壳与编辑器主体），
  // 取其中最大的那个作为该命名规则监控的对象。
  const candidates = assetNames.filter((asset) => rule.pattern.test(asset));
  const name = candidates.reduce((best, asset) => (!best || sizesKb.get(asset) > sizesKb.get(best) ? asset : best), undefined);
  if (!name) {
    checks.push({ label: rule.label, asset: '(not found, skipped)', sizeKb: 0, budgetKb: rule.budgetKb, skipped: true });
    continue;
  }
  matched.add(name);
  checks.push({ label: rule.label, asset: name, sizeKb: sizesKb.get(name), budgetKb: rule.budgetKb });
}
matched.add(entryJs);
matched.add(entryCss);

checks.push({ label: 'entry JavaScript', asset: entryJs, sizeKb: sizesKb.get(entryJs), budgetKb: BUDGETS.entryJs });
checks.push({ label: 'entry CSS', asset: entryCss, sizeKb: sizesKb.get(entryCss), budgetKb: BUDGETS.entryCss });

for (const name of assetNames) {
  if (matched.has(name)) continue;
  const isJs = name.endsWith('.js');
  checks.push({
    label: isJs ? 'other JS chunk' : 'other CSS chunk',
    asset: name,
    sizeKb: sizesKb.get(name),
    budgetKb: isJs ? BUDGETS.defaultJsChunk : BUDGETS.defaultCssChunk,
  });
}

let failed = false;
const rows = [];
const addRow = (label, asset, sizeKb, budgetKb, skipped = false) => {
  const over = !skipped && sizeKb > budgetKb;
  if (over) failed = true;
  rows.push({ label, asset, sizeKb, budgetKb, status: skipped ? 'SKIP' : over ? 'OVER' : 'OK' });
};
for (const check of checks) {
  addRow(check.label, check.asset, check.sizeKb, check.budgetKb, Boolean(check.skipped));
}
addRow('total JavaScript', '(all js assets)', totalJs, BUDGETS.totalJs);
addRow('total CSS', '(all css assets)', totalCss, BUDGETS.totalCss);
if (precacheNames.length > 0) {
  addRow('initial precache payload', `${precacheNames.length} files`, precacheTotal, BUDGETS.precacheTotal);
}

console.log('\nBundle budget report (KiB):');
console.log('status |   size | budget | item / asset');
console.log('-------|--------|--------|------------------------------------------');
for (const row of rows) {
  console.log(
    `${row.status.padEnd(6)} | ${row.sizeKb.toFixed(2).padStart(6)} | ${String(row.budgetKb).padStart(6)} | ${row.label}: ${row.asset}`,
  );
}

const overRows = rows.filter((row) => row.status === 'OVER');
if (overRows.length > 0) {
  console.error('\nBundle budget exceeded:');
  for (const row of overRows) {
    console.error(`- ${row.label} (${row.asset}): ${row.sizeKb.toFixed(2)} KiB > ${row.budgetKb} KiB`);
  }
  process.exit(1);
}
console.log('\nAll bundle budgets satisfied.');
