// Dev-server endpoints for signing in from Expo Go, whose phone can't reach the provider: the
// password typed in the app (password grant), or the device authorization flow, where the user
// enters their password on the computer and its form posts it directly to the provider.
const { URLSearchParams } = require('node:url');

const deviceGrant = 'urn:ietf:params:oauth:grant-type:device_code';
const routes = new Set(['/expo-go/device', '/expo-go/token', '/expo-go/revoke']);
// As the app asks for them (src/shared/auth.ts): the mail server refuses a token without its own scopes.
const SCOPE = [
  'openid profile email offline_access',
  'urn:ietf:params:oauth:scope:mail',
  'urn:ietf:params:oauth:scope:calendars',
  'urn:ietf:params:oauth:scope:contacts',
].join(' ');

async function deviceAuth(req, res, next) {
  const issuer = process.env.EXPO_PUBLIC_OIDC_ISSUER || 'http://issuerd.localhost:8592/realms/amana';
  const verify = new URL(`${issuer}/protocol/openid-connect/auth/device-verify`);
  if (req.method === 'GET' && req.url === '/expo-go') {
    res.setHeader('cache-control', 'no-store');
    if (!['localhost', '127.0.0.1'].includes(req.headers.host?.split(':')[0])) {
      res.writeHead(403);
      return res.end();
    }
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.setHeader(
      'content-security-policy',
      `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action ${verify.origin}`,
    );
    const action = verify.href.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
    return res.end(`<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connecter Expo Go · Amana</title>
<style>body{font:1rem/1.5 system-ui;color:#172321;max-width:28rem;margin:10vh auto;padding:1rem}label,input,button{display:block}input,button{box-sizing:border-box;font:inherit;width:100%;padding:.65rem;margin:.25rem 0 1rem}button{background:#0c6853;color:white;border:0;border-radius:.4rem}</style>
<h1>Connecter Expo Go</h1><p>Saisis le code affiché sur ton Android pour y ouvrir ta messagerie de développement.</p>
<form action="${action}" method="post">
<label>Code affiché sur Android<input name="user_code" required autocomplete="off"></label>
<label>Identifiant Amana<input name="username" required autocomplete="username"></label>
<label>Mot de passe<input name="password" type="password" required autocomplete="current-password"></label>
<button>Autoriser la connexion</button></form></html>`);
  }
  if (!routes.has(req.url)) {
    return next();
  }
  res.setHeader('cache-control', 'no-store');
  res.setHeader('content-type', 'application/json');
  const fail = (status, error) => {
    res.statusCode = status;
    res.end(JSON.stringify({ error }));
  };
  if (req.method !== 'POST') {
    return fail(405, 'invalid_request');
  }

  const form = new URLSearchParams({ client_id: process.env.EXPO_PUBLIC_OIDC_CLIENT_ID || 'amana-web' });
  let endpoint;
  try {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 16384) {
        return fail(413, 'invalid_request');
      }
    }
    const input = new URLSearchParams(body);
    if (req.url === '/expo-go/device') {
      endpoint = 'auth/device';
      form.set('scope', SCOPE);
    } else if (req.url === '/expo-go/revoke' && input.get('token')) {
      endpoint = 'revoke';
      form.set('token', input.get('token'));
    } else if (req.url === '/expo-go/token') {
      const grant = input.get('grant_type');
      endpoint = 'token';
      form.set('grant_type', grant);
      if (grant === 'password') {
        // The username and password typed in the app, passed on as they came.
        if (!input.get('username') || !input.get('password')) {
          return fail(400, 'invalid_request');
        }
        form.set('username', input.get('username'));
        form.set('password', input.get('password'));
        form.set('scope', SCOPE);
      } else if (grant === deviceGrant || grant === 'refresh_token') {
        const key = grant === deviceGrant ? 'device_code' : 'refresh_token';
        if (!input.get(key)) {
          return fail(400, 'invalid_request');
        }
        form.set(key, input.get(key));
      } else {
        return fail(400, 'unsupported_grant_type');
      }
    } else {
      return fail(400, 'invalid_request');
    }
    const upstream = await fetch(`${issuer}/protocol/openid-connect/${endpoint}`, {
      method: 'POST',
      body: form,
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    res.statusCode = upstream.status;
    if (endpoint === 'auth/device' && upstream.ok) {
      const device = await upstream.json();
      // issuerd 0.2.9 advertises its POST-only verification endpoint.
      if (device.verification_uri === verify.href) {
        device.verification_uri = `http://localhost:${req.socket.localPort}/expo-go`;
        delete device.verification_uri_complete;
      }
      return res.end(JSON.stringify(device));
    }
    res.end(await upstream.text());
  } catch {
    fail(502, 'issuer_unavailable');
  }
}

module.exports = { deviceAuth };
