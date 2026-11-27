import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('@aws-amplify/ui') || id.includes('@aws-amplify/ui-react')) return 'amplify-ui';
          if (id.includes('aws-amplify') || id.includes('@aws-amplify') || id.includes('@aws-sdk') || id.includes('@smithy') || id.includes('@aws-crypto')) return 'amplify';
          if (id.includes('@tiptap') || id.includes('prosemirror')) return 'tiptap';
          if (/react-markdown|remark|micromark|mdast|unified|hast|unist|vfile|property-information/.test(id)) return 'markdown';
          if (/[\\/]react(-dom)?[\\/]|scheduler/.test(id)) return 'react';
          return undefined;
        },
      },
    },
  },
})
