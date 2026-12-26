import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  return {
    base: './',
    worker: {
      format: 'es' as const,
    },
    plugins: [
      react(),
      tailwindcss(),
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(__dirname, 'dist');
          const srcAssets = path.resolve(__dirname, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
          const asyDist = path.resolve(__dirname, 'node_modules/asymptote-web/dist');
          const distAsy = path.resolve(distDir, 'vendor/asymptote');
          if (fs.existsSync(distDir) && fs.existsSync(asyDist)) {
            fs.cpSync(asyDist, distAsy, {recursive: true, force: true});
          }
          const tikzFonts = path.resolve(__dirname, 'node_modules/node-tikzjax/css');
          const distTikzFonts = path.resolve(distDir, 'vendor/tikz-fonts');
          if (fs.existsSync(distDir) && fs.existsSync(tikzFonts)) {
            fs.cpSync(tikzFonts, distTikzFonts, {recursive: true, force: true});
          }
          const tikzTex = path.resolve(__dirname, 'node_modules/node-tikzjax/tex');
          const distTikzTex = path.resolve(distDir, 'vendor/tikz-tex');
          if (fs.existsSync(distDir) && fs.existsSync(tikzTex)) {
            fs.cpSync(tikzTex, distTikzTex, {recursive: true, force: true});
          }
          const pumlSrc = path.resolve(__dirname, 'node_modules/@plantuml/core');
          const distPuml = path.resolve(distDir, 'vendor/plantuml');
          if (fs.existsSync(distDir) && fs.existsSync(pumlSrc)) {
            fs.mkdirSync(distPuml, {recursive: true});
            for (const file of ['plantuml.js', 'viz-global.js', 'themes.js', 'openiconic.js', 'emoji.js']) {
              const from = path.join(pumlSrc, file);
              if (fs.existsSync(from)) {
                fs.copyFileSync(from, path.join(distPuml, file));
              }
            }
          }
        },
      },
    ],
    // Pre-bundle pre-installed React hook libraries at boot so lazy discovery
    // with HMR disabled cannot split React across mismatched .vite/deps hashes.
    optimizeDeps: {
      include: [
        'react',
        'react-dom',
        'react-dom/client',
        'lucide-react',
        'mermaid',
        '@viz-js/viz',
        'buffer',
        '@prinsss/dvi2html',
      ],
      exclude: ['asymptote-web', '@plantuml/core'],
    },
    resolve: {
      dedupe: ['react', 'react-dom'],
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
