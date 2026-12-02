import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Security headers for the dev server and `vite preview`. The CSP here only
// blocks framing, <base> and plugins: a script-src policy would break Vite's
// hot reload, so the full CSP belongs on the production web server.
// HSTS is left out: browsers ignore it on plain-HTTP servers like this one.
const securityHeaders = {
  'Content-Security-Policy': "frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  // Live Camera uses this device's camera; nothing else needs device access.
  'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()',
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  preview: {
    headers: securityHeaders
  },
  server: {
    headers: securityHeaders,
    proxy: {
      // Sign-in, callback, logout and session info are handled by the backend.
      '/auth': {
        target: 'https://localhost:3000',
        secure: false,
        changeOrigin: true
      },
      '/models': {
        target: 'https://localhost:3000',
        secure: false,
        changeOrigin: true
      },
      '/dataset': {
        target: 'https://localhost:3000',
        secure: false,
        changeOrigin: true
      },
      '/api': {
        target: 'https://localhost:3000',
        secure: false,
        changeOrigin: true
      },
      '/ws-view': {
        target: 'wss://localhost:3000',
        secure: false,
        ws: true
      },
      '/ws-stream': {
        target: 'wss://localhost:3000',
        secure: false,
        ws: true
      }
    }
  }
})
