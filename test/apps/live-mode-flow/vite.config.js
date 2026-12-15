import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { pyricLive } from '@pyric/live/vite';

export default defineConfig({
  plugins: [react(), pyricLive()],
});
