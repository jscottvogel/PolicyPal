import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
    test: {
        projects: [
            {
                plugins: [react()],
                test: {
                    name: 'frontend',
                    globals: true,
                    environment: 'jsdom',
                    setupFiles: ['./src/test/setup.js'],
                    include: ['src/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}'],
                },
            },
            {
                test: {
                    name: 'backend',
                    // Ensure we can use node APIs
                    environment: 'node',
                    include: ['amplify/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}'],
                },
            },
        ],
    },
});
