/**
 * mcp-oauth.js: the pure parts of the OAuth 2.1 sign-in for /mcp.
 *
 * Clients register themselves (RFC 7591), and nothing is stored for that: the
 * client id carries its own redirect URIs and is signed. Only Google's account
 * linking addresses are accepted as redirect URIs, so a code can't be sent
 * anywhere else. PKCE (S256) is always required.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';

const REDIRECT_HOSTS = new Set([
  'oauth-redirect.googleusercontent.com',
  'oauth-redirect-sandbox.googleusercontent.com',
  'oauth-redirect-test.googleusercontent.com',
]);
const CODE_TTL_MS = 5 * 60_000;
const MAX_CODES = 100;

export class OAuthError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export function isAllowedRedirect(uri) {
  let u;
  try { u = new URL(uri); } catch { return false; }
  return u.protocol === 'https:' && REDIRECT_HOSTS.has(u.host) && !u.username && !u.password
    && !u.hash && /^\/[ra]\//.test(u.pathname);
}

const _same = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

export function makeOAuth(secret, now = Date.now) {
  // A key of its own: middleware/auth.js trusts anything signed with JWT_SECRET as a session.
  const key = createHash('sha256').update(`mcp-oauth:${secret}`).digest();
  const mac = s => createHmac('sha256', key).update(s).digest('base64url');
  const codes = new Map();

  return {
    register({ redirect_uris: uris, token_endpoint_auth_method: method = 'client_secret_basic' } = {}) {
      if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every(u => typeof u === 'string' && u.length <= 500 && isAllowedRedirect(u))) {
        throw new OAuthError('invalid_redirect_uri', "redirect_uris must be Google's account linking addresses");
      }
      if (!['none', 'client_secret_basic', 'client_secret_post'].includes(method)) {
        throw new OAuthError('invalid_client_metadata', 'Unsupported token_endpoint_auth_method');
      }
      const body = Buffer.from(JSON.stringify({ u: uris, m: method })).toString('base64url');
      const client_id = `${body}.${mac(`id:${body}`)}`;
      return {
        client_id,
        ...(method === 'none' ? {} : { client_secret: mac(`secret:${client_id}`), client_secret_expires_at: 0 }),
        redirect_uris: uris,
        token_endpoint_auth_method: method,
        grant_types: ['authorization_code'],
        response_types: ['code'],
      };
    },

    client(id) {
      const [body, sig, extra] = String(id || '').split('.');
      if (!body || !sig || extra !== undefined || !_same(sig, mac(`id:${body}`))) return null;
      const { u, m } = JSON.parse(Buffer.from(body, 'base64url').toString());
      return { id, redirectUris: u, method: m };
    },

    /** Throws OAuthError. Until this passes, never redirect to the given address. */
    checkAuthorize(q) {
      const client = this.client(q.client_id);
      if (!client) throw new OAuthError('invalid_client', 'Unknown app.');
      if (!client.redirectUris.includes(q.redirect_uri)) throw new OAuthError('invalid_request', "The return address doesn't match this app.");
      if (q.response_type !== 'code') throw new OAuthError('unsupported_response_type', 'Only the code flow is supported.');
      if (q.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(q.code_challenge || '')) {
        throw new OAuthError('invalid_request', 'PKCE with S256 is required.');
      }
      return client;
    },

    issueCode({ client_id, redirect_uri, code_challenge }, userId) {
      for (const [k, v] of codes) if (v.expires <= now()) codes.delete(k);
      if (codes.size >= MAX_CODES) codes.delete(codes.keys().next().value);
      const code = randomBytes(32).toString('base64url');
      codes.set(code, { client_id, redirect_uri, code_challenge, userId, expires: now() + CODE_TTL_MS });
      return code;
    },

    /** Returns the user id. A code works once, even when the exchange fails. */
    redeem({ grant_type, code, redirect_uri, code_verifier, client_id, client_secret }) {
      if (grant_type !== 'authorization_code') throw new OAuthError('unsupported_grant_type', 'Only authorization_code is supported');
      const client = this.client(client_id);
      if (!client || (client.method !== 'none' && !_same(client_secret || '', mac(`secret:${client_id}`)))) {
        throw new OAuthError('invalid_client', 'Unknown client');
      }
      const c = codes.get(code);
      codes.delete(code);
      const challenge = createHash('sha256').update(String(code_verifier || '')).digest('base64url');
      if (!c || c.expires <= now() || c.client_id !== client_id || c.redirect_uri !== redirect_uri || !_same(challenge, c.code_challenge)) {
        throw new OAuthError('invalid_grant', 'The code is invalid or expired');
      }
      return c.userId;
    },
  };
}
