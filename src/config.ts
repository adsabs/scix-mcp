import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SERVER_NAME = 'scix-mcp';

// Carried into the outbound User-Agent so ADS access logs can separate the
// hosted deployment from individual stdio users.
export type TransportKind = 'stdio' | 'http';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// build/config.js sits inside build/, so ../package.json resolves to the
// package root both in the built tree and after npm install.
export function readServerVersion(): string {
  const pkgPath = path.join(__dirname, '..', 'package.json');
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(pkgPath, 'utf-8'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not read version from ${pkgPath}: ${message}`);
  }
  if (
    typeof parsed === 'object' &&
    parsed !== null &&
    'version' in parsed &&
    typeof parsed.version === 'string'
  ) {
    return parsed.version;
  }
  throw new Error(`Could not read version from ${pkgPath}`);
}

export const CLIENT_SOURCE_HEADER = 'X-Client-Source';

export const CLIENT_SOURCE = SERVER_NAME;

export function buildUserAgent(transport: TransportKind): string {
  if (!cachedVersion) {
    cachedVersion = readServerVersion();
  }
  return `${SERVER_NAME}/${cachedVersion} (transport=${transport})`;
}

// Memoized so the HTTP transport, which builds a client per request, does not
// re-read package.json on every call.
let cachedVersion: string | undefined;

// Blank/unset SCIX_API_BASE falls back to the production API rather than
// throwing from `new URL(...)` on an empty string.
const configuredBase = process.env.SCIX_API_BASE?.trim();
export const SCIX_API_BASE =
  configuredBase && configuredBase.length > 0
    ? configuredBase
    : 'https://api.scixplorer.org/v1';

const configuredWebBase = process.env.SCIX_WEB_BASE?.trim();
export const SCIX_WEB_BASE =
  configuredWebBase && configuredWebBase.length > 0
    ? configuredWebBase.replace(/\/+$/, '')
    : 'https://scixplorer.org';

// MCP OAuth switch. Off by default: the 401 stays as today (pasted token) until
// release stage 5, when the hosted deployment sets SCIX_OAUTH_ENABLED=true.
export const SCIX_OAUTH_ENABLED = process.env.SCIX_OAUTH_ENABLED?.trim().toLowerCase() === 'true';

// The public URL apps call. Tokens are issued for exactly this string, so it
// must match what apps use, character for character (RFC 9728 §3.3).
// Must equal the gateway's MCP_OAUTH_RESOURCE (apigateway/config.py).
const configuredResource = process.env.SCIX_MCP_RESOURCE?.trim();
export const SCIX_MCP_RESOURCE =
  configuredResource && configuredResource.length > 0
    ? configuredResource
    : 'https://mcp.scixplorer.org/mcp';

// The server that signs users in and issues our tokens (the api-gateway).
// Must equal the gateway's MCP_OAUTH_ISSUER (apigateway/config.py) exactly: apps compare them.
const configuredIssuer = process.env.SCIX_OAUTH_ISSUER?.trim();
export const SCIX_OAUTH_ISSUER =
  configuredIssuer && configuredIssuer.length > 0
    ? configuredIssuer
    : 'https://scixplorer.org/v1';
// The OAuth logic built on these three values (metadata, URLs, start-up check) is in oauth.ts.

// Our own client at the gateway, used to trade an app's MCP token for an API token
// (RFC 8693, src/token-exchange.ts). Must equal the gateway's MCP_OAUTH_EXCHANGE_CLIENT_ID
// and its env MCP_OAUTH_EXCHANGE_SECRET. The secret has no default: with the switch on,
// start-up stops without it (readExchangeConfig in oauth.ts).
const configuredClientId = process.env.SCIX_OAUTH_CLIENT_ID?.trim();
export const SCIX_OAUTH_CLIENT_ID =
  configuredClientId && configuredClientId.length > 0
    ? configuredClientId
    : 'scix-mcp';
export const SCIX_OAUTH_CLIENT_SECRET = process.env.SCIX_OAUTH_CLIENT_SECRET?.trim() || undefined;

// SCIX_PASTED_TOKEN_END_DATE: the day pasted personal API tokens stop working over HTTP.
// - What: before this date, an app that sends a personal token (one without the scixmcp_
//   prefix) is still served with it, as today. From this date on, it gets a 401 that asks
//   the user to sign in with OAuth instead.
// - Format: ISO 8601, a date (2027-03-01, read as 00:00 UTC) or a date and time with Z or
//   an offset (2027-03-01T15:00:00Z). A value in another form stops start-up with an
//   error. A day the month does not have is not refused: 2027-02-30 becomes 2 March.
// - Unset or empty: no end; personal tokens keep working.
// - Applies only with SCIX_OAUTH_ENABLED=true, and only to the HTTP server. Local stdio use
//   with SCIX_API_TOKEN never ends.
// - Which date (plan, step 4): the stage 5 deploy date, or 14 days after it if any app fails
//   the T.1-T.8 tests, and never earlier than 14 days after the change is announced.
// - Where: the scix-mcp Deployment env in BeeHive. Parsed by readExchangeConfig in oauth.ts.
export const SCIX_PASTED_TOKEN_END_DATE =
  process.env.SCIX_PASTED_TOKEN_END_DATE?.trim() || undefined;

// The path this server answers MCP requests on (src/http.ts).
export const MCP_PATH = '/mcp';

export const DEFAULT_FIELDS = [
  'bibcode',
  'title',
  'author',
  'year',
  'pubdate',
  'abstract',
  'citation_count',
  'read_count',
  'doi',
  'pub',
  'volume',
  'page',
  'keyword',
  'aff',
  'identifier'
];

export const RATE_LIMIT = {
  HEADERS: {
    LIMIT: 'X-RateLimit-Limit',
    REMAINING: 'X-RateLimit-Remaining',
    RESET: 'X-RateLimit-Reset'
  }
};

export const REQUEST_TIMEOUT = 30000;

// Mirrors getAPIKey's non-empty/trim check without throwing, so callers (e.g.
// health_check) can gate on presence instead of catching.
export function isAPIKeyConfigured(): boolean {
  const key = process.env.SCIX_API_TOKEN;
  return typeof key === 'string' && key.trim() !== '';
}

export function getAPIKey(): string {
  const key = process.env.SCIX_API_TOKEN;

  if (!key || key.trim() === '') {
    throw new Error(
      'SCIX_API_TOKEN environment variable is not set. ' +
      'Get your API key from https://scixplorer.org/user/settings/token'
    );
  }

  return key.trim();
}

export const MAX_BIBCODES = 2000;

export const MAX_ROWS = 100;
