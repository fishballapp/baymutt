// @ts-check

import sitemap from '@astrojs/sitemap';
import { isSitemapPage, marketing } from '@internal/marketing/integration';
import { defineConfig } from 'astro/config';

// Served by the baymutt-web Worker on the dashboard's origin (../worker-web/scripts/assemble-assets.ts
// puts this build beside the dashboard's).
export default defineConfig({
  site: 'https://baymutt.fsh.ba',
  trailingSlash: 'never',
  build: { format: 'file' },
  // The dashboard's routes on the same origin.
  integrations: [
    sitemap({ filter: isSitemapPage }),
    marketing({ servedElsewhere: ['/signin', '/signup'] }),
  ],
  // The origin's policy is `script-src 'self'`, and Astro inlines a script under this limit.
  vite: { build: { assetsInlineLimit: 0 } },
});
