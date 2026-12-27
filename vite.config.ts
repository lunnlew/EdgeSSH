import { defineConfig, type Plugin } from 'vite';


function pwaPrecacheManifest(): Plugin {
  return {
    name: 'pwa-precache-manifest',
    apply: 'build',
    generateBundle(_options, bundle) {
      const assets = Object.keys(bundle)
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
