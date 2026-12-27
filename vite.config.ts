import { defineConfig, type Plugin } from 'vite';


function pwaPrecacheManifest(): Plugin {
  return {
    name: 'pwa-precache-manifest',
    apply: 'build',
    generateBundle(_options, bundle) {
      const critical = new Set<string>();
      const visit = (fileName: string): void => {
        if (critical.has(fileName)) return;
        const item = bundle[fileName];
        if (!item || item.type !== 'chunk') return;
        critical.add(fileName);
        const metadata = (item as typeof item & { viteMetadata?: { importedCss?: Set<string> } }).viteMetadata;
        for (const css of metadata?.importedCss ?? []) critical.add(css);
        for (const imported of item.imports) visit(imported);
      };
      const initialModules = [
        '/features/home/home-page.ts',
        '/features/home/globe.ts',
        '/features/keychain/page.ts',
      ];
      const normalize = (id: string): string => id.replaceAll('\\', '/');
      const containsInitialModule = (item: { facadeModuleId: string | null; modules: Record<string, unknown> }): boolean =>
        initialModules.some((suffix) => normalize(item.facadeModuleId ?? '').endsWith(suffix))
        || Object.keys(item.modules).some((id) => initialModules.some((suffix) => normalize(id).endsWith(suffix)));
      for (const [fileName, item] of Object.entries(bundle)) {
        if (item.type !== 'chunk') continue;
        if (item.isEntry || containsInitialModule(item)) visit(fileName);
      }
      // 只预缓存入口与首页首屏依赖（首页、地球视图及首页同步加载的密钥链页）；
      // 其余路由 chunk、终端的 xterm 与编辑器等由 Service Worker 在首次在线访问时
      // 按需写入 ASSET_CACHE，避免安装后在后台下载全部代码。
      const assets = [...critical]
        .filter((fileName) => fileName.startsWith('assets/') && /\.(?:js|css)$/.test(fileName))
        .sort()
        .map((fileName) => `/${fileName}`);
      this.emitFile({ type: 'asset', fileName: 'pwa-precache-manifest.json', source: JSON.stringify(assets) });
    },
  };
}

export default defineConfig({
  plugins: [pwaPrecacheManifest()],
  root: 'frontend',
  base: '/',
  server: {
    port: 5173,
    proxy: {
      '/_forward': {
        target: 'http://127.0.0.1:8787',
      },
      '/auth': {
        target: 'http://127.0.0.1:8787',
      },
      '/api': {
        target: 'http://127.0.0.1:8787',
        ws: true,
      },
    },
  },
  esbuild: {
    // xterm 6 is already optimized; syntax minification can break DECRQM handling.
    minifySyntax: false,
  },
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    sourcemap: false,
    modulePreload: { polyfill: false },
  },
});
