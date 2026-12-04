// MCP OAuth for the HTTP transport: the scopes, the metadata document and its URL
// (RFC 9728), and the start-up check on the OAuth settings. The settings themselves
// are read from env vars in config.ts.
import { MCP_PATH, SCIX_MCP_RESOURCE, SCIX_OAUTH_ISSUER } from './config.js';

// The scope our 401 asks apps to request first: read only. Write tools ask for more later.
export const SCIX_OAUTH_DEFAULT_SCOPE = 'mcp:read';

// Scopes apps can ask for. Must equal the gateway's MCP_OAUTH_SCOPES_SUPPORTED
// (apigateway/config.py), the list it publishes.
export const SCIX_OAUTH_SCOPES_SUPPORTED = [SCIX_OAUTH_DEFAULT_SCOPE, 'mcp:write'];

// The well-known path for our metadata (RFC 9728 §3). The resource path goes after it.
export const OAUTH_METADATA_ROOT_PATH = '/.well-known/oauth-protected-resource';

// Where apps find our metadata: RFC 9728 puts the well-known part between the
// host and the path, so https://mcp.scixplorer.org/mcp becomes
// https://mcp.scixplorer.org/.well-known/oauth-protected-resource/mcp
export function resourceMetadataUrl(resource: string = SCIX_MCP_RESOURCE): string {
  const url = parseResourceUrl(resource);
  // RFC 9728 §3.1: drop a lone "/" after the host, and keep any ?query.
  const path = url.pathname === '/' ? '' : url.pathname;
  return `${url.origin}${OAUTH_METADATA_ROOT_PATH}${path}${url.search}`;
}

// Apps call the resource over the web, so it must be an http(s) URL. A clear error
// that names the env var, not a bare ERR_INVALID_URL or a "null" origin.
function parseResourceUrl(resource: string): URL {
  let url: URL | undefined;
  try {
    url = new URL(resource);
  } catch {
    url = undefined;
  }
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
    throw new Error(`SCIX_MCP_RESOURCE must be an http(s) URL, got "${resource}"`);
  }
  return url;
}

// The gateway's issuer path: it is mounted at /v1, so every issuer ends in /v1.
const GATEWAY_ISSUER_PATH = '/v1';

// Hosts where plain http is fine: a server on the developer's own machine.
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

// Stops start-up with a clear error if the OAuth settings would publish a broken
// document. Without it, a bad env value starts fine and every app fails sign-in
// later, with no error in our logs. Called only with the switch on.
export function checkOAuthConfig(
  resource: string = SCIX_MCP_RESOURCE,
  issuer: string = SCIX_OAUTH_ISSUER
): void {
  // Resource: the URL apps really call, so its path must be the one we serve.
  // ".../mcp/" or "/foo" would publish a resource no app's URL matches (RFC 9728 §3.3).
  // It must also equal its own rebuilt form: URL() drops spaces, newlines and an empty
  // "?" or "#", which apps would still see in the published string. URL.host has no
  // user:pass, a lowercase host and no default port, so those are refused too.
  const resourceUrl = parseResourceUrl(resource);
  if (
    !isAllowedScheme(resourceUrl) ||
    resource !== `${resourceUrl.protocol}//${resourceUrl.host}${MCP_PATH}`
  ) {
    throw new Error(
      `SCIX_MCP_RESOURCE must look like https://<host>${MCP_PATH} (http only for localhost), got "${resource}"`
    );
  }

  // Issuer: apps compare it with the gateway's issuer character by character
  // (RFC 8414 §3.3), so a missing scheme or a trailing slash breaks every sign-in.
  // The path is /v1 because the gateway is mounted there (ISSUER_PATH in apigateway/mcp_oauth.py).
  let issuerUrl: URL | undefined;
  try {
    issuerUrl = new URL(issuer);
  } catch {
    issuerUrl = undefined;
  }
  if (
    !issuerUrl ||
    !isAllowedScheme(issuerUrl) ||
    issuer !== `${issuerUrl.protocol}//${issuerUrl.host}${GATEWAY_ISSUER_PATH}`
  ) {
    throw new Error(
      `SCIX_OAUTH_ISSUER must look like https://<host>/v1 exactly, no trailing slash (http only for localhost), got "${issuer}"`
    );
  }
}

// https anywhere; plain http only on the developer's own machine.
function isAllowedScheme(url: URL): boolean {
  return url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname));
}

// The JSON document at resourceMetadataUrl() (RFC 9728 §2).
export function protectedResourceMetadata() {
  return {
    resource: SCIX_MCP_RESOURCE,
    authorization_servers: [SCIX_OAUTH_ISSUER],
    // A copy, so a caller cannot change the shared list.
    scopes_supported: [...SCIX_OAUTH_SCOPES_SUPPORTED],
    bearer_methods_supported: ['header']
  };
}
