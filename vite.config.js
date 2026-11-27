import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  build: {
    // No manualChunks: hand-splitting React/vendor code produced a circular chunk
    // init order in production ("Cannot set properties of undefined (setting 'Activity')").
    // Screens are already code-split with React.lazy, so heavy deps (TipTap etc.) load on demand.
    chunkSizeWarningLimit: 1200,
  },
})
