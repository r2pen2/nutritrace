import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { isAllowedRedirect, makeOAuth } from '../server/lib/mcp-oauth.js';

const URI = 'https://oauth-redirect.googleusercontent.com/r/some-project';
const verifier = 'v'.repeat(50);
const code_challenge = createHash('sha256').update(verifier).digest('base64url');

function flow(method = 'none') {
  let t = 0;
  const o = makeOAuth('secret', () => t);
  const c = o.register({ redirect_uris: [URI], token_endpoint_auth_method: method });
  const ask = { client_id: c.client_id, redirect_uri: URI, response_type: 'code', code_challenge, code_challenge_method: 'S256' };
  const code = o.issueCode(ask, 7);
  const swap = { grant_type: 'authorization_code', code, redirect_uri: URI, code_verifier: verifier, client_id: c.client_id, client_secret: c.client_secret };
  return { o, c, ask, swap, wait: ms => { t += ms; } };
}

test('only Google account linking addresses can receive a code', () => {
  assert.ok(isAllowedRedirect(URI));
  for (const bad of ['http://oauth-redirect.googleusercontent.com/r/x', 'https://evil.com/r/x', 'https://oauth-redirect.googleusercontent.com.evil.com/r/x',
    'https://oauth-redirect.googleusercontent.com@evil.com/r/x', 'https://oauth-redirect.googleusercontent.com:444/r/x', 'https://oauth-redirect.googleusercontent.com/x', 'nope']) {
    assert.equal(isAllowedRedirect(bad), false, bad);
    assert.throws(() => makeOAuth('s').register({ redirect_uris: [URI, bad] }), { code: 'invalid_redirect_uri' });
  }
});
test('a code works once', () => {
  const { o, swap } = flow();
  assert.equal(o.redeem(swap), 7);
  assert.throws(() => o.redeem(swap), { code: 'invalid_grant' });
});
test('a code needs the right verifier and address, and expires', () => {
  for (const bad of [{ code_verifier: 'x' }, { code_verifier: undefined }, { redirect_uri: 'https://evil.com' }]) {
    const { o, swap } = flow();
    assert.throws(() => o.redeem({ ...swap, ...bad }), { code: 'invalid_grant' });
  }
  const { o, swap, wait } = flow();
  wait(5 * 60_000);
  assert.throws(() => o.redeem(swap), { code: 'invalid_grant' });
});
test('confidential clients need their secret', () => {
  const { o, swap } = flow('client_secret_post');
  assert.throws(() => o.redeem({ ...swap, client_secret: 'x' }), { code: 'invalid_client' });
  assert.equal(o.redeem(swap), 7);
});
test('forged clients, other addresses and missing PKCE are refused', () => {
  const { o, c, ask } = flow();
  assert.ok(o.checkAuthorize(ask));
  assert.equal(makeOAuth('other').client(c.client_id), null);
  for (const bad of [{ client_id: 'a.b' }, { client_id: undefined }, { redirect_uri: `${URI}2` }, { code_challenge: undefined }, { code_challenge_method: 'plain' }, { response_type: 'token' }]) {
    assert.throws(() => o.checkAuthorize({ ...ask, ...bad }));
  }
});
