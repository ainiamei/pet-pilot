import { resolve } from 'path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin({ exclude: ['marked', 'unpdf'] })],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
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
