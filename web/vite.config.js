import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { VitePWA } from 'vite-plugin-pwa'
export default defineConfig({
  plugins: [vue(), VitePWA({
    registerType: 'prompt',
    injectRegister: false,
    workbox: { navigateFallbackDenylist: [/^\/api/], maximumFileSizeToCacheInBytes: 5 * 1024 * 1024 },
    manifest: { name: 'CardScan', short_name: 'CardScan', display: 'standalone',
      background_color: '#ffffff', theme_color: '#e3350d',
      icons: [
        { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
        { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
        { src: 'icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ] },
  })],
  server: { proxy: { '/api': 'http://localhost:8080' } },
})
