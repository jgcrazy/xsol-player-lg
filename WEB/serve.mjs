// Web version server: serves WEB/dist and a /proxy/<scheme>/<host>/<path> relay
// for IPTV hosts that send no CORS headers or only speak plain http.
import { createServer } from 'http';
import { readFile } from 'fs/promises';
import { rmSync } from 'fs';
import { Readable } from 'stream';
import { join, extname, normalize, dirname } from 'path';
import { fileURLToPath } from 'url';
import { isIP } from 'net';

const DIR = join(dirname(fileURLToPath(import.meta.url)), 'dist');
// SOCKET: unix socket path for production behind nginx, so the systemd unit
// can IPAddressDeny= private ranges (SSRF guard) without cutting nginx off.
const SOCKET = process.env.SOCKET;
const PORT = Number(process.env.PORT) || 8080;

const MIME = {
  '.css': 'text/css', '.html': 'text/html', '.js': 'application/javascript',
  '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2', '.ico': 'image/x-icon',
};

// Blocks the obvious internal targets. shortcut: hostnames resolving to private
// IPs (DNS rebinding) still pass; resolve + check before fetch if exposed publicly.
export function isBlockedHost(host) {
  const h = (host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.replace(/:\d+$/, '')).toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true;
  if (isIP(h) === 4) return /^(0|10|127|169\.254|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(h + '.');
  if (isIP(h) === 6) return h === '::1' || h === '::' || /^(fc|fd|fe80)/.test(h);
  return false;
}

export function upstreamUrl(reqUrl) {
  const m = /^\/proxy\/(https?)\/([^/?]+)(\/[^?]*)?(\?.*)?$/.exec(reqUrl);
  if (!m) return null;
  return `${m[1]}://${m[2]}${m[3] || '/'}${m[4] || ''}`;
}

// HLS playlists: make every URI absolute against the final upstream URL, so the
// shim proxies it — relative paths would otherwise resolve against /proxy/.
export function absolutizeHls(text, base) {
  const abs = (u) => { try { return new URL(u, base).href; } catch { return u; } };
  return text.split(/\r?\n/).map((line) => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${abs(u)}"`);
    return abs(t);
  }).join('\n');
}

const DROP_HEADERS = new Set(['host', 'origin', 'referer', 'cookie', 'connection', 'keep-alive',
  'transfer-encoding', 'content-length', 'upgrade', 'te', 'trailer', 'accept-encoding']);
const PASS_HEADERS =['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag'];

async function proxy(req, res, target) {
  if (isBlockedHost(new URL(target).host)) { res.writeHead(403).end('blocked host'); return; }
  // Keeps other sites from hot-linking the relay; non-browser clients can still use it.
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') { res.writeHead(403).end('cross-site'); return; }

  // Forward the request's own headers (signed panel calls need their X-* ones),
  // minus what identifies this site or is per-hop.
  const headers = {};
  for (const [h, v] of Object.entries(req.headers)) {
    if (DROP_HEADERS.has(h) || h.startsWith('sec-') || h.startsWith('proxy-')) continue;
    headers[h] = v;
  }
  headers['accept-encoding'] = 'identity';
  // Fixed UA so IPTV panels can allowlist this relay ("XSol Player") instead
  // of every viewer's browser string.
  headers['user-agent'] = 'XSol Player';
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  let up;
  try {
    up = await fetch(target, {
      method: req.method, headers, redirect: 'follow',
      body: hasBody ? Readable.toWeb(req) : undefined, duplex: hasBody ? 'half' : undefined,
    });
  } catch (err) {
    console.error('[proxy]', req.method, new URL(target).host, err.cause?.code || err.message);
    res.writeHead(502).end(`upstream error: ${err.cause?.code || err.message}`);
    return;
  }

  const out = { 'access-control-allow-origin': '*', 'cache-control': 'no-store' };
  for (const h of PASS_HEADERS) { const v = up.headers.get(h); if (v) out[h] = v; }
  const type = (up.headers.get('content-type') || '').toLowerCase();
  const looksHls = type.includes('mpegurl') || /\.m3u8?$/i.test(new URL(up.url).pathname);

  if (looksHls && up.body && req.method !== 'HEAD') {
    const text = await up.text();
    const body = text.includes('#EXT-X-') ? absolutizeHls(text, up.url) : text;
    delete out['content-length'];
    delete out['content-range'];
    res.writeHead(up.status, out).end(body);
    return;
  }
  res.writeHead(up.status, out);
  if (!up.body || req.method === 'HEAD') { res.end(); return; }
  const stream = Readable.fromWeb(up.body);
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

async function serveStatic(res, pathname) {
  const safe = normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, '');
  let file = join(DIR, safe === '/' || safe === '\\' ? 'index.html' : safe);
  if (!file.startsWith(DIR)) file = join(DIR, 'index.html');
  try {
    const data = await readFile(file);
    res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream' }).end(data);
  } catch {
    res.writeHead(404).end('not found');
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = createServer((req, res) => {
    const url = req.url || '/';
    const target = upstreamUrl(url);
    if (target) {
      proxy(req, res, target).catch(() => { if (!res.headersSent) res.writeHead(502); res.end(); });
      return;
    }
    if (url.startsWith('/proxy/')) { res.writeHead(400).end('bad proxy url'); return; }
    serveStatic(res, new URL(url, 'http://x').pathname);
  });
  if (SOCKET) {
    rmSync(SOCKET, { force: true });
    server.listen(SOCKET, () => console.log(`Web version on ${SOCKET}`));
  } else {
    server.listen(PORT, () => console.log(`Web version at http://localhost:${PORT}`));
  }
}
