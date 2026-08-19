import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const API = 'http://localhost:4000';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    // The dashboard talks to the API on the same origin in dev; Vite proxies
    // both HTTP and the WebSocket upgrade so there is no CORS setup to explain.
    proxy: {
      '/api': { target: API, changeOrigin: true, rewrite: (p) => p.replace(/^\/api/, '') },
      '/ws': { target: API, ws: true },
    },
  },
});
