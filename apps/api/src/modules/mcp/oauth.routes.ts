/**
 * Sign-in for the Claude connector (docs/MCP-CONNECTOR.md): the OAuth 2.1
 * flow MCP clients such as claude.ai use, so connecting is "press Connect,
 * sign in, tick what Claude may do" rather than pasting a key.
 *
 *  GET  /.well-known/oauth-protected-resource[/api/mcp]  RFC 9728: the MCP
 *       endpoint and where to sign in for it.
 *  GET  /.well-known/oauth-authorization-server          RFC 8414 metadata
 *       (also served at /.well-known/openid-configuration for clients that
 *       look there).
 *  POST /oauth/register   RFC 7591 dynamic client registration. Public
 *       clients only (no secret), https or localhost redirect addresses.
 *  GET  /oauth/authorize  the sign-in and consent page.
 *  POST /oauth/authorize  checks the admin email and password, then sends
 *       the browser back to the client with a one-time code (10 minutes).
 *  POST /oauth/token      code + PKCE verifier (S256 only) → an access token.
 *
 * The access token IS a connector API key (`smmta_…`), issued to the person
 * who signed in with the permissions they ticked. So nothing downstream
 * changes: the MCP endpoint checks it like any key, the admin tools act as
 * that person, every call lands in mcp_audit, and Settings → Claude
 * connector lists it and revokes it. It doesn't expire; revoke it there.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../../config/database.js';
import { getEnv } from '../../config/env.js';
import { oauthClients, oauthCodes, users } from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { verifyPassword } from '../../shared/auth/password.js';
import { ApiKeyService } from '../admin/api-keys.service.js';
import { escapeHtml } from '../email/public/pages.js';
import { clientIp, IpRateLimiter } from '../email/lib/ip-rate-limit.js';

/** What a person can let Claude do, as API key scopes. */
export const CONNECTOR_SCOPES = [
  { scope: 'admin:mcp', label: 'Work in the whole admin as me', hint: 'Orders, products, stock, customers — everything you can do in the web admin.', default: true },
  { scope: 'email:mcp', label: 'Use the messaging tools', hint: 'Contacts, audiences, campaigns, reports. Nothing is sent without your send mode allowing it.', default: true },
  { scope: 'email:approve', label: 'Approve email campaigns', hint: 'Without this, a person approves large campaigns in the admin.', default: false },
] as const;
const SCOPE_NAMES: string[] = CONNECTOR_SCOPES.map((s) => s.scope);

const CODE_TTL_MS = 10 * 60_000;
export const oauthLimiter = new IpRateLimiter(20, 60_000);

/** The connector's public origin: CONNECTOR_PUBLIC_URL, else APP_BASE_URL. */
export function connectorOrigin(): string {
  const env = getEnv();
  return (env.CONNECTOR_PUBLIC_URL || env.APP_BASE_URL).replace(/\/+$/, '');
}

export function protectedResourceMetadataUrl(): string {
  return `${connectorOrigin()}/.well-known/oauth-protected-resource`;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const b64url = (buf: Buffer) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** A redirect address a client may register: https anywhere, http only to
 *  this machine (desktop apps and Claude Code). */
export function acceptableRedirect(uri: string): boolean {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash) return false;
  if (u.protocol === 'https:') return true;
  return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
}

function oauthError(reply: FastifyReply, status: number, error: string, description: string) {
  return reply.status(status).header('cache-control', 'no-store').send({ error, error_description: description });
}

/** The signed state of one sign-in: what the client asked for, so the
 *  form's POST can't change it. */
interface PendingRequest {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scopes: string[];
}

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)} · CleverDeals</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;background:#ECECE8;color:#15161A;line-height:1.5}
  header{background:#15161A;color:#fff;padding:14px 16px;font-weight:700;font-size:18px}
  main{max-width:480px;margin:0 auto;padding:24px 16px}
  .card{background:#F5F4F0;border:1px solid #C7CCD1;padding:20px}
  h1{font-size:21px;margin:0 0 10px}
  p{margin:0 0 12px}
  .muted{color:#6B6E76;font-size:14px}
  label.field{display:block;margin:0 0 12px;font-weight:600;font-size:15px}
  input[type=email],input[type=password]{display:block;width:100%;margin-top:4px;padding:10px;font-size:16px;border:1px solid #C7CCD1;background:#fff}
  fieldset{border:1px solid #C7CCD1;margin:0 0 16px;padding:10px 12px}
  legend{font-weight:600;padding:0 4px}
  .scope{display:flex;gap:10px;align-items:flex-start;padding:6px 0;font-size:15px}
  .scope input{width:20px;height:20px;margin:2px 0 0;flex:none}
  .scope small{display:block;color:#6B6E76;font-size:13px}
  button{display:block;width:100%;padding:13px 16px;font-size:16px;font-weight:600;border:0;background:#3B5266;color:#fff;cursor:pointer}
  .error{border-left:4px solid #B42318;padding-left:10px;color:#B42318}
</style>
</head>
<body>
<header>CleverDeals</header>
<main><div class="card">${body}</div></main>
</body>
</html>`;
}

function consentPage(opts: { clientName: string; redirectHost: string; request: string; scopes: string[]; email?: string; error?: string }): string {
  const boxes = CONNECTOR_SCOPES.map(
    (s) => `<label class="scope"><input type="checkbox" name="scope" value="${s.scope}"${opts.scopes.includes(s.scope) ? ' checked' : ''}><span>${escapeHtml(s.label)}<small>${escapeHtml(s.hint)}</small></span></label>`,
  ).join('\n');
  return page(
    'Connect to CleverDeals',
    `<h1>Connect ${escapeHtml(opts.clientName)} to CleverDeals</h1>
<p class="muted">Sign in with your CleverDeals admin account. ${escapeHtml(opts.clientName)} will act as you, with only what you tick below. You can disconnect it at any time in Settings → Claude connector.</p>
${opts.error ? `<p class="error">${escapeHtml(opts.error)}</p>` : ''}
<form method="post" action="/oauth/authorize">
<input type="hidden" name="request" value="${escapeHtml(opts.request)}">
<label class="field">Email<input type="email" name="email" autocomplete="username" required value="${escapeHtml(opts.email ?? '')}"></label>
<label class="field">Password<input type="password" name="password" autocomplete="current-password" required></label>
<fieldset><legend>Allow it to</legend>
${boxes}
</fieldset>
<button type="submit">Sign in and connect</button>
</form>
<p class="muted" style="margin-top:14px">After connecting you'll be sent back to ${escapeHtml(opts.redirectHost)}.</p>`,
  );
}

function formOf(body: unknown): URLSearchParams {
  if (body instanceof URLSearchParams) return body;
  if (typeof body === 'string') return new URLSearchParams(body);
  if (body && typeof body === 'object') {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(body as Record<string, unknown>)) for (const one of Array.isArray(v) ? v : [v]) p.append(k, String(one));
    return p;
  }
  return new URLSearchParams();
}

export async function connectorOAuthRoutes(app: FastifyInstance) {
  const db = getDb();
  const keys = new ApiKeyService();

  // OAuth sends forms; the token endpoint and the consent page post them.
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => done(null, new URLSearchParams(body as string)));

  app.addHook('onRequest', async (request, reply) => {
    if (request.method === 'POST' && !oauthLimiter.allow(clientIp(request.headers as Record<string, unknown>, request.ip))) {
      return reply.status(429).header('retry-after', '60').send({ error: 'slow_down', error_description: 'Too many attempts; try again in a minute.' });
    }
  });

  // ---- Discovery ----
  const resourceMetadata = async () => ({
    resource: `${connectorOrigin()}/api/mcp`,
    authorization_servers: [connectorOrigin()],
    scopes_supported: SCOPE_NAMES,
    bearer_methods_supported: ['header'],
    resource_name: 'CleverDeals',
    resource_documentation: 'https://github.com/roger296/smmta-next/blob/main/docs/MCP-CONNECTOR.md',
  });
  app.get('/.well-known/oauth-protected-resource', resourceMetadata);
  app.get('/.well-known/oauth-protected-resource/*', resourceMetadata);

  const serverMetadata = async () => {
    const o = connectorOrigin();
    return {
      issuer: o,
      authorization_endpoint: `${o}/oauth/authorize`,
      token_endpoint: `${o}/oauth/token`,
      registration_endpoint: `${o}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: SCOPE_NAMES,
    };
  };
  app.get('/.well-known/oauth-authorization-server', serverMetadata);
  app.get('/.well-known/oauth-authorization-server/*', serverMetadata);
  app.get('/.well-known/openid-configuration', serverMetadata);

  // ---- Registration (RFC 7591) ----
  app.post('/oauth/register', async (request, reply) => {
    const parsed = z
      .object({
        redirect_uris: z.array(z.string().max(2000)).min(1).max(10),
        client_name: z.string().max(200).optional(),
        token_endpoint_auth_method: z.string().optional(),
        grant_types: z.array(z.string()).optional(),
        response_types: z.array(z.string()).optional(),
      })
      .passthrough()
      .safeParse(request.body);
    if (!parsed.success) return oauthError(reply, 400, 'invalid_client_metadata', 'redirect_uris is required');
    const b = parsed.data;
    const bad = b.redirect_uris.find((u) => !acceptableRedirect(u));
    if (bad) return oauthError(reply, 400, 'invalid_redirect_uri', 'redirect addresses must be https (or http on localhost)');
    if (b.token_endpoint_auth_method && b.token_endpoint_auth_method !== 'none') {
      return oauthError(reply, 400, 'invalid_client_metadata', 'only public clients (token_endpoint_auth_method "none") are supported');
    }
    const clientId = `cd_${b64url(randomBytes(18))}`;
    const clientName = (b.client_name || 'An app').trim().slice(0, 200);
    await db.insert(oauthClients).values({ clientId, clientName, redirectUris: b.redirect_uris });
    return reply.status(201).header('cache-control', 'no-store').send({
      client_id: clientId,
      client_name: clientName,
      redirect_uris: b.redirect_uris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code'],
      response_types: ['code'],
      client_id_issued_at: Math.floor(Date.now() / 1000),
    });
  });

  // ---- Sign-in and consent ----
  const html = (reply: FastifyReply, body: string, status = 200) =>
    reply
      .status(status)
      .header('content-type', 'text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .header('x-frame-options', 'DENY')
      .header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'")
      .header('referrer-policy', 'no-referrer')
      .send(body);

  const clientFor = async (clientId: string | undefined) =>
    clientId ? (await db.select().from(oauthClients).where(eq(oauthClients.clientId, clientId)))[0] : undefined;

  const signRequest = (r: PendingRequest) => app.jwt.sign({ oauth: r }, { expiresIn: '15m' });
  const readRequest = (token: string): PendingRequest | null => {
    try {
      const v = app.jwt.verify<{ oauth?: PendingRequest }>(token);
      return v.oauth ?? null;
    } catch {
      return null;
    }
  };

  app.get('/oauth/authorize', async (request, reply) => {
    const q = request.query as Record<string, string | undefined>;
    const client = await clientFor(q.client_id);
    // Without a known client and its exact redirect address there is nowhere
    // safe to send an error, so it is shown here.
    if (!client) return html(reply, page('Connection failed', '<h1>Unknown app</h1><p>This app is not registered. Start connecting again from the app.</p>'), 400);
    if (!q.redirect_uri || !client.redirectUris.includes(q.redirect_uri)) {
      return html(reply, page('Connection failed', '<h1>Wrong return address</h1><p>The app asked to return somewhere it did not register. Start connecting again from the app.</p>'), 400);
    }
    const back = (error: string, description: string) => {
      const u = new URL(q.redirect_uri!);
      u.searchParams.set('error', error);
      u.searchParams.set('error_description', description);
      if (q.state) u.searchParams.set('state', q.state);
      return reply.redirect(u.toString(), 302);
    };
    if (q.response_type !== 'code') return back('unsupported_response_type', 'response_type must be code');
    if (!q.code_challenge || q.code_challenge_method !== 'S256') return back('invalid_request', 'PKCE with S256 is required');
    const asked = (q.scope ?? '').split(/\s+/).filter((s) => SCOPE_NAMES.includes(s));
    const scopes = asked.length ? asked : CONNECTOR_SCOPES.filter((s) => s.default).map((s) => s.scope);
    const request_ = signRequest({ clientId: client.clientId, redirectUri: q.redirect_uri, state: q.state ?? '', codeChallenge: q.code_challenge, scopes });
    return html(reply, consentPage({ clientName: client.clientName, redirectHost: new URL(q.redirect_uri).host, request: request_, scopes }));
  });

  app.post('/oauth/authorize', async (request, reply) => {
    const f = formOf(request.body);
    const pending = readRequest(f.get('request') ?? '');
    if (!pending) return html(reply, page('Connection failed', '<h1>This sign-in page has expired</h1><p>Start connecting again from the app.</p>'), 400);
    const client = await clientFor(pending.clientId);
    if (!client || !client.redirectUris.includes(pending.redirectUri)) {
      return html(reply, page('Connection failed', '<h1>Unknown app</h1><p>Start connecting again from the app.</p>'), 400);
    }
    const email = (f.get('email') ?? '').trim().toLowerCase();
    const password = f.get('password') ?? '';
    const scopes = f.getAll('scope').filter((s) => SCOPE_NAMES.includes(s));
    const again = (error: string) =>
      html(reply, consentPage({ clientName: client.clientName, redirectHost: new URL(pending.redirectUri).host, request: f.get('request')!, scopes: scopes.length ? scopes : pending.scopes, email, error }), 400);

    const [user] = email ? await db.select().from(users).where(and(eq(users.email, email), isNull(users.deletedAt))) : [];
    if (!user || !(await verifyPassword(password, user.passwordHash))) return again('That email and password don’t match an admin account.');
    if (!scopes.includes('admin:mcp') && !scopes.includes('email:mcp')) return again('Tick at least one of the first two boxes.');

    const code = b64url(randomBytes(32));
    await db.insert(oauthCodes).values({
      codeHash: sha256(code),
      clientId: client.clientId,
      userId: user.id,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      scopes,
      expiresAt: new Date(Date.now() + CODE_TTL_MS),
    });
    const u = new URL(pending.redirectUri);
    u.searchParams.set('code', code);
    if (pending.state) u.searchParams.set('state', pending.state);
    return reply.redirect(u.toString(), 302);
  });

  // ---- Token ----
  app.post('/oauth/token', async (request: FastifyRequest, reply) => {
    const f = formOf(request.body);
    if (f.get('grant_type') !== 'authorization_code') return oauthError(reply, 400, 'unsupported_grant_type', 'only authorization_code is supported');
    const code = f.get('code') ?? '';
    const verifier = f.get('code_verifier') ?? '';
    const clientId = f.get('client_id') ?? '';
    const redirectUri = f.get('redirect_uri') ?? '';
    if (!code || !verifier || !clientId) return oauthError(reply, 400, 'invalid_request', 'code, code_verifier and client_id are required');

    // Claim the code once, whatever happens next.
    const [row] = await db
      .update(oauthCodes)
      .set({ usedAt: new Date() })
      .where(and(eq(oauthCodes.codeHash, sha256(code)), isNull(oauthCodes.usedAt)))
      .returning();
    if (!row || row.expiresAt < new Date()) return oauthError(reply, 400, 'invalid_grant', 'the code is unknown, used or expired');
    if (row.clientId !== clientId) return oauthError(reply, 400, 'invalid_grant', 'the code was issued to another app');
    if (redirectUri && redirectUri !== row.redirectUri) return oauthError(reply, 400, 'invalid_grant', 'redirect_uri does not match');
    const challenge = Buffer.from(b64url(createHash('sha256').update(verifier).digest()));
    const expected = Buffer.from(row.codeChallenge);
    if (challenge.length !== expected.length || !timingSafeEqual(challenge, expected)) {
      return oauthError(reply, 400, 'invalid_grant', 'the code verifier does not match');
    }

    const [client] = await db.select().from(oauthClients).where(eq(oauthClients.clientId, clientId));
    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
    const { rawKey } = await keys.issue(
      getSingletonCompanyId(),
      { name: `${(client?.clientName ?? 'App').slice(0, 60)} (signed in ${stamp}, ${b64url(randomBytes(3))})`, scopes: row.scopes as never },
      row.userId,
    );
    return reply
      .header('cache-control', 'no-store')
      .header('pragma', 'no-cache')
      .send({ access_token: rawKey, token_type: 'Bearer', scope: row.scopes.join(' ') });
  });
}
