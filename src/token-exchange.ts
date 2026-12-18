// MCP OAuth: trades an app's MCP token for a short API token for the same user at the
// gateway (RFC 8693 token exchange), and keeps the result in memory until shortly
// before it expires, so most requests make no extra call. HTTP transport only.
import { createHash } from 'node:crypto';
import {
  REQUEST_TIMEOUT,
  SCIX_API_BASE,
  SCIX_OAUTH_CLIENT_ID,
  SCIX_OAUTH_CLIENT_SECRET
} from './config.js';

const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';
const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';

// Stop using a cached API token this long before it expires, so a call that starts
// just before the end does not reach the API with a dead token.
const EXPIRY_MARGIN_MS = 30_000;

export interface ExchangedToken {
  apiToken: string;
  // The MCP token's scope, space-separated (e.g. "mcp:read mcp:write").
  scope: string;
  // Milliseconds since the epoch.
  expiresAt: number;
}

// The gateway refused the MCP token (invalid_grant): expired, revoked or unknown.
// The app must sign in again.
export class ExchangeRefusedError extends Error {}

// Any other failure (network, timeout, 5xx, invalid_client, bad reply). Not the
// user's fault, so the app must not be sent through sign-in.
export class ExchangeUnavailableError extends Error {}

// Keyed by the SHA-256 of the MCP token, so a heap dump holds no raw MCP tokens.
const cache = new Map<string, ExchangedToken>();

// Exchanges still waiting for the gateway, by the same key. Parallel first calls with one
// MCP token share one exchange, so they make one API token, not one each (dev stress test,
// 18 Dec 2026: 20 parallel first calls made 20 API tokens). Removed when it settles.
const inFlight = new Map<string, Promise<ExchangedToken>>();

function cacheKey(mcpToken: string): string {
  return createHash('sha256').update(mcpToken).digest('hex');
}

function usable(entry: ExchangedToken, now: number): boolean {
  return entry.expiresAt - EXPIRY_MARGIN_MS > now;
}

export async function exchangeToken(mcpToken: string): Promise<ExchangedToken> {
  const key = cacheKey(mcpToken);
  const hit = cache.get(key);
  if (hit && usable(hit, Date.now())) {
    return hit;
  }

  // Another request with this MCP token is already at the gateway: wait for its result
  // (or its error) instead of making a second API token.
  const running = inFlight.get(key);
  if (running) {
    return running;
  }
  const pending = exchangeAndStore(key, mcpToken);
  inFlight.set(key, pending);
  try {
    return await pending;
  } finally {
    inFlight.delete(key);
  }
}

// One exchange at the gateway; a success goes into the cache.
async function exchangeAndStore(key: string, mcpToken: string): Promise<ExchangedToken> {
  const fresh = await requestExchange(mcpToken);
  const now = Date.now();
  // Remove dead entries here, so the map holds no old tokens without a timer.
  for (const [otherKey, entry] of cache) {
    if (!usable(entry, now)) {
      cache.delete(otherKey);
    }
  }
  // A reply with 30 s or less left is stored too, but the check above never serves it:
  // it is used for this request only.
  cache.set(key, fresh);
  return fresh;
}

// After the API refused the cached token (401), the next request exchanges again.
export function dropCachedToken(mcpToken: string): void {
  cache.delete(cacheKey(mcpToken));
}

// RFC 6749 §2.3.1: each part is form-encoded before Base64. authlib decodes it with unquote.
function basicAuth(clientId: string, secret: string): string {
  const pair = `${encodeURIComponent(clientId)}:${encodeURIComponent(secret)}`;
  return `Basic ${Buffer.from(pair).toString('base64')}`;
}

async function requestExchange(mcpToken: string): Promise<ExchangedToken> {
  // Error texts name the status or the failure kind only: never a token or the secret.
  let response: Response;
  let text: string;
  try {
    response = await fetch(`${SCIX_API_BASE}/oauth/token`, {
      method: 'POST',
      headers: {
        'Authorization': basicAuth(SCIX_OAUTH_CLIENT_ID, SCIX_OAUTH_CLIENT_SECRET ?? ''),
        'Content-Type': 'application/x-www-form-urlencoded',
        // In the cluster SCIX_API_BASE is plain http (http://api-gateway/v1), with no ingress
        // to set this. The gateway's OAuth code refuses http (a 500 at /oauth/token) unless
        // this says the request came in on https, as the ingress says for app traffic.
        'X-Forwarded-Proto': 'https'
      },
      body: new URLSearchParams({
        grant_type: TOKEN_EXCHANGE_GRANT,
        subject_token: mcpToken,
        subject_token_type: ACCESS_TOKEN_TYPE
      }).toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT)
    });
    text = await response.text();
  } catch (error) {
    const kind = error instanceof Error ? error.name : 'Error';
    throw new ExchangeUnavailableError(`Token exchange request failed (${kind})`);
  }

  const reply = parseJson(text);
  if (!response.ok) {
    if (reply?.error === 'invalid_grant') {
      throw new ExchangeRefusedError('Token exchange refused: invalid_grant');
    }
    const error = typeof reply?.error === 'string' ? reply.error : 'no error code';
    throw new ExchangeUnavailableError(`Token exchange failed: HTTP ${response.status} (${error})`);
  }

  const { access_token: apiToken, expires_in: expiresIn, scope } = reply ?? {};
  if (
    typeof apiToken !== 'string' ||
    typeof scope !== 'string' ||
    typeof expiresIn !== 'number'
  ) {
    throw new ExchangeUnavailableError('Token exchange reply is missing a field');
  }
  return { apiToken, scope, expiresAt: Date.now() + expiresIn * 1000 };
}

function parseJson(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
