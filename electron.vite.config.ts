import { readFileSync } from 'node:fs';
import { resolve } from 'path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  main: {
    plugins: [
      externalizeDepsPlugin({ exclude: ['marked', 'unpdf', '@hyzyla/pdfium'] }),
      {
        name: 'offline-document-resources',
        generateBundle() {
          for (const file of [
            'occt-import-js.js',
            'occt-import-js.wasm',
            'license.occt.txt',
            'license.occt-import-js.txt'
          ]) {
            this.emitFile({
              type: 'asset',
              fileName: 'step/' + file,
              source: readFileSync(resolve(__dirname, 'node_modules/occt-import-js/dist', file))
            });
          }
          const root = resolve(__dirname, 'node_modules/@hyzyla/pdfium');
          for (const file of ['LICENSE.md', 'THIRD_PARTY_NOTICES.md']) {
            this.emitFile({
              type: 'asset',
              fileName: 'pdfium/' + file,
              source: readFileSync(resolve(root, file))
            });
          }
        }
      }
    ],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          stepWorker: resolve(__dirname, 'src/main/manufacturing/stepWorker.ts'),
          commandStopWorker: resolve(__dirname, 'src/main/drivers/commandStopWorker.ts')
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/preload/index.ts')
        }
      }
    }
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    plugins: [react()],
    build: {
      rollupOptions: {
        input: {
          workbench: resolve(__dirname, 'src/renderer/workbench/index.html'),
          pet: resolve(__dirname, 'src/renderer/pet/index.html'),
          spotlight: resolve(__dirname, 'src/renderer/spotlight/index.html')
        },
        output: {
          manualChunks(id) {
            if (id.includes('node_modules/react') || id.includes('node_modules/scheduler')) {
              return 'vendor-react';
            }
            if (id.includes('node_modules/onnxruntime-web')) {
              return 'vendor-onnx';
            }
            if (id.includes('node_modules/marked')) {
              return 'vendor-markdown';
            }
            return undefined;
          }
        }
      }
    }
  }
});
