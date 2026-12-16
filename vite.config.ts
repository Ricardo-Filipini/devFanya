import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    watch: {
      ignored: ['**/workspace/**', '**/.fanya*.local.json*', '**/*.tmp'],
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
