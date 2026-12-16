import { StrictMode } from 'react'
import { MotionConfig } from 'motion/react'
import { createRoot } from 'react-dom/client'
import App from '@/App'
import { isNativeApp } from '@/lib/native-bridge'
import { initializeAppearance } from '@/lib/appearance'
import { initializeLocale } from '@/lib/i18n'
import 'katex/dist/katex.min.css'
import 'streamdown/styles.css'
import '@/index.css'
import '@/styles/artifacts-gallery.css'
import '@/styles/chat-answer-alignment.css'
import '@/styles/motion-feedback.css'
import '@/styles/mobile-hit-areas.css'
import '@/styles/question-choices.css'
import { registerWebShellCache, updateWebShellCache } from '@/lib/web-shell-cache'

function syncPwaStandaloneClass() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  const nav = window.navigator as Navigator & { standalone?: boolean }
  const media = typeof window.matchMedia === 'function'
    ? window.matchMedia('(display-mode: standalone)')
    : null
  const update = () => {
    const standalone = Boolean(media?.matches || nav.standalone)
    document.documentElement.classList.toggle('is-pwa-standalone', standalone)
  }
  update()
  if (media) {
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', update)
    } else if (typeof media.addListener === 'function') {
      media.addListener(update)
    }
  }
}

try {
  initializeAppearance()
  initializeLocale()
  syncPwaStandaloneClass()
  // APK 内强制手机 UI 风格：不依赖宽度（折叠屏/平板展开也走手机布局）
  if (isNativeApp()) {
    document.documentElement.classList.add('is-native-app')
  }
} catch {
  document.documentElement.dataset.colorMode = 'mono'
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <MotionConfig reducedMotion="user"><App /></MotionConfig>
  </StrictMode>,
)

const WEB_SHELL_UPDATE_MIN_INTERVAL_MS = 10 * 60_000
let lastWebShellUpdateCheckAt = Date.now()

if (document.readyState === 'complete') {
  void registerWebShellCache()
} else {
  window.addEventListener('load', () => {
    lastWebShellUpdateCheckAt = Date.now()
    void registerWebShellCache()
  }, { once: true })
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return
  const now = Date.now()
  if (now - lastWebShellUpdateCheckAt < WEB_SHELL_UPDATE_MIN_INTERVAL_MS) return
  lastWebShellUpdateCheckAt = now
  void updateWebShellCache()
})
