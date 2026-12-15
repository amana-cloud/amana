const http = require('node:http');
const https = require('node:https');
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);
const enhanceMiddleware = config.server.enhanceMiddleware;
config.server.enhanceMiddleware = (middleware, server) => {
  const metro = enhanceMiddleware?.(middleware, server) ?? middleware;
  return (req, res, next) => {
    const session = req.method === 'GET' && req.url === '/jmap/session';
    const api = req.method === 'POST' && ['/jmap', '/jmap/', '/api/unsubscribe'].includes(req.url);
    const download = req.method === 'GET' && req.url.startsWith('/jmap/download/') && !req.url.includes('..');
    const image =
      req.method === 'GET' &&
      (req.url.startsWith('/api/image?') ||
        req.url === '/api/directory' ||
        req.url === '/api/me' ||
        req.url === '/api/me/profile' ||
        req.url.startsWith('/api/calendar/'));
    // Another Amana instance, for the web app: the browser may not call it (CORS), Metro relays.
    const relay = /^\/relay\/([A-Za-z0-9_-]+)(\/.*)?$/.exec(req.url);
    if (relay) {
      return relayTo(req, res, relay[1], relay[2] ?? '/');
    }
    // Timu answers on its own port: its API and its stream of changes, passed on as they come.
    if ((req.url === '/timu' || req.url.startsWith('/timu/')) && !req.url.includes('..')) {
      return forward(req, res, 8591, {
        ...(req.headers['content-type'] && { 'content-type': req.headers['content-type'] }),
        ...(req.headers['content-length'] && { 'content-length': req.headers['content-length'] }),
        ...(req.headers.accept && { accept: req.headers.accept }),
        ...(req.headers.authorization && { authorization: req.headers.authorization }),
      });
    }
    // The person's names, changed from the settings.
    const profile = req.method === 'PUT' && req.url === '/api/me/profile';
    // The calendar's changes: made by Amana's server, with a JSON body or none (DELETE).
    const calendarWrite =
      ['POST', 'PATCH', 'DELETE'].includes(req.method) &&
      req.url.startsWith('/api/calendar/events') &&
      !req.url.includes('..');
    const upload = req.method === 'POST' && /^\/jmap\/upload\/[^/?]+\/$/.test(req.url);
    const events = req.method === 'GET' && req.url.startsWith('/jmap/eventsource/?');
    // Signing in, through the sync service: what the instance offers, the password, the session.
    const signIn =
      (req.method === 'GET' && (req.url === '/api/instance' || req.url === '/api/auth/session')) ||
      (req.method === 'POST' && ['/api/auth/password', '/api/auth/logout'].includes(req.url));
    if (signIn) {
      return forward(req, res, 8590, {
        ...(req.headers['content-type'] && { 'content-type': req.headers['content-type'] }),
        ...(req.headers['content-length'] && { 'content-length': req.headers['content-length'] }),
        ...(req.headers.accept && { accept: req.headers.accept }),
        ...(req.headers.authorization && { authorization: req.headers.authorization }),
      });
    }
    if (!session && !api && !download && !image && !upload && !events && !calendarWrite && !profile) {
      return metro(req, res, next);
    }
    const headers = events
      ? { accept: 'text/event-stream' }
      : download || image || (calendarWrite && req.method === 'DELETE')
        ? {}
        : { 'content-type': upload ? (req.headers['content-type'] ?? 'application/octet-stream') : 'application/json' };
    if (upload && req.headers['content-length']) {
      headers['content-length'] = req.headers['content-length'];
    }
    if (req.headers.authorization) {
      headers.authorization = req.headers.authorization;
    }
    forward(req, res, 8590, headers);
  };
};

/**
 * A request passed on to another Amana instance, whose origin is the path's first segment (base64url,
 * src/shared/relay.ts). Only HTTPS instances, and HTTP ones on this machine: the relay is no open
 * proxy for the network Metro listens on.
 */
function relayTo(req, res, encoded, path) {
  let target;
  try {
    target = new URL(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    res.writeHead(400);
    return res.end();
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) || target.hostname.endsWith('.localhost');
  if (
    target.origin !== `${target.protocol}//${target.host}` ||
    (target.protocol !== 'https:' && !(target.protocol === 'http:' && local))
  ) {
    res.writeHead(403);
    return res.end();
  }
  const headers = {};
  for (const name of ['authorization', 'content-type', 'content-length', 'accept']) {
    if (req.headers[name]) {
      headers[name] = req.headers[name];
    }
  }
  const client = target.protocol === 'https:' ? https : http;
  const upstream = client.request(
    {
      hostname: target.hostname.replace(/^\[|\]$/g, ''),
      port: target.port || undefined,
      path,
      method: req.method,
      headers,
    },
    (reply) => {
      res.writeHead(reply.statusCode, {
        'content-type': reply.headers['content-type'] ?? 'application/octet-stream',
        'cache-control': 'no-store',
      });
      reply.pipe(res);
    },
  );
  res.on('close', () => upstream.destroy());
  upstream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(502);
    }
    res.end();
  });
  req.pipe(upstream);
}

/** The request passed on to a local service, its answer streamed back as it comes. */
function forward(req, res, port, headers) {
  const upstream = http.request(
    {
      hostname: '127.0.0.1',
      port,
      path: req.url,
      method: req.method,
      headers,
    },
    (reply) => {
      res.writeHead(reply.statusCode, {
        'content-type': reply.headers['content-type'] ?? 'application/json',
        'cache-control': 'no-store',
      });
      reply.pipe(res);
    },
  );
  // A client that leaves (an event stream closed) closes its upstream request too.
  res.on('close', () => upstream.destroy());
  upstream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(502);
    }
    res.end();
  });
  req.pipe(upstream);
}
module.exports = config;
