import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: 'dist',
    sourcemap: process.env.VITE_SOURCEMAP === 'true'
  },
  server: {
    proxy: {
      '/api': 'http://localhost:4310'
    }
  }
});
