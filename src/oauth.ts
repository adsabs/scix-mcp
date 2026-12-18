// MCP OAuth for the HTTP transport: the scopes, the metadata document and its URL
// (RFC 9728), and the start-up check on the OAuth settings. The settings themselves
// are read from env vars in config.ts.
import { MCP_PATH, SCIX_MCP_RESOURCE, SCIX_OAUTH_ISSUER } from './config.js';

// The scope our 401 asks apps to request first: read only. Write tools ask for more later.
export const OAUTH_DEFAULT_SCOPE = 'mcp:read';

// The scope write tools need. It includes mcp:read.
export const WRITE_SCOPE = 'mcp:write';

// Scopes apps can ask for. Must equal the gateway's MCP_OAUTH_SCOPES_SUPPORTED
// (apigateway/config.py), the list it publishes.
export const OAUTH_SCOPES_SUPPORTED = [OAUTH_DEFAULT_SCOPE, WRITE_SCOPE];

// Tokens the gateway issues to apps for this server start with this prefix.
// Any other bearer token is a pasted personal SciX API token.
export const MCP_TOKEN_PREFIX = 'scixmcp_';

// The scope each tool needs; must name every tool in index.ts (a test checks it).
// The gateway applies the same read/write split to the API calls; this copy lets us
// ask the app for write access before the call runs.
export const TOOL_SCOPES: Readonly<Record<string, string>> = {
  search: OAUTH_DEFAULT_SCOPE,
  get_facets: OAUTH_DEFAULT_SCOPE,
  get_paper: OAUTH_DEFAULT_SCOPE,
  get_metrics: OAUTH_DEFAULT_SCOPE,
  get_citations: OAUTH_DEFAULT_SCOPE,
  get_references: OAUTH_DEFAULT_SCOPE,
  export: OAUTH_DEFAULT_SCOPE,
  get_libraries: OAUTH_DEFAULT_SCOPE,
  get_library: OAUTH_DEFAULT_SCOPE,
  get_permissions: OAUTH_DEFAULT_SCOPE,
  get_annotation: OAUTH_DEFAULT_SCOPE,
  search_docs: OAUTH_DEFAULT_SCOPE,
  health_check: OAUTH_DEFAULT_SCOPE,
  create_library: WRITE_SCOPE,
  delete_library: WRITE_SCOPE,
  edit_library: WRITE_SCOPE,
  manage_documents: WRITE_SCOPE,
  add_documents_by_query: WRITE_SCOPE,
  library_operation: WRITE_SCOPE,
  update_permissions: WRITE_SCOPE,
  transfer_library: WRITE_SCOPE,
  manage_annotation: WRITE_SCOPE,
  delete_annotation: WRITE_SCOPE
};

// A tool's _meta in tools/list: tells apps which scope the tool needs before they call it.
export function toolSecurityMeta(name: string) {
  return { securitySchemes: [{ type: 'oauth2', scopes: [TOOL_SCOPES[name]] }] };
}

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

// A date, or a date and time with Z or an offset (no local time: the pod's time zone
// must not move the end).
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/;

// Start-up check for the token exchange settings, called only with the switch on.
// Returns the pasted-token end time in ms since the epoch, or undefined for no end.
// Takes the values as arguments (no env defaults), so tests do not depend on the shell.
export function readExchangeConfig(
  secret: string | undefined,
  endDate: string | undefined
): number | undefined {
  // Without the secret every exchange fails, so every signed-in app would get 503.
  if (!secret) {
    throw new Error('SCIX_OAUTH_CLIENT_SECRET must be set when SCIX_OAUTH_ENABLED=true');
  }
  if (endDate === undefined) {
    return undefined;
  }
  const time = ISO_DATE.test(endDate) ? Date.parse(endDate) : NaN;
  if (Number.isNaN(time)) {
    throw new Error(
      `SCIX_PASTED_TOKEN_END_DATE must be an ISO 8601 date like 2027-03-01 or 2027-03-01T00:00:00Z, got "${endDate}"`
    );
  }
  return time;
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
    scopes_supported: [...OAUTH_SCOPES_SUPPORTED],
    bearer_methods_supported: ['header']
  };
}
