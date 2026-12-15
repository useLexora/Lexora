import type { Plugin } from 'vite'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'electron-vite'
import UnoCSS from 'unocss/vite'
import { extensionRuntimePlugin } from './electron/extensionRuntimePlugin.ts'
import corePackage from './service/package.json'

const PRODUCTION_CONNECT_SRC = 'connect-src \'self\' lexora-attachment://preview lexora-attachment://local-preview lexora-artifact://preview lexora-artifact://inline-image lexora-artifact://media lexora-file://media lexora-file://task-media;'
const DEVELOPMENT_CONNECT_SRC
  = 'connect-src \'self\' lexora-attachment://preview lexora-attachment://local-preview lexora-artifact://preview lexora-artifact://inline-image lexora-artifact://media lexora-file://media lexora-file://task-media ws://localhost:* ws://127.0.0.1:*;'

function allowDevelopmentWebSockets(): Plugin {
  return {
    name: 'lexora-buddy-development-csp',
    apply: 'serve',
    transformIndexHtml(html) {
      return html.replace(PRODUCTION_CONNECT_SRC, DEVELOPMENT_CONNECT_SRC)
    },
  }
}

const buddyVersion = JSON.parse(
  readFileSync(new URL('./buddy.version.json', import.meta.url), 'utf8'),
) as { version?: string }
const electronOutputRoot = fileURLToPath(
  new URL('./.output/build/electron', import.meta.url),
)
const electronCacheRoot = fileURLToPath(
  new URL('./.output/cache/electron-vite', import.meta.url),
)

export default defineConfig(({ mode }) => ({
  main: {
    cacheDir: join(electronCacheRoot, 'main'),
    plugins: [extensionRuntimePlugin()],
    build: {
      externalizeDeps: {
        // Bundle the desktop Host's high-fan-out parsers without deferring their consumers.
        exclude: mode === 'desktop' ? ['typescript', 'zod', 'semver', 'yaml'] : ['typescript'],
        include: mode === 'desktop' ? [] : Object.keys(corePackage.dependencies),
      },
      outDir: join(electronOutputRoot, 'main'),
      rollupOptions: {
        external: ['electron', 'original-fs', '@silvia-odwyer/photon-node', 'fflate/node', /^@earendil-works\/pi-/],
        input: {
          'index': fileURLToPath(new URL('./electron/main/index.ts', import.meta.url)),
          'storage-worker': fileURLToPath(new URL('./service/src/storage/storageWorker.ts', import.meta.url)),
          ...(mode === 'desktop' ? {} : { 'buddy-service': fileURLToPath(new URL('./electron/main/runtime/serviceProcess.ts', import.meta.url)) }),
          'extension-package-worker': fileURLToPath(new URL('./electron/main/extensions/packageWorker.ts', import.meta.url)),
        },
        output: {
          // Desktop modules resolve sibling workers, preload and renderer relative to their own output.
          chunkFileNames: '[name]-[hash].js',
          format: 'es',
        },
      },
    },
  },
  preload: {
    cacheDir: join(electronCacheRoot, 'preload'),
    build: {
      externalizeDeps: false,
      outDir: join(electronOutputRoot, 'preload'),
      rollupOptions: {
        external: ['electron'],
        input: {
          index: fileURLToPath(new URL('./electron/preload/index.ts', import.meta.url)),
          extensionHost: fileURLToPath(new URL('./electron/preload/extensionHost.ts', import.meta.url)),
        },
        output: {
          format: 'cjs',
        },
      },
    },
  },
  renderer: {
    cacheDir: join(electronCacheRoot, 'renderer'),
    root: fileURLToPath(new URL('.', import.meta.url)),
    define: {
      __LEXORA_BUDDY_VERSION__: JSON.stringify(buddyVersion.version ?? ''),
    },
    plugins: [
      allowDevelopmentWebSockets(),
      vue(),
      UnoCSS(),
    ],
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url)),
        '@buddy-electron': fileURLToPath(new URL('./electron', import.meta.url)),
        '@buddy-shared': fileURLToPath(new URL('./shared', import.meta.url)),
      },
    },
    server: {
      watch: { ignored: ['**/.output/**'] },
      port: 1420,
      strictPort: true,
    },
    build: {
      outDir: join(electronOutputRoot, 'renderer'),
      target: 'esnext',
      rollupOptions: {
        input: {
          main: fileURLToPath(new URL('./index.html', import.meta.url)),
          imagePreview: fileURLToPath(new URL('./image-preview.html', import.meta.url)),
        },
      },
    },
  },
}))
