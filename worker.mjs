import { createServer } from 'node:http';
import { handleAsNodeRequest } from 'cloudflare:node';

const PORT = 8080;

// Cloudflare Workers' nodejs_compat does not provide node:tty; bundled Node
// dependencies probe it at import time. Register a safe stub before loading SSR.
try {
  const Module = (await import('node:module')).default;
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'node:tty' || request === 'tty') {
      return { isatty: () => false, default: { isatty: () => false } };
    }
    return origLoad.apply(this, [request, parent, isMain]);
  };
} catch {}

// Lazy-load the built Angular/Express handler.
let handlerPromise;
function getHandler() {
  handlerPromise ??= import('./dist/MPELA/server/server.mjs').then((m) => m.reqHandler);
  return handlerPromise;
}

const server = createServer(async (req, res) => {
  try {
    const handler = await getHandler();
    return handler(req, res);
  } catch (err) {
    console.error(err);
    res.statusCode = 500;
    res.setHeader('content-type', 'text/plain; charset=utf-8');
    res.end('Internal Server Error');
  }
});

server.listen(PORT);

function isApiRequest(url) {
  return url.pathname === '/api' || url.pathname.startsWith('/api/');
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob: https:",
    "connect-src 'self' https://static.cloudflareinsights.com",
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
    'upgrade-insecure-requests',
  ].join('; '),
};

function withSecurityHeaders(response, cacheControl) {
  if (!response) return response;
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(name)) headers.set(name, value);
  }
  if (cacheControl) headers.set('Cache-Control', cacheControl);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request, env) {
    const envObj = env && typeof env === 'object' ? env : {};
    for (const [key, value] of Object.entries(envObj)) {
      if (typeof value === 'string') process.env[key] = value;
    }

    const url = new URL(request.url);
    if (isApiRequest(url)) {
      return withSecurityHeaders(await handleAsNodeRequest(PORT, request));
    }

    if (envObj.ASSETS && typeof envObj.ASSETS.fetch === 'function') {
      const asset = await envObj.ASSETS.fetch(request);
      if (asset && asset.status !== 404) {
        const longCache = url.pathname.startsWith('/products/') || url.pathname === '/logo.jpg';
        return withSecurityHeaders(asset, longCache ? 'public, max-age=31536000, immutable' : undefined);
      }
    }

    return withSecurityHeaders(await handleAsNodeRequest(PORT, request));
  },
};
