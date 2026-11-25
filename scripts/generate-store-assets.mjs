// Builds the LG Content Store artwork in store/ from assets/icon.svg:
//
//   node scripts/generate-store-assets.mjs
//
//   store/icon-512.png, icon-400.png   square, opaque, flat #151210 background (the store rounds it)
//   store/background-1920x1080.png     background image
//   store/screenshots/*.png            1280x720 and 960x540 copies of store/raw/*.png
//
//   store/samsung/*                   the Samsung TV Seller Office set (see below)
//
// store/raw/ holds the 1920x1080 captures from e2e/store-screenshots.spec.ts
// (see store/README.md). Dev-only: nothing here ships in the .ipk.

import { chromium } from '@playwright/test';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const ROOT = process.cwd();
const OUT = join(ROOT, 'store');

const svg = await readFile(join(ROOT, 'assets', 'icon.svg'), 'utf8');
const markStart = svg.indexOf('<g transform="translate(512 400)">');
const markEnd = svg.indexOf('<text');
if (markStart < 0 || markEnd < markStart) throw new Error('assets/icon.svg no longer matches the expected structure');
const mark = svg.slice(markStart, markEnd).trim().replace('translate(512 400)', 'translate(0 0)');
const defs = svg.match(/<defs>[\s\S]*?<\/defs>/)[0];

const squareIcon = svg
  .replace(/<text[\s\S]*<\/text>/, '')
  .replace('translate(512 400)', 'translate(512 512) scale(1.22)')
  .replace(/rx="228"/, 'rx="0"')
  // The store rejects gradient icon backgrounds and wants it to match the tile colour.
  .replace('fill="url(#bg)"', 'fill="#151210"')
  .replace('<circle r="330" fill="url(#halo)"/>', '');

const background = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1920 1080" width="1920" height="1080">
  ${defs}
  <defs>
    <radialGradient id="stage" cx="72%" cy="48%" r="75%">
      <stop offset="0" stop-color="#3a2c1c"/>
      <stop offset="0.5" stop-color="#1f1a16"/>
      <stop offset="1" stop-color="#0d0b0a"/>
    </radialGradient>
  </defs>
  <rect width="1920" height="1080" fill="url(#stage)"/>
  <g transform="translate(1460 540) scale(1.2)" opacity="0.95">${mark}</g>
  <text x="170" y="530" font-family="'Segoe UI', 'Helvetica Neue', Arial, sans-serif" font-size="136" font-weight="600"><tspan fill="#f2ece2">XSol</tspan><tspan fill="#e8b65f"> Player</tspan></text>
  <text x="176" y="608" font-family="'Segoe UI', 'Helvetica Neue', Arial, sans-serif" font-size="44" fill="#bdb4a7">Live TV, guide, movies and series on webOS</text>
</svg>`;

// Samsung TV Seller Office. Its icon is composed by the store from a transparent
// logo over a background (300 kB each, hence no halo on the logo); the detail-page image gets a dark overlay on its left
// 40%, so the mark sits on the right and carries no text.
const stage = `<defs>
    <radialGradient id="stage" cx="72%" cy="48%" r="75%">
      <stop offset="0" stop-color="#3a2c1c"/>
      <stop offset="0.5" stop-color="#1f1a16"/>
      <stop offset="1" stop-color="#0d0b0a"/>
    </radialGradient>
  </defs>`;
const wordmark = `<text x="960" y="900" text-anchor="middle" font-family="'Segoe UI', 'Helvetica Neue', Arial, sans-serif" font-size="150" font-weight="600"><tspan fill="#f2ece2">XSol</tspan><tspan fill="#e8b65f"> Player</tspan></text>`;
const samsungLogo = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1920 1080" width="1920" height="1080">
  ${defs}
  <g transform="translate(960 400) scale(1.05)">${mark.replace('<circle r="330" fill="url(#halo)"/>', '')}</g>
  ${wordmark}
</svg>`;
const samsungIconBackground = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1920 1080" width="1920" height="1080">
  <rect width="1920" height="1080" fill="#151210"/>
</svg>`;
// 512x423: the mark has to stay inside the centred 423x423 square.
const samsungIcon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 423" width="512" height="423">
  ${defs}
  <rect width="512" height="423" fill="#151210"/>
  <g transform="translate(256 211.5) scale(0.5)">${mark}</g>
</svg>`;
const samsungDetail = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1920 1080" width="1920" height="1080">
  ${defs}
  ${stage}
  <rect width="1920" height="1080" fill="url(#stage)"/>
  <g transform="translate(1400 540) scale(1.35)" opacity="0.95">${mark}</g>
</svg>`;

await mkdir(join(OUT, 'screenshots'), { recursive: true });
await mkdir(join(OUT, 'samsung'), { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage();

async function render(markup, width, height, file, options = {}) {
  await page.setViewportSize({ width, height });
  await page.setContent(`<body style="margin:0">${markup.replace(/width="\d+" height="\d+"/, `width="${width}" height="${height}"`)}</body>`);
  await page.screenshot({ path: join(OUT, file), omitBackground: false, ...options });
  console.log(file);
}

await render(squareIcon, 512, 512, 'icon-512.png');
await render(squareIcon, 400, 400, 'icon-400.png');
await render(background, 1920, 1080, 'background-1920x1080.png');
await render(samsungLogo, 1920, 1080, 'samsung/icon-logo-1920x1080.png', { omitBackground: true });
await render(samsungIconBackground, 1920, 1080, 'samsung/icon-background-1920x1080.png');
await render(samsungIcon, 512, 423, 'samsung/icon-512x423.png');
await render(samsungDetail, 1920, 1080, 'samsung/detail-background-1920x1080.jpg', { quality: 88 });

// Downscale in the page: canvas smoothing is good enough for UI captures.
const rawDir = join(OUT, 'raw');
let raws = [];
try { raws = (await readdir(rawDir)).filter((f) => f.endsWith('.png')).sort(); } catch { /* none yet */ }
for (const file of raws) {
  const data = (await readFile(join(rawDir, file))).toString('base64');
  for (const [w, h] of [[1280, 720], [960, 540]]) {
    const url = await page.evaluate(async ({ data, w, h }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${data}`;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, w, h);
      return canvas.toDataURL('image/png');
    }, { data, w, h });
    const name = `${file.replace(/^store-/, '').replace(/\.png$/, '')}-${w}x${h}.png`;
    await writeFile(join(OUT, 'screenshots', name), Buffer.from(url.split(',')[1], 'base64'));
    console.log('screenshots/' + name);
  }
  // Samsung takes JPG up to 500 kB. The guide capture is left out: it shows the
  // reminder bells, which the Tizen build does not have.
  if (/-(home|live|movies|series)\.png$/.test(file)) {
    const url = await page.evaluate(async ({ data }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${data}`;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = 1920; canvas.height = 1080;
      canvas.getContext('2d').drawImage(img, 0, 0, 1920, 1080);
      return canvas.toDataURL('image/jpeg', 0.82);
    }, { data });
    const name = `samsung/screenshot-${file.replace(/^store-/, '').replace(/\.png$/, '')}-1920x1080.jpg`;
    await writeFile(join(OUT, name), Buffer.from(url.split(',')[1], 'base64'));
    console.log(name);
  }
}
await browser.close();
