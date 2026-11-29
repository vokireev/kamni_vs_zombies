#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDedicatedRoom } from './relay/src/protocol.js';

const LISTEN_HOST = '127.0.0.1';
const LISTEN_PORT = 20102;
const GAME_HOST = '127.0.0.1';
const GAME_PORT = 20101;
const RELAY_HOST = '127.0.0.1';
const RELAY_PORT = 18787;
const originFile = process.argv[2];

function readOrigin() {
  if (!originFile || !isAbsolute(originFile)) return null;
  try {
    const value = fs.readFileSync(originFile, 'utf8').trim();
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.origin !== value || url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

let publicOrigin = null;
let originUrl = null;
function loadOrigin() {
  if (!publicOrigin) {
    publicOrigin = readOrigin();
    originUrl = publicOrigin ? new URL(publicOrigin) : null;
  }
}
const isolationHeaders = {
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-embedder-policy': 'require-corp',
  'cross-origin-resource-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
};

function send(res, status, body = '') {
  res.writeHead(status, { ...isolationHeaders, 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}

function hostMatches(req) {
  return Boolean(originUrl && req.headers.host === originUrl.host);
}

function requestUrl(req) {
  if (typeof req.url !== 'string' || !req.url.startsWith('/') || req.url.startsWith('//')) return null;
  try { return new URL(req.url, 'http://gateway.invalid'); } catch { return null; }
}

function safeGamePath(pathname) {
  if (!pathname.startsWith('/bo1z/')) return false;
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return false; }
  if (decoded.includes('\\') || decoded.includes('\0')) return false;
  const segments = decoded.split('/');
  if (segments.some((part) => part === '.' || part === '..' || part.startsWith('.'))) return false;
  // The public game tree contains browser assets, but never expose its server entry points.
  if (segments.some((part) => /^(?:serve|server|online-gateway)(?:\.[^.]*)?$/i.test(part))) return false;
  return true;
}

function upstreamHeaders(headers) {
  const result = {};
  for (const name of ['accept', 'accept-encoding', 'range', 'if-range', 'if-none-match', 'if-modified-since', 'cache-control']) {
    if (headers[name] !== undefined) result[name] = headers[name];
  }
  return result;
}

const server = http.createServer((req, res) => {
  loadOrigin();
  const url = requestUrl(req);
  if (!url) return send(res, 400, 'Bad request\n');
  if (!publicOrigin && req.method === 'GET' && url.pathname === '/health') {
    return send(res, 200, 'ok\n');
  }
  if (!publicOrigin) return send(res, 503, 'Public origin is not configured\n');
  if (!hostMatches(req)) return send(res, 421, 'Host does not match configured origin\n');

  if (url.pathname === '/health' || url.pathname === '/usage') {
    if (req.method !== 'GET') return send(res, 405, 'Method not allowed\n');
    return proxyHttp(req, res, RELAY_HOST, RELAY_PORT, `${url.pathname}${url.search}`, true);
  }
  if (url.pathname === '/bo1z' && (req.method === 'GET' || req.method === 'HEAD')) {
    res.writeHead(308, { ...isolationHeaders, Location: `/bo1z/${url.search}`, 'Content-Length': '0', 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (url.pathname === '/') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed\n');
    res.writeHead(302, { ...isolationHeaders, Location: '/bo1z/kino', 'Content-Length': '0', 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (!['GET', 'HEAD'].includes(req.method)) return send(res, 405, 'Method not allowed\n');
  if ((req.headers['content-length'] && Number(req.headers['content-length']) > 0) || req.headers['transfer-encoding']) return send(res, 400, 'Request body not allowed\n');
  if (!safeGamePath(url.pathname)) return send(res, 404, 'Not found\n');
  proxyHttp(req, res, GAME_HOST, GAME_PORT, `${url.pathname}${url.search}`, true);
});

function proxyHttp(req, res, host, port, path, addIsolation) {
  const headers = upstreamHeaders(req.headers);
  headers.host = `${host}:${port}`;
  const upstream = http.request({ host, port, method: req.method, path, headers }, (response) => {
    if (response.statusCode >= 500) { response.resume(); return send(res, 502, 'Game service unavailable\n'); }
    const out = { ...response.headers };
    delete out.connection;
    delete out['keep-alive'];
    delete out['transfer-encoding'];
    if (addIsolation) Object.assign(out, isolationHeaders);
    response.on('error', () => res.destroy());
    res.writeHead(response.statusCode || 502, out);
    if (req.method === 'HEAD') { response.resume(); res.end(); } else response.pipe(res);
  });
  upstream.on('error', () => { if (!res.headersSent) send(res, 502, 'Upstream unavailable\n'); else res.destroy(); });
  req.on('aborted', () => upstream.destroy());
  res.on('close', () => { if (!res.writableEnded) upstream.destroy(); });
  req.on('error', () => upstream.destroy());
  upstream.end();
}

server.on('upgrade', (req, client, head) => {
  loadOrigin();
  const url = requestUrl(req);
  if (!url) return rejectUpgrade(client, 400, 'Bad Request');
  if (!publicOrigin || !hostMatches(req)) return rejectUpgrade(client, 421, 'Misdirected Request');
  if (req.method !== 'GET' || !/^\/v1\/rooms\/[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/.test(url.pathname)) {
    return rejectUpgrade(client, 404, 'Not Found');
  }
  if (req.headers.origin !== publicOrigin) return rejectUpgrade(client, 403, 'Forbidden');
  if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket' || !req.headers['sec-websocket-key'] || req.headers['sec-websocket-version'] !== '13') {
    return rejectUpgrade(client, 426, 'Upgrade Required');
  }
  const role = url.searchParams.get('role');
  const room = decodeURIComponent(url.pathname.slice('/v1/rooms/'.length));
  const version = url.searchParams.get('v') ?? '4';
  const guestId = url.searchParams.get('id') ?? '';
  if (!['host', 'guest'].includes(role) || version !== '4' || (role === 'guest' && !/^[a-z0-9]{8,32}$/.test(guestId))) {
    return rejectUpgrade(client, 400, 'Bad Request');
  }
  if (role === 'host' && isDedicatedRoom(room)) return rejectUpgrade(client, 403, 'Forbidden');

  const upstream = http.request({
    host: RELAY_HOST,
    port: RELAY_PORT,
    method: 'GET',
    path: `${url.pathname}${url.search}`,
    headers: {
      Host: `${RELAY_HOST}:${RELAY_PORT}`,
      Origin: `http://${RELAY_HOST}:${GAME_PORT}`,
      Upgrade: 'websocket',
      Connection: 'Upgrade',
      'Sec-WebSocket-Key': req.headers['sec-websocket-key'],
      'Sec-WebSocket-Version': '13',
      ...(req.headers['sec-websocket-protocol'] ? { 'Sec-WebSocket-Protocol': req.headers['sec-websocket-protocol'] } : {}),
      ...(req.headers['sec-websocket-extensions'] ? { 'Sec-WebSocket-Extensions': req.headers['sec-websocket-extensions'] } : {}),
    },
  });
  upstream.on('upgrade', (response, socket, upstreamHead) => {
    const rawHeaders = [];
    for (let index = 0; index < response.rawHeaders.length; index += 2) rawHeaders.push(`${response.rawHeaders[index]}: ${response.rawHeaders[index + 1]}`);
    client.write(`HTTP/${response.httpVersion} ${response.statusCode} ${response.statusMessage}\r\n${rawHeaders.join('\r\n')}\r\n\r\n`);
    if (head.length) socket.write(head);
    if (upstreamHead.length) client.write(upstreamHead);
    socket.pipe(client);
    client.pipe(socket);
    socket.on('error', () => client.destroy());
    client.on('error', () => socket.destroy());
    client.on('close', () => socket.destroy());
    socket.on('close', () => { if (!client.destroyed) client.end(); });
  });
  upstream.on('response', (response) => {
    if (client.destroyed) return response.destroy();
    rejectUpgrade(client, response.statusCode || 502, 'Upgrade refused');
    response.resume();
  });
  upstream.on('error', () => { if (!client.destroyed) rejectUpgrade(client, 502, 'Bad Gateway'); });
  client.on('error', () => upstream.destroy());
  client.on('close', () => upstream.destroy());
  upstream.end();
});

function rejectUpgrade(socket, status, message) {
  if (socket.destroyed) return;
  socket.end(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

// A restarted gateway also stops when its owning sharing session ends.
setInterval(() => {
  if (publicOrigin && publicOrigin !== readOrigin()) process.exit(0);
}, 1000).unref();
server.listen(LISTEN_PORT, LISTEN_HOST);
server.on('error', (error) => { console.error(error.message); process.exitCode = 1; });

// Keep the entry point intentionally standalone; the origin file contains one exact https:// origin.
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  if (!originFile || !isAbsolute(originFile)) console.error('Usage: node online-gateway.mjs /absolute/path/to/public-origin-file');
}
