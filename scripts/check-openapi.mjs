// 校验 OpenAPI 文档与实现一致：
// 1) 清单本身合法（无重复路由/缺摘要/缺令牌动作标注）；
// 2) docs/api/openapi.yaml 与 docs/api/index.md 与生成器输出逐字节一致；
// 3) 从 src/worker.ts 与各路由模块解析出的 `/api`、`/mcp`、`/.well-known`、`/auth`、
//    `/cli-auth`、`/__cron`、`/_forward` 字面量全部被清单覆盖，缺漏即失败。
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  API_DOC_FILES,
  API_ROUTES,
  SOURCE_ROUTE_FILES,
  checkOpenApi,
  extractSourceRouteLiterals,
} from './openapi-routes.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function loadSourceLiterals(root = repoRoot, files = SOURCE_ROUTE_FILES) {
  const sources = {};
  for (const file of files) {
    const fullPath = resolve(root, file);
    if (!existsSync(fullPath)) throw new Error(`Missing route source file: ${file}`);
    sources[file] = readFileSync(fullPath, 'utf8');
  }
  return extractSourceRouteLiterals(sources);
}

export function checkOpenApiRepo(root = repoRoot, routes = API_ROUTES) {
  const yamlPath = resolve(root, API_DOC_FILES.yaml);
  const markdownPath = resolve(root, API_DOC_FILES.markdown);
  if (!existsSync(yamlPath)) return { ok: false, errors: [`缺少 ${API_DOC_FILES.yaml}（请运行 npm run docs:openapi）`] };
  if (!existsSync(markdownPath)) return { ok: false, errors: [`缺少 ${API_DOC_FILES.markdown}（请运行 npm run docs:openapi）`] };
  let sourceLiterals;
  try {
    sourceLiterals = loadSourceLiterals(root);
  } catch (error) {
    return { ok: false, errors: [error instanceof Error ? error.message : String(error)] };
  }
  return checkOpenApi({
    routes,
    openapiText: readFileSync(yamlPath, 'utf8').replaceAll('\r\n', '\n'),
    markdownText: readFileSync(markdownPath, 'utf8').replaceAll('\r\n', '\n'),
    sourceLiterals,
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = checkOpenApiRepo();
  if (!result.ok) {
    console.error('OpenAPI consistency check failed:');
    for (const error of result.errors) console.error(`  - ${error}`);
    process.exit(1);
  }
  console.log(`OpenAPI consistency check passed (${API_ROUTES.length} routes, ${SOURCE_ROUTE_FILES.length} source files).`);
}
