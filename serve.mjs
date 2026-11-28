

import { createServer as createHttp } from 'node:http';
import { createServer as createHttps } from 'node:https';
import { createReadStream } from 'node:fs';
import { stat, readFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { join, resolve, extname, sep } from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
const brotli = promisify(zlib.brotliCompress);

const argv = process.argv.slice(2);
// Both `--name value` and `--name=value`.
const option = (name, fallback) => {
  const inline = argv.find(argument => argument.startsWith(`--${name}=`));
  if (inline !== undefined) return inline.slice(name.length + 3);
  const at = argv.indexOf(`--${name}`);
  if (at < 0) return fallback;
  const value = argv[at + 1];
  return value === undefined || value.startsWith('--') ? true : value;
};

const ROOT = resolve(String(option('root', process.cwd())));
const HOST = String(option('host', '127.0.0.1'));
const PORT = Number(option('port', 8080));
const QUIET = option('quiet', false) === true;
let PREFIX = String(option('path', '/bo1z/'));
if (!PREFIX.startsWith('/')) PREFIX = '/' + PREFIX;
if (!PREFIX.endsWith('/')) PREFIX += '/';

// ES modules need a JavaScript MIME type and the engine needs application/wasm; a wrong one is a hard error, not a
// warning. Everything else (iwd/ff/kop/pack/dxs, the extension-less <path>.part/<k> chunks) is opaque bytes.
const TYPES = new Map(Object.entries({
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json',
  '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml', '.svg': 'image/svg+xml',
  '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.ico': 'image/x-icon', '.webm': 'video/webm', '.mp4': 'video/mp4', '.ogg': 'audio/ogg',
}));
const typeOf = file => TYPES.get(extname(file).toLowerCase()) ?? 'application/octet-stream';

// Code and manifests must never be stale (a re-served manifest with an old version would skip every pack file), so
// they are 'no-cache': the browser keeps a copy but asks every time, and gets a 304 unless the file changed (ETag).
// That saves the ~32 MB engine + shader download on every page load without ever serving an old file. The pack bytes
// are SHA-256 checked and the client asks for them with cache:'no-store'. Art may be cached outright.
const REVALIDATE = /\.(html|js|mjs|css|json|wasm|webmanifest)$/i;
const cacheFor = file => REVALIDATE.test(file) ? 'no-cache'
  : /\.(webp|png|jpe?g|gif|svg|ico|webm|mp4)$/i.test(file) ? 'public, max-age=3600' : 'no-store';
const etagOf = target => `"${target.size.toString(36)}-${target.mtime.getTime().toString(36)}"`;

// Text and wasm shrink 3x to 6x with brotli (kino-pipelines.json 22 MB -> ~3 MB, the engine wasm 9.6 MB -> ~3 MB),
// which matters for players reaching this machine over a home upload link. Packs are already brotli and are fetched
// in ranges and parts, so they are never re-compressed. Results are kept in memory per file version.
const COMPRESSIBLE = /\.(html|js|mjs|css|json|wasm|webmanifest|svg|txt|xml)$/i;
const compressed = new Map();
function brotliOf(target) {
  const key = target.abs + '@' + target.mtime.getTime();
  if (!compressed.has(key)) {
    compressed.set(key, readFile(target.abs).then(bytes => brotli(bytes, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: bytes.length },
    })).catch(error => { compressed.delete(key); throw error; }));
  }
  return compressed.get(key);
}

const ISOLATION = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
};

function send(req, res, status, headers, body = '') {
  const bytes = Buffer.byteLength(body);
  res.writeHead(status, { ...ISOLATION, 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': String(bytes), 'Cache-Control': 'no-store', ...headers });
  res.end(req.method === 'HEAD' ? undefined : body);
  log(req, status, bytes);
}

const mb = bytes => bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : bytes >= 1024 ? `${(bytes / 1024).toFixed(0)} kB` : `${bytes} B`;
function log(req, status, bytes, extra = '') {
  if (QUIET) return;
  const ms = `${(performance.now() - req.__t0).toFixed(0)}ms`;
  console.log(`${String(status)} ${mb(bytes).padStart(9)} ${ms.padStart(6)}  ${req.method} ${req.url}${extra}`);
}

// `bytes=N-`, `bytes=N-M` and `bytes=-N`. null: not a range this server understands (ignore the header, answer 200).
// 'unsatisfiable': a valid range that lies outside the file (answer 416).
function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match) return null;
  const [, from, to] = match;
  if (from === '' && to === '') return null;
  let start, end;
  if (from === '') {
    const length = Number(to);
    if (!length) return null;
    start = Math.max(0, size - length); end = size - 1;
  } else {
    start = Number(from);
    end = to === '' ? size - 1 : Math.min(Number(to), size - 1);
  }
  if (start >= size || start > end) return 'unsatisfiable';
  return { start, end };
}

// <rel> -> a file on disk. Extension-less requests first get the exact name (the <path>.part/<k> chunks), then
// <rel>.html (the clean page URLs), then index.html for a directory. Anything escaping ROOT is refused.
async function resolveTarget(rel) {
  if (rel.split('/').some(part => part === '..' || part.startsWith('.'))) return null;   // no parent escapes, no dotfiles (.git, .bo1z-backup)
  for (const candidate of rel.endsWith('/') ? [rel + 'index.html'] : [rel, rel + '.html']) {
    const abs = resolve(ROOT, candidate);
    if (abs !== ROOT && !abs.startsWith(ROOT + sep)) continue;
    try {
      const info = await stat(abs);
      if (info.isFile()) return { abs, size: info.size, mtime: info.mtime };
      if (info.isDirectory()) {
        const index = await stat(join(abs, 'index.html')).catch(() => null);
        if (index?.isFile()) return { abs: join(abs, 'index.html'), size: index.size, mtime: index.mtime };
      }
    } catch {}
  }
  return null;
}

// ?part=<k> needs the transport chunk the pack was split at. It is the map's own manifest transport.chunk (8 MiB), and
// it is a fact about the pack, not something to guess: without it the whole file would be answered and the download
// would fail, so an unknown chunk is a 404 and not a 200.
const chunks = new Map();
async function transportChunk(rel) {
  const segments = rel.split('/');
  const at = segments.indexOf('pack');
  if (at < 0) return 0;
  const mapRoot = segments.slice(0, at).join('/');
  if (chunks.has(mapRoot)) return chunks.get(mapRoot);
  let chunk = 0;
  for (const manifest of ['manifest.json', 'pack/web-manifest-horde.json']) {
    try {
      const transport = JSON.parse(await readFile(join(ROOT, mapRoot, manifest), 'utf8'))?.transport;
      if (transport?.encoding === 'br' && Number.isSafeInteger(transport.chunk) && transport.chunk > 0) { chunk = transport.chunk; break; }
    } catch {}
  }
  chunks.set(mapRoot, chunk);
  return chunk;
}

const handler = async (req, res) => {
  req.__t0 = performance.now();
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(req, res, 405, { Allow: 'GET, HEAD' }, 'Only GET and HEAD are served.\n');

  let url, pathname;
  try { url = new URL(req.url, `http://${req.headers.host || HOST}`); pathname = decodeURIComponent(url.pathname); }
  catch { return send(req, res, 400, {}, 'Bad request.\n'); }

  if (PREFIX !== '/' && (pathname === '/' || pathname === PREFIX.slice(0, -1))) {
    return send(req, res, 308, { Location: PREFIX + (url.search || '') }, `The site is mounted at ${PREFIX}\n`);
  }
  if (!pathname.startsWith(PREFIX)) return send(req, res, 404, {}, `Not found. The site is mounted at ${PREFIX}\n`);

  const rel = pathname.slice(PREFIX.length);
  const target = await resolveTarget(rel);
  if (!target) return send(req, res, 404, {}, `Not found: ${pathname}\n`);

  let status = 200, start = 0, end = target.size - 1;
  const range = req.headers.range;
  const part = url.searchParams.get('part');
  if (range) {
    const parsed = parseRange(range, target.size);
    if (parsed === 'unsatisfiable') return send(req, res, 416, { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes */${target.size}` }, '');
    if (parsed) { start = parsed.start; end = parsed.end; status = 206; }
  } else if (part !== null) {
    const chunk = /^\d+$/.test(part) ? await transportChunk(rel) : 0;
    if (!chunk) return send(req, res, 404, {}, `No ?part= transport for ${rel} (missing manifest transport.chunk); this pack reads its <path>.part/<k> split files instead.\n`);
    start = Number(part) * chunk;
    if (start >= target.size) return send(req, res, 404, {}, `Part ${part} is past the end of ${rel}.\n`);
    end = Math.min(target.size, start + chunk) - 1;
  }

  const whole = status === 200 && part === null;
  const etag = etagOf(target);
  if (whole && REVALIDATE.test(rel) && req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ...ISOLATION, ETag: etag, 'Cache-Control': cacheFor(rel), 'Last-Modified': target.mtime.toUTCString() });
    res.end(); log(req, 304, 0); return;
  }
  if (whole && COMPRESSIBLE.test(target.abs) && target.size > 1024 && /\bbr\b/.test(String(req.headers['accept-encoding'] || ''))) {
    let body;
    try { body = await brotliOf(target); } catch (error) { body = null; console.error(`brotli ${rel}: ${error.message}`); }
    if (body) {
      res.writeHead(200, {
        ...ISOLATION, 'Content-Type': typeOf(target.abs), 'Content-Encoding': 'br', 'Content-Length': String(body.length),
        Vary: 'Accept-Encoding', ETag: etag, 'Cache-Control': cacheFor(rel), 'Last-Modified': target.mtime.toUTCString(),
      });
      res.end(req.method === 'HEAD' ? undefined : body); log(req, 200, body.length, ` [br of ${mb(target.size)}]`); return;
    }
  }

  const length = end - start + 1;
  const headers = {
    ETag: etag,
    ...ISOLATION,
    'Content-Type': typeOf(target.abs),
    'Content-Length': String(length),
    'Accept-Ranges': 'bytes',
    'Cache-Control': cacheFor(rel),
    'Last-Modified': target.mtime.toUTCString(),
  };
  if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${target.size}`;
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || !length) { res.end(); log(req, status, length); return; }

  try { await pipeline(createReadStream(target.abs, { start, end }), res); log(req, status, length, status === 206 ? ` [${start}-${end}]` : part !== null ? ` [part ${part}]` : ''); }
  catch (error) {
    // The player closed the tab or the client aborted a stalled part; that is normal, not a server error.
    if (!res.destroyed) res.destroy();
    if (error.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.error(`${req.method} ${req.url}: ${error.message}`);
  }
};

// bo1z-coop-mod: HTTPS (LAN, cert from --cert/--key) on --port, and optional plain-HTTP loopback listener on --http-port
// (localhost is a secure context, so the engine runs there without TLS). Both serve the same handler.
import { readFileSync } from 'node:fs';
const CERT = option('cert', null), KEY = option('key', null), HTTP_PORT = Number(option('http-port', 0));
const servers = [];
if (CERT && KEY) servers.push({ server: createHttps({ cert: readFileSync(String(CERT)), key: readFileSync(String(KEY)) }, handler), host: HOST, port: PORT, tls: true });
else servers.push({ server: createHttp(handler), host: HOST, port: PORT, tls: false });
if (HTTP_PORT) servers.push({ server: createHttp(handler), host: '127.0.0.1', port: HTTP_PORT, tls: false });
for (const { server, host, port, tls } of servers) {
  server.on('clientError', (error, socket) => { if (!socket.destroyed) socket.destroy(); });
  server.on('error', error => { console.error(error.code === 'EADDRINUSE' ? `Port ${port} is already in use.` : `Server error: ${error.message}`); process.exit(1); });
  server.listen(port, host, () => console.log(`Serving ${ROOT}\n  ${tls ? 'https' : 'http'}://${host}:${port}${PREFIX}`));
}
