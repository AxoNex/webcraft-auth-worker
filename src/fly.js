// Fly.io / plain Node.js HTTP adapter for the authentication proxy.
//
// The request policy, allowlist, upstream destinations, error shape and
// response headers all live in index.js. This file only translates between
// Node's HTTP primitives and the Fetch API objects used by that handler.

import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import worker from './index.js';

const FALLBACK_HOST = '0.0.0.0';
const FALLBACK_PORT = 8080;
const INTERNAL_ORIGIN = 'http://127.0.0.1';
const FALLBACK_HEADERS = Object.freeze({
  'Cache-Control': 'no-store',
  'Content-Type': 'application/json; charset=utf-8',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  Vary: 'Origin',
});
const FALLBACK_BODY = '{"error":{"code":"internal_error","message":"Internal error."}}';

export function resolvePort(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return FALLBACK_PORT;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) throw new RangeError('PORT must be an integer from 1 to 65535');
  const port = Number(text);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new RangeError('PORT must be an integer from 1 to 65535');
  }
  return port;
}

export function resolveHost(raw) {
  if (raw === undefined || raw === null) return FALLBACK_HOST;
  const host = String(raw).trim();
  return host === '' ? FALLBACK_HOST : host;
}

function requestHeadersFromNode(rawHeaders) {
  const headers = new Headers();
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    try {
      headers.append(rawHeaders[index], rawHeaders[index + 1]);
    } catch {
      // Node already parsed these headers; ignore only values Fetch rejects.
    }
  }
  return headers;
}

async function writeWorkerResponse(response, res) {
  res.statusCode = response.status;
  res.statusMessage = response.statusText || '';
  for (const [name, value] of response.headers) res.setHeader(name, value);

  if (response.body === null) {
    res.end();
    return;
  }
  await pipeline(Readable.fromWeb(response.body), res);
}

export function createFlyServer({ env = process.env, fetchImpl = worker.fetch } = {}) {
  return createServer((req, res) => {
    void (async () => {
      const controller = new AbortController();
      const abortOnClose = () => {
        if (!res.writableEnded) controller.abort();
      };
      res.on('close', abortOnClose);

      try {
        const method = req.method ?? 'GET';
        const headers = requestHeadersFromNode(req.rawHeaders ?? []);
        const init = {
          method,
          headers,
          signal: controller.signal,
        };

        // Node requires duplex for a streaming request body. Do not attach a
        // stream to GET/HEAD/OPTIONS: the shared handler deliberately ignores
        // request bodies on those methods and expects request.body to be null.
        if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
          init.body = Readable.toWeb(req);
          init.duplex = 'half';
        }

        const url = new URL(req.url ?? '/', INTERNAL_ORIGIN).href;
        const request = new Request(url, init);
        const response = await fetchImpl(request, env);
        if (res.destroyed) return;
        await writeWorkerResponse(response, res);
      } catch {
        if (res.destroyed || res.writableEnded) return;
        if (!res.headersSent) {
          res.writeHead(500, FALLBACK_HEADERS);
          res.end(FALLBACK_BODY);
        } else {
          res.destroy();
        }
      } finally {
        res.off('close', abortOnClose);
        if (!req.readableEnded) req.resume();
      }
    })();
  });
}

const isMain = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const server = createFlyServer();
  server.listen(resolvePort(process.env.PORT), resolveHost(process.env.HOST));

  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
