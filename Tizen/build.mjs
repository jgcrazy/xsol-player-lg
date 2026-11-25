// Builds the Samsung Tizen version: runs the app's own desktop (preview) build —
// off webOS the player uses the bundled MSE engines — then copies dist/ to
// Tizen/dist/ with config.xml and tizen-shim.js loaded ahead of the app bundle.
// Tizen/dist/ is the folder to package and sign as a .wgt (see README.md).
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
rmSync(join(out, 'largeIcon.png'), { force: true });
cpSync(join(root, 'assets', 'icon.png'), join(out, 'icon.png'));
cpSync(join(here, 'tizen-shim.js'), join(out, 'js', 'tizen-shim.js'));

const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const config = readFileSync(join(here, 'config.xml'), 'utf8');
if (!config.includes('version="0.0.0"')) throw new Error('config.xml has no version placeholder');
writeFileSync(join(out, 'config.xml'), config.replace('version="0.0.0"', `version="${version}"`));

const indexPath = join(out, 'index.html');
const html = readFileSync(indexPath, 'utf8');
const appTag = '<script src="js/app.js"></script>';
if (!html.includes(appTag)) throw new Error('index.html has no js/app.js script tag');
writeFileSync(indexPath, html.replace(appTag, [
  // Samsung product APIs (screensaver); the path is resolved by the TV.
  '<script src="$WEBAPIS/webapis/webapis.js"></script>',
  '<script src="js/tizen-shim.js"></script>',
  appTag,
].join('\n  ')));
console.log(`Tizen build ready in ${out}`);
