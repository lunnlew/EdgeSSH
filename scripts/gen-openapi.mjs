// 生成 docs/api/openapi.yaml（OpenAPI 3.1）与 docs/api/index.md（可浏览 API 参考页）。
// 输出完全由 scripts/openapi-routes.mjs 决定，重复运行结果逐字节一致。
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  API_DOC_FILES,
  API_ROUTES,
  buildOpenApiDocument,
  renderApiMarkdown,
  renderOpenApiYaml,
} from './openapi-routes.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function generateOpenApiDocs(root = repoRoot) {
  const yaml = renderOpenApiYaml(buildOpenApiDocument(API_ROUTES));
  const markdown = renderApiMarkdown(API_ROUTES);
  for (const [relPath, content] of [[API_DOC_FILES.yaml, yaml], [API_DOC_FILES.markdown, markdown]]) {
    const target = resolve(root, relPath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, 'utf8');
  }
  return { yaml, markdown, routes: API_ROUTES.length };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = generateOpenApiDocs();
  console.log(`Generated ${API_DOC_FILES.yaml} and ${API_DOC_FILES.markdown} (${result.routes} routes).`);
}
