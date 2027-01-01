import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { secureResponse } from '../src/http-security.ts';
import previewWorker from '../src/preview-worker.ts';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const HSTS = 'max-age=31536000; includeSubDomains';

test('HTML 响应输出收紧后的 HSTS 与无内联样式的 CSP，非 HTML 响应行为不变', async () => {
  const html = secureResponse(new Response('<!doctype html><p>ok</p>', {
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  }));
  assert.equal(html.headers.get('Strict-Transport-Security'), HSTS);
  const csp = html.headers.get('Content-Security-Policy') ?? '';
  assert.match(csp, /(?:^|;\s)style-src 'self'(?:;|$)/);
  assert.equal(csp.includes('unsafe-inline'), false);
  assert.equal(
    csp,
    "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; font-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
  );
  assert.equal(html.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(html.headers.get('X-Frame-Options'), 'DENY');
  assert.equal(html.headers.get('Referrer-Policy'), 'same-origin');
  assert.equal(html.headers.get('Permissions-Policy'), 'camera=(), microphone=(), geolocation=()');

  const json = secureResponse(Response.json({ ok: true }));
  assert.equal(json.headers.get('Strict-Transport-Security'), HSTS);
  assert.equal(json.headers.get('Content-Security-Policy'), null);
  assert.equal(json.headers.get('X-Content-Type-Options'), 'nosniff');

  const download = secureResponse(new Response('bytes', {
    headers: { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="a.bin"' },
  }));
  assert.equal(download.headers.get('Strict-Transport-Security'), HSTS);
  assert.equal(download.headers.get('Content-Security-Policy'), null);
  assert.equal(download.headers.get('Content-Disposition'), 'attachment; filename="a.bin"');
});

test('Worker /api/health 与首页静态资源响应携带一致的安全响应头', async () => {
  const bundle = await build({
    stdin: {
      contents: "export { default as worker } from './src/worker.ts';",
      resolveDir: repoRoot,
      loader: 'ts',
    },
    plugins: [{
      name: 'no-real-sockets',
      setup(build) {
        build.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'sockets', namespace: 'test' }));
        build.onLoad({ filter: /.*/, namespace: 'test' }, () => ({
          contents: 'export function connect() { throw Error("Real sockets forbidden"); }',
        }));
      },
    }],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    write: false,
  });
  const { worker } = await import(
    `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
  ) as { worker: { fetch(request: Request, env: unknown): Promise<Response> } };

  const health = await worker.fetch(new Request('https://ssh.example.com/api/health'), {});
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('Strict-Transport-Security'), HSTS);
  assert.equal(health.headers.get('Content-Security-Policy'), null);
  assert.equal(health.headers.get('X-Content-Type-Options'), 'nosniff');

  const page = await worker.fetch(new Request('https://ssh.example.com/'), {
    ASSETS: {
      fetch: async () => new Response('<!doctype html><html><body>shell</body></html>', {
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      }),
    },
  });
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('Strict-Transport-Security'), HSTS);
  const csp = page.headers.get('Content-Security-Policy') ?? '';
  assert.match(csp, /(?:^|;\s)style-src 'self'(?:;|$)/);
  assert.equal(csp.includes('unsafe-inline'), false);
});

test('隔离预览 Worker 的启动页 CSP 不受主应用收紧影响', async () => {
  const response = await previewWorker.fetch(new Request('https://preview.example.com/__edgessh/start'), {
    SSH_SESSIONS: {} as DurableObjectNamespace,
    PREVIEW_ORIGIN: 'https://preview.example.com',
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Strict-Transport-Security'), null);
  assert.match(response.headers.get('Content-Security-Policy') ?? '', /default-src 'none'; script-src 'nonce-/);
  assert.equal(response.headers.get('Content-Security-Policy')?.includes('style-src'), false);
});

const frontendBundle = await build({
  stdin: {
    contents: "export { loadSystemIcons, systemIcon, applySystemIconColors } from './frontend/src/features/hosts/os-icons.ts';",
    resolveDir: repoRoot,
    loader: 'ts',
  },
  plugins: [{
    name: 'stub-simple-icons',
    setup(build) {
      build.onResolve({ filter: /^simple-icons\/icons$/ }, () => ({ path: 'icons', namespace: 'stub' }));
      build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: [
          'const brand = (hex) => ({ hex, path: "M0 0" });',
          'export const siAlmalinux = brand("000000");',
          'export const siAlpinelinux = brand("0D597F");',
          'export const siApple = brand("000000");',
          'export const siArchlinux = brand("1793D1");',
          'export const siCentos = brand("262577");',
          'export const siDebian = brand("A81D33");',
          'export const siFedora = brand("51A2DA");',
          'export const siFreebsd = brand("AB2B28");',
          'export const siKalilinux = brand("557C94");',
          'export const siLinux = brand("FCC624");',
          'export const siOpensuse = brand("73BA25");',
          'export const siRedhat = brand("EE0000");',
          'export const siRockylinux = brand("10B981");',
          'export const siUbuntu = brand("E95420");',
        ].join('\n'),
      }));
    },
  }],
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  write: false,
});
const { loadSystemIcons, systemIcon, applySystemIconColors } = await import(
  `data:text/javascript;base64,${Buffer.from(frontendBundle.outputFiles[0].text).toString('base64')}`
) as {
  loadSystemIcons(): Promise<void>;
  systemIcon(system: { family: string; distribution: string; name: string; version: string; architecture: string } | null, fallback: string): string;
  applySystemIconColors(root: { children: Array<{ dataset: { os?: string }; style: { background?: string } }> }): void;
};

test('systemIcon 不再输出内联 style，颜色以受控十六进制数据属性携带', async () => {
  await loadSystemIcons();
  const ubuntu = systemIcon(
    { family: 'linux', distribution: 'ubuntu', name: 'Ubuntu', version: '24.04', architecture: 'x86_64' },
    'fallback',
  );
  assert.match(ubuntu, /class="host-os-tile"/);
  assert.match(ubuntu, /data-os="#E95420"/);
  assert.equal(/\bstyle\s*=/.test(ubuntu), false);
  assert.match(ubuntu, /<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M0 0"\/><\/svg>/);

  const darwin = systemIcon(
    { family: 'darwin', distribution: '', name: 'macOS', version: '15', architecture: 'arm64' },
    'fallback',
  );
  assert.match(darwin, /data-os="#656B73"/);
  assert.equal(/\bstyle\s*=/.test(darwin), false);

  assert.equal(systemIcon(null, 'fallback'), 'fallback');
});

test('applySystemIconColors 仅接受 #RRGGBB 并通过 CSSOM 设置背景色', () => {
  const valid: { dataset: { os?: string }; style: { background?: string } } = { dataset: { os: '#E95420' }, style: {} };
  const invalid: { dataset: { os?: string }; style: { background?: string } } = { dataset: { os: 'url(javascript:alert(1))' }, style: {} };
  const missing: { dataset: { os?: string }; style: { background?: string } } = { dataset: {}, style: {} };
  applySystemIconColors({ children: [valid] });
  applySystemIconColors({ children: [invalid] });
  applySystemIconColors({ children: [missing] });
  assert.equal(valid.style.background, '#E95420');
  assert.equal(invalid.style.background, undefined);
  assert.equal(missing.style.background, undefined);
});

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(full));
    else if (/\.(?:ts|js|html)$/.test(entry.name) && !entry.name.includes('.test.')) files.push(full);
  }
  return files;
}

function stripComments(raw: string): string {
  const keep: string[] = [];
  const OPEN_BLOCK = '/*';
  const CLOSE_BLOCK = '*/';
  const OPEN_HTML_COMMENT = '<!--';
  const CLOSE_HTML_COMMENT = '-->';
  let inBlock = false;
  let inHtmlComment = false;
  for (const line of raw.split(/\r?\n/)) {
    if (!inBlock && !inHtmlComment && /^\s*\/\//.test(line)) continue;
    let rest = line;
    let kept = '';
    while (rest.length > 0) {
      if (inHtmlComment) {
        const end = rest.indexOf(CLOSE_HTML_COMMENT);
        if (end === -1) {
          rest = '';
        } else {
          inHtmlComment = false;
          rest = rest.slice(end + CLOSE_HTML_COMMENT.length);
        }
      } else if (inBlock) {
        const end = rest.indexOf(CLOSE_BLOCK);
        if (end === -1) {
          rest = '';
        } else {
          inBlock = false;
          rest = rest.slice(end + CLOSE_BLOCK.length);
        }
      } else {
        const htmlStart = rest.indexOf(OPEN_HTML_COMMENT);
        const blockStart = rest.indexOf(OPEN_BLOCK);
        const nextStarts = [htmlStart, blockStart].filter((index) => index !== -1);
        if (nextStarts.length === 0) {
          kept += rest;
          rest = '';
        } else {
          const start = Math.min(...nextStarts);
          kept += rest.slice(0, start);
          if (start === htmlStart) {
            inHtmlComment = true;
            rest = rest.slice(start + OPEN_HTML_COMMENT.length);
          } else {
            inBlock = true;
            rest = rest.slice(start + OPEN_BLOCK.length);
          }
        }
      }
    }
    if (kept.trim().length > 0) keep.push(kept);
  }
  return keep.join('\n');
}

test('前端源码与 public 脚本不存在内联 style 属性或 setAttribute(style)', () => {
  const offenders: string[] = [];
  for (const file of [...sourceFiles(join(repoRoot, 'frontend/src')), ...sourceFiles(join(repoRoot, 'frontend/public'))]) {
    const raw = readFileSync(file, 'utf8');
    const code = stripComments(raw);
    if (/<[^>]*\sstyle\s*=\s*["'`]/.test(code) || /\bsetAttribute\s*\(\s*['"]style['"]/.test(code)) {
      offenders.push(file.slice(repoRoot.length));
    }
  }
  assert.deepEqual(offenders, []);
});
