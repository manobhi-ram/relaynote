import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_')
  const apiTarget = env.VITE_DEV_API_TARGET || 'http://127.0.0.1:8000'
  const testServer = process.env.RELAYNOTE_E2E_SERVER === '1'

  return {
    plugins: [react()],
    server: {
      host: '127.0.0.1',
      port: 5173,
      // Test runs use the source modules directly and must stay on one revision.
      hmr: testServer ? false : undefined,
      watch: testServer ? null : undefined,
      proxy: {
        '/api': { target: apiTarget, changeOrigin: true },
        '/health': { target: apiTarget, changeOrigin: true },
      },
    },
    test: {
      environment: 'jsdom',
      setupFiles: ['./src/test/setup.ts'],
      include: ['src/**/*.{test,spec}.{ts,tsx}'],
      testTimeout: 15_000,
      clearMocks: true,
      restoreMocks: true,
      coverage: {
        provider: 'v8',
        reporter: ['text', 'html'],
        include: ['src/**/*.{ts,tsx}'],
      },
    },
  }
})
