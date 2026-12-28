// 核心目录覆盖率门禁：用 Node 内置覆盖率运行全量单测，
// 从 lcov 报告聚合 src/ssh、src/backend、src/accounts 三个目录的行覆盖率并校验下限。
// 不引入额外依赖；阈值以当前基线为准并保留约 2-3 个百分点的余量，避免跨 Node 版本抖动误报。
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// 改动预算时请同步 PR 说明中的基线数字（2026-12-28 实测，Node 24 / CI Node 22）。
const COVERAGE_DIRS = [
  { dir: 'src/ssh', minLines: 77 },
  { dir: 'src/backend', minLines: 90 },
  { dir: 'src/accounts', minLines: 80 },
];

const lcovPath = join(repoRoot, 'coverage', 'lcov.info');
const testFiles = readdirSync(join(repoRoot, 'tests'))
  .filter((name) => name.endsWith('.test.ts'))
  .sort()
  .map((name) => join('tests', name));

if (testFiles.length === 0) {
  console.error('No test files found under tests/*.test.ts');
  process.exit(1);
}

mkdirSync(dirname(lcovPath), { recursive: true });
rmSync(lcovPath, { force: true });

const includeArgs = [...new Set(COVERAGE_DIRS.map((entry) => `--test-coverage-include=${entry.dir}/**`))];
const args = [
  '--test',
  '--experimental-strip-types',
  '--experimental-sqlite',
  '--experimental-test-coverage',
  ...includeArgs,
  '--test-reporter=spec',
  '--test-reporter-destination=stdout',
  '--test-reporter=lcov',
  `--test-reporter-destination=${lcovPath}`,
  ...testFiles,
];

const run = spawnSync(process.execPath, args, { cwd: repoRoot, stdio: 'inherit' });
const testFailed = run.status !== 0;

if (!existsSync(lcovPath)) {
  console.error(`Coverage report was not generated at ${lcovPath}`);
  process.exit(run.status || 1);
}

const stats = new Map();
let current = null;
for (const rawLine of readFileSync(lcovPath, 'utf8').split(/\r?\n/)) {
  const line = rawLine.trim();
  if (line.startsWith('SF:')) {
    const file = line.slice(3).replaceAll('\\', '/');
    const match = file.match(/^src\/(ssh|backend|accounts)\//);
    current = match ? `src/${match[1]}` : null;
    if (current && !stats.has(current)) {
      stats.set(current, { files: 0, linesTotal: 0, linesCovered: 0, branchesTotal: 0, branchesCovered: 0, funcsTotal: 0, funcsCovered: 0 });
    }
    if (current) stats.get(current).files += 1;
    continue;
  }
  if (!current) continue;
  const entry = stats.get(current);
  if (line.startsWith('DA:')) {
    const [, count] = line.slice(3).split(',').map(Number);
    entry.linesTotal += 1;
    if (count > 0) entry.linesCovered += 1;
  } else if (line.startsWith('BRDA:')) {
    const hits = line.slice(5).split(',')[3];
    entry.branchesTotal += 1;
    if (hits && hits !== '-' && Number(hits) > 0) entry.branchesCovered += 1;
  } else if (line.startsWith('FNDA:')) {
    const count = Number(line.slice(5).split(',')[0]);
    entry.funcsTotal += 1;
    if (count > 0) entry.funcsCovered += 1;
  } else if (line === 'end_of_record') {
    current = null;
  }
}

const percent = (covered, total) => (total === 0 ? 0 : (covered / total) * 100);

console.log('\nCoverage summary (line coverage gate):');
console.log('directory        | files | lines            | line % | branch % | funcs % | floor % | result');
console.log('-----------------|-------|------------------|--------|----------|---------|---------|-------');

let failed = false;
for (const { dir, minLines } of COVERAGE_DIRS) {
  const entry = stats.get(dir);
  const linePct = entry ? percent(entry.linesCovered, entry.linesTotal) : 0;
  const branchPct = entry ? percent(entry.branchesCovered, entry.branchesTotal) : 0;
  const funcPct = entry ? percent(entry.funcsCovered, entry.funcsTotal) : 0;
  const ok = entry !== undefined && linePct >= minLines;
  if (!ok) failed = true;
  const lines = entry ? `${entry.linesCovered}/${entry.linesTotal}` : '0/0';
  console.log(
    `${dir.padEnd(16)} | ${String(entry?.files ?? 0).padStart(5)} | ${lines.padStart(16)} | ${linePct.toFixed(2).padStart(6)} | ${branchPct.toFixed(2).padStart(8)} | ${funcPct.toFixed(2).padStart(7)} | ${String(minLines).padStart(7)} | ${ok ? 'PASS' : 'FAIL'}`,
  );
}

if (failed) {
  console.error('\nCoverage gate failed: one or more core directories are below their line coverage floor.');
}
if (testFailed) {
  console.error('\nUnit tests failed; coverage gate result is reported above but the command will exit non-zero.');
}
process.exit(failed || testFailed ? 1 : 0);
