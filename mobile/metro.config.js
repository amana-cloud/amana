const http = require('node:http');
const { deviceAuth } = require('./dev/deviceAuth');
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
      (req.url.startsWith('/api/image?') || req.url === '/api/directory' || req.url.startsWith('/api/calendar/'));
    // The calendar's changes: made by Amana's server, with a JSON body or none (DELETE).
    const calendarWrite =
      ['POST', 'PATCH', 'DELETE'].includes(req.method) &&
      req.url.startsWith('/api/calendar/events') &&
      !req.url.includes('..');
    const upload = req.method === 'POST' && /^\/jmap\/upload\/[^/?]+\/$/.test(req.url);
    const events = req.method === 'GET' && req.url.startsWith('/jmap/eventsource/?');
    if (!session && !api && !download && !image && !upload && !events && !calendarWrite) {
      return deviceAuth(req, res, () => metro(req, res, next));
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
    const upstream = http.request(
      {
        hostname: '127.0.0.1',
        port: 8590,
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
  };
};
module.exports = config;
