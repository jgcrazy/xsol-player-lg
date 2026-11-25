// Builds the web version: runs the app's own desktop (preview) build, then copies
// dist/ to WEB/dist/ and loads web-shim.js ahead of the app bundle.
import { execFileSync } from 'child_process';
import { cpSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const out = join(here, 'dist');

execFileSync(process.execPath, ['esbuild.config.mjs', '--preview'], { cwd: root, stdio: 'inherit' });

rmSync(out, { recursive: true, force: true });
cpSync(join(root, 'dist'), out, { recursive: true });
rmSync(join(out, 'appinfo.json'), { force: true });
cpSync(join(here, 'web-shim.js'), join(out, 'js', 'web-shim.js'));

const indexPath = join(out, 'index.html');
const html = readFileSync(indexPath, 'utf8');
const appTag = '<script src="js/app.js"></script>';
if (!html.includes(appTag)) throw new Error('index.html has no js/app.js script tag');
writeFileSync(indexPath, html.replace(appTag, `<script src="js/web-shim.js"></script>\n  ${appTag}`));
console.log(`Web build ready in ${out}`);
