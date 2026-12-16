import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'node:path'
import { loadEnv } from 'vite'
import { fluentEmojiAssets } from './scripts/fluent-emoji-assets.js'

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, __dirname, '')
  const configured = (key: string) => (env[key] || process.env[key] || '').trim()

  // The dev server proxies /api to the backend so the browser always issues
  // same-origin requests, no matter which port Vite ends up binding (5173,
  // 5174, ...). CORS therefore never applies during development.
  const backendOrigin = configured('LEARNGRAPH_BACKEND_ORIGIN') || 'http://127.0.0.1:8000'
  const publicOrigin = configured('LEARNGRAPH_PUBLIC_ORIGIN').replace(/\/+$/, '')
  const allowedHosts = new Set<string>()
  for (const host of configured('LEARNGRAPH_ALLOWED_HOSTS').split(',')) {
    if (host) allowedHosts.add(host)
  }
  if (publicOrigin) {
    try {
      allowedHosts.add(new URL(publicOrigin).hostname)
    } catch {
      // Invalid public origins are ignored; Vite falls back to local hosts.
    }
  }

  return {
    plugins: [react(), tailwindcss(), fluentEmojiAssets()],
    // RNNoise's synchronous loader uses import.meta.url inside AudioWorklet.
    // IIFE worker output rewrites it to self.location.href, but AudioWorklet
    // has no location. ES output also makes Vite's ?worker constructors use
    // module workers (including Monaco's workers).
    worker: { format: 'es' },
    server: {
      host: configured('LEARNGRAPH_LISTEN_HOST') || '127.0.0.1',
      ...(allowedHosts.size > 0 ? { allowedHosts: [...allowedHosts] } : {}),
      ...(publicOrigin ? { origin: publicOrigin } : {}),
      proxy: {
        ...(configured('LEARNGRAPH_SKILL_TRANSLATION_PREVIEW_ORIGIN') ? {
          '/api/v1/mcp/registry/translate': {
            target: configured('LEARNGRAPH_SKILL_TRANSLATION_PREVIEW_ORIGIN'),
            changeOrigin: true,
          },
          '/api/v1/skills/market/translate': {
            target: configured('LEARNGRAPH_SKILL_TRANSLATION_PREVIEW_ORIGIN'),
            changeOrigin: true,
          },
        } : {}),
        '/api/v1/im/feishu/oauth': {
          target: backendOrigin,
          // Keep the browser-facing host for OAuth callbacks behind Vite.
          changeOrigin: false,
        },
        '/api': {
          target: backendOrigin,
          changeOrigin: true,
          // Realtime dictation runs over a same-origin WebSocket.
          ws: true,
        },
      },
    },
    build: {
      // The remaining >500 kB files are isolated Shiki language/WASM payloads
      // loaded on demand. Application entry and route chunks stay well below
      // 500 kB after the vendor split, so warn only above that dependency ceiling.
      chunkSizeWarningLimit: 800,
      // Keep route code separate from large, slow-changing dependencies. Rolldown
      // may split this group further around maxSize while preserving entry-aware
      // loading, so a graph page does not have to download chat-only libraries.
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              {
                // React and its runtime share module-init-time state
                // (dispatcher, ReactSharedInternals, jsx-runtime, scheduler).
                // Keep React at the highest priority so heavier feature chunks
                // (such as composer-editor / Tiptap) can never recursively pull
                // react or jsx-runtime into their own chunk and force the entry
                // page to preload them.
                name: 'react',
                test: /node_modules[\\/](react|react-dom|react-is|react-router|react-router-dom|scheduler)[\\/]/,
                priority: 60,
                entriesAware: false,
                minSize: 0,
                maxSize: Number.POSITIVE_INFINITY,
              },
              {
                // Lightweight shared runtime helpers used by both the app entry
                // and heavy lazy chunks. Capturing them above heavy groups
                // prevents Rolldown's recursive dependency inclusion from
                // absorbing __vitePreload into monaco, tslib into pptx-preview,
                // or clsx/tailwind-merge into markdown-render.
                name: 'core-helpers',
                test: /(?:vite[\\/]preload-helper|node_modules[\\/](tslib|clsx|tailwind-merge|class-variance-authority)[\\/])/,
                priority: 55,
                entriesAware: false,
                minSize: 0,
                maxSize: Number.POSITIVE_INFINITY,
              },
              {
                // Coalesce lucide-react icons into a single cacheable chunk
                // (~20 kB gzip) instead of emitting ~30 tiny 100-500 B per-icon
                // modulepreload requests on first paint.
                name: 'icons',
                test: /node_modules[\\/]lucide-react[\\/]/,
                priority: 52,
                entriesAware: false,
                minSize: 0,
                maxSize: Number.POSITIVE_INFINITY,
              },
              {
                // Keep React Query core + hooks together so entry does not
                // preload 5 separate micro-chunks (useQuery/useMutation/...).
                name: 'react-query',
                test: /node_modules[\\/]@tanstack[\\/](react-query|query-core)[\\/]/,
                priority: 51,
                entriesAware: false,
                minSize: 0,
                maxSize: Number.POSITIVE_INFINITY,
              },
              {
                // Coalesce shell-critical Radix UI, Floating UI, scroll-lock
                // and toast primitives into one chunk while leaving lazy-only
                // widgets (cmdk, select, slider, tabs, scroll-area, hover-card)
                // in their lazy route chunks so first-paint JS stays lean.
                name: 'ui-primitives',
                test: (id) =>
                  !/\.css(?:$|\?)/.test(id) &&
                  !/node_modules[\\/](?:cmdk|@radix-ui[\\/]react-(?:select|slider|scroll-area|tabs|radio-group|hover-card|collapsible|progress|switch|avatar))[\\/]/.test(id) &&
                  /node_modules[\\/](radix-ui|@radix-ui|@floating-ui|react-remove-scroll|react-remove-scroll-bar|react-style-singleton|use-callback-ref|use-sidecar|aria-hidden|sonner|get-nonce|detect-node-es)[\\/]/.test(id),
                priority: 50,
                entriesAware: false,
                minSize: 0,
                maxSize: Number.POSITIVE_INFINITY,
              },
              {
                // Group tiny shared internal API client modules and shell UI
                // wrappers so Rolldown does not emit dozens of 100 B-10 KB
                // modulepreload fragments. Lazy-only UI widgets stay out.
                name: 'app-shell-shared',
                test: (id) =>
                  !/\.css(?:$|\?)/.test(id) &&
                  !/[\\/]src[\\/]components[\\/]ui[\\/](?:command|select|slider|scroll-area|tabs|radio-group|hover-card|collapsible|progress|switch|avatar)\.tsx?$/.test(id) &&
                  /[\\/]src[\\/](?:api[\\/]|components[\\/]ui[\\/]|lib[\\/](?:i18n|notifications|native-bridge|scroll-lock|mobile-shell|browser-download|native-download|utils|query-keys|appearance)\.tsx?$)/.test(id),
                priority: 45,
                entriesAware: false,
                minSize: 0,
                maxSize: Number.POSITIVE_INFINITY,
              },
              {
                name: 'monaco',
                test: /node_modules[\\/]monaco-editor[\\/]/,
                priority: 40,
                entriesAware: false,
                minSize: 0,
                maxSize: Number.POSITIVE_INFINITY,
              },
              {
                // ZIP codec/worker registration is shared at module startup.
                // Keep it together so production EPUB loading preserves order.
                name: 'epub-zip',
                test: /node_modules[\\/]@zip\.js[\\/]zip\.js[\\/]/,
                priority: 35,
                entriesAware: false,
                minSize: 0,
                maxSize: Number.POSITIVE_INFINITY,
              },
              {
                // CSV/TSV preview only needs the small DSV parser, not the
                // mermaid group that otherwise captures every d3-* package.
                name: 'delimited-text',
                test: /node_modules[\\/]d3-dsv[\\/]/,
                priority: 40,
                entriesAware: false,
                minSize: 0,
                maxSize: Number.POSITIVE_INFINITY,
              },
              {
                // Tiptap and ProseMirror share module-init-time constructors
                // (PluginKey, Plugin, Selection). Splitting this cyclic graph
                // by size leaves history's PluginKey undefined in production,
                // crashing even a valid restored Markdown draft. Keep the
                // complete editor family together, like React and motion below.
                name: 'composer-editor',
                test: /node_modules[\\/](@tiptap|prosemirror-[a-z0-9-]+|orderedmap|rope-sequence|w3c-keyname|crelt)[\\/]/,
                priority: 30,
                entriesAware: false,
                minSize: 0,
                maxSize: Number.POSITIVE_INFINITY,
              },
              {
                name: 'vendor',
                test: /node_modules[\\/]/,
                priority: 10,
                entriesAware: true,
                minSize: 20_000,
                maxSize: 320_000,
              },
              {
                // motion (framer-motion v12) has the same cyclic module graph
                // problem: rolldown split AnimatePresence into its own chunk
                // while the rest of motion lived in an entriesAware vendor
                // chunk, so providers/document-learning/memory pages could
                // crash at module-init with undefined shared state (the same
                // failure mode as the recharts white screen). Keep the whole
                // motion family in ONE chunk. `motion` is a re-export shim
                // over `framer-motion`, so both packages (plus motion-dom /
                // motion-utils) must be covered.
                name: 'motion',
                test: /node_modules[\\/](motion|framer-motion|motion-dom|motion-utils)[\\/]/,
                priority: 30,
                entriesAware: false,
                minSize: 0,
                maxSize: Number.POSITIVE_INFINITY,
              },
              {
                // Recharts has a cyclic internal module graph; splitting it
                // across chunks (maxSize or entriesAware above) makes a shared
                // constant undefined at module-init time in the browser,
                // crashing the whole app with "Cannot read properties of
                // undefined (reading 'axis')" on any chart page. It MUST stay
                // in exactly ONE chunk, so disable entry-aware splitting.
                name: 'recharts',
                test: /node_modules[\\/]recharts[\\/]/,
                priority: 20,
                entriesAware: false,
                minSize: 0,
                maxSize: Number.POSITIVE_INFINITY,
              },
              {
                // pptx-preview has an internal module graph with mutual
                // imports; entry-aware splitting scattered it across ~20
                // chunks that import each other in cycles, which can crash
                // at module-init in the browser (same failure mode as the
                // recharts white screen) whenever a PPT attachment is
                // previewed. Keep it in ONE chunk.
                name: 'pptx-preview',
                test: /node_modules[\\/](pptx-preview|echarts|zrender)[\\/]/,
                priority: 30,
                entriesAware: false,
                minSize: 0,
                maxSize: Number.POSITIVE_INFINITY,
              },
              {
                // streamdown's markdown parsing chain (streamdown +
                // micromark + mdast/hast/unist + remark/rehype + unified +
                // vfile) is a cyclic module graph; entry-aware splitting
                // scattered it across ~9 chunks that import each other in
                // cycles, which can crash at module-init (same failure mode
                // as the recharts white screen) whenever a chat message or
                // document renders markdown. Keep the chain in ONE chunk.
                // @streamdown/* code-highlight data is intentionally NOT
                // pinned here (it is not part of the cycle); pinning it drags
                // ~10 MB of shiki grammar data into the chunk.
                name: 'markdown-render',
                test: (id) => !/\.css(?:$|\?)/.test(id) && /node_modules[\\/](streamdown|micromark(-[a-z0-9-]+)?|mdast-util-[a-z0-9-]+|hast-util-[a-z0-9-]+|unist-util-[a-z0-9-]+|remark(-[a-z0-9-]+)?|rehype(-[a-z0-9-]+)?|unified|vfile(-[a-z0-9-]+)?|markdown-table|lowlight|refractor|character-entities(-legacy)?|decode-named-character-reference|property-information|space-separated-tokens|comma-separated-tokens|html-void-elements|web-namespaces|zwitch|trim-lines|ccount|longest-streak|escape-string-regexp|bail|extend|trough|is-plain-obj|inline-style-parser|style-to-object|style-to-js|html-url-attributes|estree-util-[a-z0-9-]+|@ungap|remend|rehype-harden)[\\/]/.test(id),
                priority: 30,
                entriesAware: false,
                minSize: 0,
                maxSize: Number.POSITIVE_INFINITY,
              },
              {
                // mermaid (via @streamdown/mermaid) is a huge cyclic module
                // graph (d3/dagre/cytoscape/venn…); entry-aware splitting
                // used to break it into cyclic chunks. Keep mermaid and its
                // dedicated deps in ONE chunk so diagram rendering cannot
                // crash at module-init. Deliberately exclude widely shared
                // deps (dayjs/uuid/dompurify/marked/stylis/katex) so non-diagram
                // pages never pull this chunk in.
                name: 'mermaid',
                test: /node_modules[\\/](mermaid|@mermaid-js|@braintree|@iconify|@upsetjs|cytoscape(-[a-z0-9-]+)?|d3(-[a-z0-9-]+)?|dagre-d3-es|es-toolkit|khroma|non-layered-tidy-tree-layout|roughjs|ts-dedent)[\\/]/,
                priority: 30,
                entriesAware: false,
                minSize: 0,
                maxSize: Number.POSITIVE_INFINITY,
              },
            ],
          },
        },
      },
    },
    test: {
      environment: 'jsdom',
      setupFiles: ['./src/test/setup.ts'],
      include: ['src/**/*.test.{ts,tsx}'],
      clearMocks: true,
      mockReset: true,
      restoreMocks: true,
      globals: false,
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, './src'),
      },
    },
  }
})
