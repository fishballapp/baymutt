import { bindings, defineConfig, triggers } from 'cf/config';

export default defineConfig(({ mode }) => {
  const isDev = mode === 'development';
  return {
    accountId: 'ef1db00eff7bafcb12e7acb5754d1377',
    worker: {
      name: 'baymutt-web',
      entrypoint: './src/index.ts',
      compatibilityDate: '2026-12-01',
      // Prevent incoming Request.signal aborts from interrupting Effect request fibers (default
      // flipped on 2026-11-17). `nodejs_compat` is on by default from 2026-08-04.
      compatibilityFlags: ['disable_request_signal'],
      // Attached on production builds only: omitting domains during `cf dev` keeps local requests
      // on localhost instead of adopting baymutt.fsh.ba.
      ...(mode !== 'development' && mode !== 'test' && { domains: ['baymutt.fsh.ba'] }),
      workersDev: false,
      previewUrls: false,
      // dist/ is the landing site (@baymutt/site: index.html at / and 404.html) and the dashboard
      // (@baymutt/web) with its index.html renamed _shell.html, assembled by
      // scripts/assemble-assets.ts. Only /api/* and top-level dashboard route prefixes invoke the
      // Worker first; every other unknown path is answered directly by Static Assets with 404.html.
      assets: {
        notFoundHandling: '404-page',
        runWorkerFirst: [
          '/api/*',
          '/account',
          '/account/',
          '/orgs',
          '/orgs/*',
          '/pair',
          '/pair/',
          '/recover',
          '/recover/',
          '/signin',
          '/signin/',
          '/signup',
          '/signup/',
        ],
      },
      // Once a day: what has been in the bin for 30 days is removed for good (src/services/bin.ts).
      triggers: [triggers.scheduled({ schedule: '17 3 * * *' })],
      observability: {
        enabled: true,
        issues: { enabled: true },
      },
      env: {
        ASSETS: bindings.assets(),
        DB: bindings.d1({
          name: 'baymutt',
          id: '0883834c-cd8f-4526-803f-2bfcec7a8671',
        }),
        MODE: bindings.text(isDev ? 'development' : 'production'),
        // The forwardemail alias sign-in links are sent as. Its password is a Worker secret.
        MAIL_SENDER: bindings.text(isDev ? 'noreply@localhost' : 'noreply@baymutt.fsh.ba'),
        ...(isDev && {
          DEV_ORIGIN: bindings.text(`http://localhost:${process.env.BAYMUTT_WEB_PORT ?? '5183'}`),
          BETTER_AUTH_SECRET: bindings.text('local-development-only-never-a-real-secret'),
          FORWARD_EMAIL_ALIAS_PASSWORD: bindings.text('unused-in-development'),
        }),
        ...(!isDev && {
          BETTER_AUTH_SECRET: bindings.secret(),
          FORWARD_EMAIL_ALIAS_PASSWORD: bindings.secret(),
        }),
      },
    },
  };
});
