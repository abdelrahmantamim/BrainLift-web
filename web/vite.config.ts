import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, __dirname, 'VITE_')
  // The service worker is off under `vite dev` so cached files never hide a
  // code change. `VITE_PWA_DEV=true` turns it on for working on the worker
  // itself; `vite build && vite preview` always has it.
  const pwaInDev = (process.env.VITE_PWA_DEV ?? env.VITE_PWA_DEV) === 'true'

  return {
    plugins: [
      react(),
      VitePWA({
        // src/sw.ts is our own worker; the plugin compiles it to /sw.js and
        // fills in the list of build files to precache.
        strategies: 'injectManifest',
        srcDir: 'src',
        filename: 'sw.ts',
        // Registered by hand in src/pwa/register.tsx (update toast, no auto reload).
        injectRegister: false,
        // public/manifest.json is the manifest; index.html links it.
        manifest: false,
        injectManifest: {
          // App shell, code, styles, fonts and icons. Marketing images
          // (og/, press/) and the prerendered SEO pages are not part of the
          // app and stay on the network.
          globPatterns: ['index.html', 'manifest.json', 'favicon.ico', '*.png', 'assets/**/*.{js,css,woff2,png,svg,jpg,jpeg,webp,gif}'],
          globIgnores: ['**/node_modules/**', 'og/**', 'press/**'],
          // Vite puts a content hash in every file name under assets/.
          dontCacheBustURLsMatching: /^assets\//,
          // The main bundle is one large chunk; without this it is silently left out and the app cannot start offline.
          maximumFileSizeToCacheInBytes: 8 * 1024 * 1024,
        },
        devOptions: {
          enabled: pwaInDev,
          type: 'module',
        },
      }),
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, './src'),
      },
    },
    server: {
      hmr: {
        overlay: false
      }
    }
  }
})
