// The site's images, drawn from the mark (../web/src/assets). Run after the mark, the hero scene or
// the headline changes: `pnpm -F @baymutt/site images`.
//
// - public/favicon.png: the mark.
// - public/apple-touch-icon.png: the mark on paper.
// - public/og.png: 1200×630, the landing stylesheet's `.og` in scripts/og.html with the hero's words,
//   rendered by the pinned headless shell at 2x.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { screenshotHtml } from '@internal/html-screenshot';
import sharp from 'sharp';
import copy from '../src/landing-copy.json' with { type: 'json' };

const siteRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mark = path.resolve(siteRoot, '../web/src/assets/mark.svg');

// The light scheme's paper (`--background`), for the icon iOS insists is opaque.
const PAPER = '#f8f5f0';

await sharp(mark, { density: 72 })
  .resize(96, 96)
  .png()
  .toFile(path.join(siteRoot, 'public/favicon.png'));

await sharp(mark, { density: 72 })
  .resize(132, 132)
  .extend({ top: 24, bottom: 24, left: 24, right: 24, background: PAPER })
  .flatten({ background: PAPER })
  .png()
  .toFile(path.join(siteRoot, 'public/apple-touch-icon.png'));

const font = (pkg: string, file: string) =>
  pathToFileURL(path.join(siteRoot, 'node_modules/@fontsource-variable', pkg, 'files', file)).href;

const tmp = mkdtempSync(path.join(tmpdir(), 'baymutt-og-'));
try {
  const html = readFileSync(path.join(siteRoot, 'scripts/og.html'), 'utf8')
    .replaceAll('{{sans}}', font('schibsted-grotesk', 'schibsted-grotesk-latin-wght-normal.woff2'))
    .replaceAll(
      '{{stylesheet}}',
      pathToFileURL(path.resolve(siteRoot, '../web/src/styles/baymutt.css')).href,
    )
    .replaceAll('{{landing}}', pathToFileURL(path.join(siteRoot, 'src/styles/landing.css')).href)
    .replaceAll(
      '{{headline}}',
      copy.hero.headline
        .map((line, i) => `<span${i === 0 ? '' : ' class="muted"'}>${line}</span>`)
        .join(' '),
    )
    .replaceAll('{{action}}', copy.hero.action)
    .replaceAll('{{scene}}', pathToFileURL(path.join(siteRoot, 'src/assets/shore.webp')).href);
  const htmlPath = path.join(tmp, 'og.html');
  writeFileSync(htmlPath, html);
  const png = await screenshotHtml(htmlPath, { width: 1200, height: 630 });
  await sharp(png)
    .resize(1200, 630, { kernel: 'lanczos3' })
    .png()
    .toFile(path.join(siteRoot, 'public/og.png'));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
