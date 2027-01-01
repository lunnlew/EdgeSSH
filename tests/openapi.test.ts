import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  API_DOC_FILES,
  API_ROUTES,
  SOURCE_ROUTE_FILES,
  buildOpenApiDocument,
  checkOpenApi,
  extractSourceRouteLiterals,
  renderApiMarkdown,
  renderOpenApiYaml,
} from '../scripts/openapi-routes.mjs';
import { generateOpenApiDocs } from '../scripts/gen-openapi.mjs';
import { checkOpenApiRepo } from '../scripts/check-openapi.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

test('openapi generator is deterministic and writes valid-looking OpenAPI 3.1 YAML', () => {
  const first = renderOpenApiYaml(buildOpenApiDocument(API_ROUTES));
  const second = renderOpenApiYaml(buildOpenApiDocument(API_ROUTES));
  assert.equal(first, second);
  assert.match(first, /^# 由 scripts\/gen-openapi\.mjs 生成/m);
  assert.match(first, /openapi: "3\.1\.0"/);
  assert.match(first, /paths:/);
  assert.match(first, /bearerAuth:/);
  assert.match(first, /"\/api\/processes":/);
  assert.match(first, /"\/api\/connect":/);
  assert.match(first, /"\/mcp":/);
  assert.match(first, /"\/\.well-known\/oauth-protected-resource":/);
  assert.match(first, /"\/api\/audit\/archives\/\{id\}\/download":/);
  const markdown = renderApiMarkdown(API_ROUTES);
  assert.match(markdown, /^---\ntitle: API 参考/);
  assert.match(markdown, /process_logs/);
  assert.match(markdown, /`\/api\/hosts`/);
});

test('openapi document includes required security schemes, error structure and limits conventions', () => {
  const doc = buildOpenApiDocument();
  assert.equal(doc.openapi, '3.1.0');
  assert.ok(doc.components.securitySchemes.bearerAuth);
  assert.ok(doc.components.securitySchemes.cookieAuth);
  assert.ok(doc.components.schemas.ApiError);
  assert.ok(doc.components.responses.RateLimited);
  assert.equal(doc.paths['/api/hosts'].get.responses['200'].description.includes('主机'), true);
  assert.deepEqual(doc.paths['/api/processes'].get.security, [{ cookieAuth: [] }, { bearerAuth: [] }]);
  assert.equal(doc.paths['/api/processes'].get['x-cli-token-action'], 'manage');
  assert.equal(doc.paths['/api/health'].get.security.length, 0);
  assert.equal(doc.paths['/api/hosts/status'].post['x-rate-limit'], 'hostStatusBatch');
  assert.equal(doc.paths['/api/hosts/{id}/credentials'].post['x-cli-token-action'], 'credentials');
  assert.equal(doc.paths['/api/hosts/{id}/credentials'].post['x-step-up'], true);
  assert.equal(doc.paths['/api/audit'].get['x-cli-token-action'], 'manage');
  assert.equal(doc.paths['/mcp'].post.security[0].bearerAuth.length, 0);
  assert.ok(doc.paths['/api/hosts/{id}'].get.parameters.some((parameter) => parameter.name === 'id'));
});

test('generated docs are reproducible on disk', () => {
  const temp = mkdtempSync(join(tmpdir(), 'edgessh-openapi-'));
  try {
    generateOpenApiDocs(temp);
    const yaml1 = readFileSync(join(temp, API_DOC_FILES.yaml), 'utf8');
    const md1 = readFileSync(join(temp, API_DOC_FILES.markdown), 'utf8');
    generateOpenApiDocs(temp);
    assert.equal(readFileSync(join(temp, API_DOC_FILES.yaml), 'utf8'), yaml1);
    assert.equal(readFileSync(join(temp, API_DOC_FILES.markdown), 'utf8'), md1);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('repository docs match manifest and every source route literal is covered', () => {
  const result = checkOpenApiRepo(repoRoot);
  assert.deepEqual(result.errors, []);
  assert.equal(result.ok, true);
  assert.ok(API_ROUTES.length > 60);
  assert.ok(SOURCE_ROUTE_FILES.length >= 15);
});

test('consistency check fails when a route is missing from manifest or docs are stale/tampered', () => {
  const routes = API_ROUTES.filter((route) => route.path !== '/api/ops/status');
  const sourceLiterals = new Map([['/api/ops/status', new Set(['src/worker.ts'])]]);
  const missing = checkOpenApi({
    routes,
    sourceLiterals,
    openapiText: renderOpenApiYaml(buildOpenApiDocument(API_ROUTES)),
    markdownText: renderApiMarkdown(API_ROUTES),
  });
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.some((error) => error.includes('/api/ops/status')));

  const missingCallback = API_ROUTES.filter((route) => route.path !== '/auth/callback');
  const sourceCallback = extractSourceRouteLiterals({ 'src/worker.ts': "if (path === '/auth/callback') {}" });
  const extractedMissing = checkOpenApi({
    routes: missingCallback,
    sourceLiterals: sourceCallback,
    openapiText: renderOpenApiYaml(buildOpenApiDocument(API_ROUTES)),
    markdownText: renderApiMarkdown(API_ROUTES),
  });
  assert.equal(extractedMissing.ok, false);
  assert.ok(extractedMissing.errors.some((error) => error.includes('/auth/callback')));

  const tamperedYaml = renderOpenApiYaml(buildOpenApiDocument(API_ROUTES)).replace('  "/api/ops/status":\n', '  "/api/removed":\n');
  const stale = checkOpenApi({
    routes: API_ROUTES,
    openapiText: tamperedYaml,
    markdownText: renderApiMarkdown(API_ROUTES),
  });
  assert.equal(stale.ok, false);
  assert.ok(stale.errors.some((error) => error.includes('openapi.yaml')));

  const tamperedMd = renderApiMarkdown(API_ROUTES).replace('`/api/ops/status`', '');
  const staleMd = checkOpenApi({ routes: API_ROUTES, markdownText: tamperedMd });
  assert.equal(staleMd.ok, false);
  assert.ok(staleMd.errors.some((error) => error.includes('index.md')));
});

test('checkOpenApiRepo reports missing files in a temp repo', () => {
  const temp = mkdtempSync(join(tmpdir(), 'edgessh-openapi-missing-'));
  try {
    const result = checkOpenApiRepo(temp);
    assert.equal(result.ok, false);
    assert.ok(result.errors[0].includes(API_DOC_FILES.yaml));
    mkdirSync(join(temp, 'docs/api'), { recursive: true });
    writeFileSync(join(temp, API_DOC_FILES.yaml), 'openapi: 3.1.0\n');
    writeFileSync(join(temp, API_DOC_FILES.markdown), '# stale\n');
    const stale = checkOpenApiRepo(temp);
    assert.equal(stale.ok, false);
    assert.ok(stale.errors.length > 0);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
