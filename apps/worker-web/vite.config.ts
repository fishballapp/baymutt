import { cloudflare } from '@cloudflare/vite-plugin';
import { defineConfig } from 'vite';

export default defineConfig({
  publicDir: './dist',
  server: {
    cors: false,
    port: Number(process.env.BAYMUTT_WORKER_PORT ?? 8790),
    strictPort: true,
  },
  plugins: [
    cloudflare({
      inspectorPort: Number(process.env.BAYMUTT_WORKER_INSPECTOR_PORT ?? 9240),
      experimental: { headersAndRedirectsDevModeSupport: true },
    }),
  ],
});
