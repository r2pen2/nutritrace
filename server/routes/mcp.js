/**
 * /mcp: lets Gemini ("Hey Google, log 250 ml whole milk in NutriTrace") add
 * food and water to the diary. Added in Gemini under Settings, Connected Apps,
 * Custom apps, with the URL https://<this server>/mcp.
 *
 * A stateless MCP server (Streamable HTTP) with one tool, plus the OAuth
 * sign-in Gemini needs. Signing in creates a normal API token with only
 * write:diary, listed and revocable in Settings, API Tokens. See docs/mcp.md.
 */
import express, { Router } from 'express';
import db from '../db.js';
import { wrap, logger } from '../logger.js';
import { JWT_SECRET } from '../middleware/auth.js';
import { bearerAuth, requireScope } from '../middleware/bearer-auth.js';
import { makeRateLimiter } from '../middleware/rate-limit.js';
import { createToken } from '../lib/api-tokens.js';
import { makeOAuth, OAuthError } from '../lib/mcp-oauth.js';
import { logSentence, VoiceLogError } from '../lib/voice-log.js';
import { searchOff } from './api/v1/diary.js';

const SCOPE = 'write:diary';
const BASE_PATH = (process.env.BASE_URL || '').replace(/\/$/, '');
const oauth = makeOAuth(JWT_SECRET);
const router = Router();
const limit = makeRateLimiter({ max: 30, windowMs: 60_000, label: 'mcp-oauth' });
const form = express.urlencoded({ extended: false, limit: '20kb' });

// Plain http only for local development; everything public sits behind TLS.
const baseUrl = req => {
  const host = req.get('host') || 'localhost';
  return `${/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) ? 'http' : 'https'}://${host}${BASE_PATH}`;
};
const noStore = (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); };

// ── OAuth ────────────────────────────────────────────────────────────────

router.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], (req, res) => {
  const base = baseUrl(req);
  res.json({ resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: [SCOPE], bearer_methods_supported: ['header'] });
});

router.get('/.well-known/oauth-authorization-server', (req, res) => {
  const base = baseUrl(req);
  res.json({
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'],
    scopes_supported: [SCOPE],
  });
});

const oauthFail = (res, e) => {
  if (!(e instanceof OAuthError)) throw e;
  logger.warn(`[mcp] OAuth refused: ${e.code} (${e.message})`);
  res.status(e.code === 'invalid_client' ? 401 : 400).json({ error: e.code, error_description: e.message });
};

router.post('/oauth/register', limit, noStore, (req, res) => {
  try { res.status(201).json(oauth.register(req.body)); } catch (e) { oauthFail(res, e); }
});

const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const page = (res, status, body) => res.status(status).set({
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
}).type('html').send(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect to NutriTrace</title><style>
body{font:17px/1.5 system-ui,sans-serif;background:#0a0b0f;color:#f2f3f5;margin:0;display:grid;place-items:center;min-height:100vh}
main{max-width:24rem;padding:1.5rem}h1{font-size:1.4rem}a{color:#8ab4ff}
button{font:inherit;padding:.7rem 1.4rem;border-radius:.6rem;border:1px solid #555;background:none;color:inherit;margin-right:.6rem;cursor:pointer}
button[value=allow]{background:#f2f3f5;color:#0a0b0f}</style></head><body><main>${body}</main></body></html>`);

const FIELDS = ['client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'state'];
const sessionUser = req => req.user?.id && req.user.csrf
  ? db.prepare('SELECT id, username FROM users WHERE id = ?').get(req.user.id) : null;

/** Checks the request and the signed-in user, or answers with an error page and returns null. */
function begin(req, res, q) {
  try { oauth.checkAuthorize(q); } catch (e) {
    if (!(e instanceof OAuthError)) throw e;
    logger.warn(`[mcp] authorize refused: ${e.code} (${e.message})`);
    page(res, 400, `<h1>Can't connect</h1><p>${esc(e.message)}</p>`);
    return null;
  }
  const user = sessionUser(req);
  if (!user) {
    page(res, 401, `<h1>Sign in first</h1><p><a href="${esc(BASE_PATH)}/" target="_blank" rel="noopener">Sign in to NutriTrace</a> in a new tab, then come back here and reload this page.</p>`);
  }
  return user;
}

router.get('/oauth/authorize', noStore, (req, res) => {
  const user = begin(req, res, req.query);
  if (!user) return;
  const hidden = FIELDS.filter(f => typeof req.query[f] === 'string')
    .map(f => `<input type="hidden" name="${f}" value="${esc(req.query[f])}">`).join('');
  page(res, 200, `<h1>Let Google Gemini log food?</h1>
<p>It can add food and water to <b>${esc(user.username)}</b>'s diary. It can't read, change or delete anything.</p>
<p>You can disconnect it in Settings, API Tokens.</p>
<form method="post" action="${esc(BASE_PATH)}/oauth/authorize">${hidden}<input type="hidden" name="csrf" value="${esc(req.user.csrf)}">
<button name="answer" value="allow">Allow</button><button name="answer" value="deny">Cancel</button></form>`);
});

router.post('/oauth/authorize', form, noStore, (req, res) => {
  const q = req.body || {};
  const user = begin(req, res, q);
  if (!user) return;
  if (q.csrf !== req.user.csrf) return page(res, 403, '<h1>Try again</h1><p>This page expired. Start again from Gemini.</p>');
  const to = new URL(q.redirect_uri);
  if (q.answer === 'allow') to.searchParams.set('code', oauth.issueCode(q, user.id));
  else to.searchParams.set('error', 'access_denied');
  if (q.state) to.searchParams.set('state', q.state);
  res.redirect(303, to.href);
});

router.post('/oauth/token', limit, form, noStore, (req, res) => {
  const p = { ...req.body };
  const basic = /^Basic\s+(\S+)$/i.exec(req.get('authorization') || '');
  try {
    if (basic) {
      const [id, secret = ''] = Buffer.from(basic[1], 'base64').toString().split(':');
      try { p.client_id = decodeURIComponent(id); p.client_secret = decodeURIComponent(secret); }
      catch { throw new OAuthError('invalid_client', 'Bad Basic credentials'); }
    }
    const userId = oauth.redeem(p);
    const { raw } = createToken({ userId, name: 'Google Gemini', scopes: [SCOPE] });
    res.json({ access_token: raw, token_type: 'Bearer', scope: SCOPE });
  } catch (e) { oauthFail(res, e); }
});

// ── MCP ──────────────────────────────────────────────────────────────────

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const TOOL = {
  name: 'log_food_or_water',
  title: 'Log food or water',
  description: 'Add food or drink the user just had to their NutriTrace diary. Use it when they say they ate or drank something, '
    + 'or ask to log or track food or water. Every item needs an amount: "250 ml whole milk", "2 eggs and 1 slice of toast for breakfast", '
    + '"500 ml water". If the user gave no amount, ask for it; never guess one. Call it once per request. '
    + 'The reply says what was saved, or why nothing was.',
  inputSchema: {
    type: 'object',
    properties: {
      text: { type: 'string', description: 'What they had, with amounts, in their own words. Add "for breakfast", "for lunch" or "for dinner" only if they named the meal; otherwise it goes to Snacks.' },
    },
    required: ['text'],
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
};

/** The user's own date and time; the server's clock is often UTC. */
function localNow(userId) {
  const row = db.prepare("SELECT value FROM user_settings WHERE user_id = ? AND key = 'timezone' AND deleted_at IS NULL").get(userId);
  let timeZone;
  try { timeZone = JSON.parse(row.value) || undefined; new Date().toLocaleString('en-US', { timeZone }); } catch { timeZone = undefined; }
  const now = new Date();
  return {
    date: now.toLocaleDateString('sv-SE', { timeZone }),
    time: now.toLocaleTimeString('en-US', { timeZone, hour: 'numeric', minute: '2-digit' }).replace(/\s/g, ' '),
  };
}

async function callTool(req, params) {
  const say = (text, isError = false) => ({ content: [{ type: 'text', text }], isError });
  const text = params?.arguments?.text;
  if (typeof text !== 'string' || !text.trim() || text.length > 300) return say('Say what you had, in at most 300 characters.', true);
  try {
    const out = await logSentence({ db, uid: req.apiUser.id, text, searchOff, ...localNow(req.apiUser.id) });
    return say(out.message);
  } catch (e) {
    if (!(e instanceof VoiceLogError)) throw e;
    return say(`Nothing was logged. ${e.message}`, true);
  }
}

const challenge = (req, res, next) => {
  res.set('WWW-Authenticate', `Bearer resource_metadata="${baseUrl(req)}/.well-known/oauth-protected-resource", scope="${SCOPE}"`);
  next();
};

router.post('/mcp', noStore, challenge, bearerAuth, requireScope(SCOPE), wrap(async (req, res) => {
  res.removeHeader('WWW-Authenticate');
  const msg = req.body;
  const reply = o => res.json({ jsonrpc: '2.0', id: msg?.id ?? null, ...o });
  if (!msg || Array.isArray(msg) || msg.jsonrpc !== '2.0') return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } });
  if (msg.id === undefined || typeof msg.method !== 'string') return res.status(202).end();   // notifications
  logger.info(`[mcp] ${msg.method}`);
  switch (msg.method) {
    case 'initialize': {
      const asked = msg.params?.protocolVersion;
      return reply({ result: {
        protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'nutritrace', title: 'NutriTrace', version: '1.0.0' },
      } });
    }
    case 'ping': return reply({ result: {} });
    case 'tools/list': return reply({ result: { tools: [TOOL] } });
    case 'tools/call':
      if (msg.params?.name !== TOOL.name) return reply({ error: { code: -32602, message: 'Unknown tool' } });
      return reply({ result: await callTool(req, msg.params) });
    default: return reply({ error: { code: -32601, message: 'Method not found' } });
  }
}));
// No server-to-client stream and no sessions.
router.all('/mcp', (req, res) => res.status(405).set('Allow', 'POST').json({ error: 'POST only' }));

export default router;
