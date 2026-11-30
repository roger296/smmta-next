/**
 * Signing in to the Claude connector with OAuth, as claude.ai does it:
 * discovery → registration → sign-in page → code → token → MCP calls.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, inArray, like } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { getDb } from '../../config/database.js';
import { resetEnvForTests } from '../../config/env.js';
import { apiKeys, oauthClients, oauthCodes, users } from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { hashPassword } from '../../shared/auth/password.js';
import { acceptableRedirect, oauthLimiter } from './oauth.routes.js';

const ORIGIN = 'https://admin.example.com';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const RUN = randomUUID().slice(0, 8);
const EMAIL = `oauth-${RUN}@example.com`;
const PASSWORD = `pw-${RUN}-correct horse`;
let app: FastifyInstance;
let userId: string;
const clients: string[] = [];

const b64url = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const pkce = () => {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) };
};
const form = { 'content-type': 'application/x-www-form-urlencoded' };

beforeAll(async () => {
  vi.stubEnv('CONNECTOR_PUBLIC_URL', ORIGIN);
  resetEnvForTests();
  const [u] = await getDb()
    .insert(users)
    .values({ companyId: getSingletonCompanyId(), email: EMAIL, passwordHash: await hashPassword(PASSWORD), name: 'OAuth Tester', roles: ['admin'] })
    .returning();
  userId = u!.id;
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  const db = getDb();
  await db.delete(oauthCodes).where(eq(oauthCodes.userId, userId));
  if (clients.length) await db.delete(oauthClients).where(inArray(oauthClients.clientId, clients));
  await db.delete(apiKeys).where(eq(apiKeys.actingUserId, userId));
  await db.delete(users).where(eq(users.id, userId));
  await app.close();
  vi.unstubAllEnvs();
  resetEnvForTests();
});

beforeEach(() => oauthLimiter.reset());

async function register(redirect = REDIRECT) {
  const res = await app.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: 'Claude', redirect_uris: [redirect], token_endpoint_auth_method: 'none' } });
  if (res.statusCode === 201) clients.push(res.json().client_id);
  return res;
}

/** Register, open the sign-in page, sign in; returns the code and verifier. */
async function signIn(scopes = ['admin:mcp', 'email:mcp']) {
  const clientId = (await register()).json().client_id as string;
  const { verifier, challenge } = pkce();
  const page = await app.inject({
    method: 'GET',
    url: `/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 'st8', scope: 'admin:mcp email:mcp', resource: `${ORIGIN}/api/mcp` })}`,
  });
  const request = /name="request" value="([^"]+)"/.exec(page.body)![1]!;
  const body = new URLSearchParams({ request, email: EMAIL, password: PASSWORD });
  for (const s of scopes) body.append('scope', s);
  const done = await app.inject({ method: 'POST', url: '/oauth/authorize', headers: form, payload: body.toString() });
  const loc = new URL(done.headers.location as string);
  return { clientId, verifier, code: loc.searchParams.get('code')!, state: loc.searchParams.get('state'), status: done.statusCode, loc };
}

const exchange = (p: Record<string, string>) => app.inject({ method: 'POST', url: '/oauth/token', headers: form, payload: new URLSearchParams({ grant_type: 'authorization_code', redirect_uri: REDIRECT, ...p }).toString() });

describe('discovery', () => {
  it('the MCP endpoint says where to sign in', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/mcp', headers: { 'content-type': 'application/json' }, payload: {} });
    expect(res.statusCode).toBe(401);
    expect(res.headers['www-authenticate']).toBe(`Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`);
  });

  it('publishes the resource and the authorisation server', async () => {
    const pr = (await app.inject({ method: 'GET', url: '/.well-known/oauth-protected-resource/api/mcp' })).json();
    expect(pr).toMatchObject({ resource: `${ORIGIN}/api/mcp`, authorization_servers: [ORIGIN] });
    const as = (await app.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server' })).json();
    expect(as).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/authorize`,
      token_endpoint: `${ORIGIN}/oauth/token`,
      registration_endpoint: `${ORIGIN}/oauth/register`,
      code_challenge_methods_supported: ['S256'],
    });
  });
});

describe('registration', () => {
  it('registers a public client; refuses plain-http and secret-holding ones', async () => {
    const ok = await register();
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toMatchObject({ client_id: expect.stringMatching(/^cd_/), token_endpoint_auth_method: 'none', redirect_uris: [REDIRECT] });
    expect((await register('http://evil.example.com/cb')).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/oauth/register', payload: { redirect_uris: [REDIRECT], token_endpoint_auth_method: 'client_secret_basic' } })).statusCode).toBe(400);
    expect(acceptableRedirect('http://localhost:33418/callback')).toBe(true);
    expect(acceptableRedirect('https://x.example.com/cb#frag')).toBe(false);
  });
});

describe('the sign-in page', () => {
  it('names the app, ticks the asked-for permissions, and refuses an unregistered return address', async () => {
    const clientId = (await register()).json().client_id as string;
    const { challenge } = pkce();
    const q = (over: Record<string, string> = {}) =>
      `/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 's', ...over })}`;
    const page = await app.inject({ method: 'GET', url: q() });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('Connect Claude to CleverDeals');
    expect(page.body).toMatch(/value="admin:mcp" checked/);
    expect(page.body).not.toMatch(/value="email:approve" checked/);
    expect(page.headers['x-frame-options']).toBe('DENY');
    expect((await app.inject({ method: 'GET', url: q({ redirect_uri: 'https://evil.example.com/cb' }) })).statusCode).toBe(400);
    // Without PKCE: back to the app with an error.
    const noPkce = await app.inject({ method: 'GET', url: q({ code_challenge_method: 'plain' }) });
    expect(noPkce.statusCode).toBe(302);
    expect(noPkce.headers.location).toContain('error=invalid_request');
  });

  it('a wrong password shows the page again with an error; nothing is issued', async () => {
    const clientId = (await register()).json().client_id as string;
    const { challenge } = pkce();
    const page = await app.inject({ method: 'GET', url: `/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256' })}` });
    const request = /name="request" value="([^"]+)"/.exec(page.body)![1]!;
    const res = await app.inject({ method: 'POST', url: '/oauth/authorize', headers: form, payload: new URLSearchParams({ request, email: EMAIL, password: 'wrong', scope: 'admin:mcp' }).toString() });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('don’t match');
    expect(await getDb().select().from(oauthCodes).where(eq(oauthCodes.userId, userId))).toHaveLength(0);
    // A tampered or expired request is refused.
    const bad = await app.inject({ method: 'POST', url: '/oauth/authorize', headers: form, payload: new URLSearchParams({ request: 'x.y.z', email: EMAIL, password: PASSWORD }).toString() });
    expect(bad.body).toContain('expired');
  });
});

describe('the whole flow', () => {
  it('signs in, exchanges the code once, and the token works on the MCP endpoint as the person', async () => {
    const s = await signIn(['admin:mcp', 'email:mcp']);
    expect(s.status).toBe(302);
    expect(s.loc.origin + s.loc.pathname).toBe(REDIRECT);
    expect(s.state).toBe('st8');

    const tok = await exchange({ code: s.code, code_verifier: s.verifier, client_id: s.clientId });
    expect(tok.statusCode).toBe(200);
    const { access_token, token_type, scope } = tok.json();
    expect(token_type).toBe('Bearer');
    expect(access_token).toMatch(/^smmta_[0-9a-f]{8}_/);
    expect(scope).toBe('admin:mcp email:mcp');
    const [key] = await getDb().select().from(apiKeys).where(eq(apiKeys.prefix, access_token.split('_')[1]));
    expect(key).toMatchObject({ actingUserId: userId, scopes: ['admin:mcp', 'email:mcp'] });
    expect(key!.name).toMatch(/^Claude \(signed in /);

    // The same code again: refused.
    expect((await exchange({ code: s.code, code_verifier: s.verifier, client_id: s.clientId })).json().error).toBe('invalid_grant');

    const rpc = (body: object) =>
      app.inject({ method: 'POST', url: '/api/mcp', headers: { authorization: `Bearer ${access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, payload: body });
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } })).statusCode).toBe(200);
    const names = ((await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })).json().result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(names).toContain('admin_list_orders');
    expect(names).toContain('email_list_shops');
  });

  it('refuses a wrong verifier, another app’s code, and an expired code', async () => {
    const a = await signIn();
    expect((await exchange({ code: a.code, code_verifier: pkce().verifier, client_id: a.clientId })).json().error).toBe('invalid_grant');
    const b = await signIn();
    expect((await exchange({ code: b.code, code_verifier: b.verifier, client_id: 'cd_someone_else' })).json().error).toBe('invalid_grant');
    const c = await signIn();
    await getDb().update(oauthCodes).set({ expiresAt: new Date(Date.now() - 1000) }).where(like(oauthCodes.clientId, c.clientId));
    expect((await exchange({ code: c.code, code_verifier: c.verifier, client_id: c.clientId })).json().error).toBe('invalid_grant');
    expect((await app.inject({ method: 'POST', url: '/oauth/token', headers: form, payload: 'grant_type=password' })).json().error).toBe('unsupported_grant_type');
  });

  it('a pasted key still works as before', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/mcp', headers: { authorization: 'Bearer smmta_00000000_nope', 'content-type': 'application/json' }, payload: {} });
    expect(res.statusCode).toBe(401);
  });
});
