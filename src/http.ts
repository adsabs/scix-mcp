#!/usr/bin/env node

import {
  createServer as createNodeServer,
  IncomingMessage,
  Server,
  ServerResponse
} from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createServer } from './index.js';
import { isDirectRun } from './is-direct-run.js';
import {
  MCP_PATH,
  SCIX_OAUTH_CLIENT_SECRET,
  SCIX_OAUTH_ENABLED,
  SCIX_PASTED_TOKEN_END_DATE,
  SERVER_NAME,
  readServerVersion
} from './config.js';
import {
  MCP_TOKEN_PREFIX,
  OAUTH_METADATA_ROOT_PATH,
  OAUTH_DEFAULT_SCOPE,
  OAUTH_SCOPES_SUPPORTED,
  TOOL_SCOPES,
  WRITE_SCOPE,
  checkOAuthConfig,
  protectedResourceMetadata,
  readExchangeConfig,
  resourceMetadataUrl
} from './oauth.js';
import {
  ExchangeRefusedError,
  ExchangedToken,
  dropCachedToken,
  exchangeToken
} from './token-exchange.js';

const HEALTH_PATH = '/healthz';
const DEFAULT_PORT = 8000;
const DEFAULT_HOST = '0.0.0.0';

const CLIENT_CLOSED_REQUEST = 499;

// Must exceed the ads-demo ingress-nginx upstream idle timeout (60s), or Node
// can close a socket nginx still considers reusable, surfacing as a 502
// (nginx won't retry the non-idempotent POST).
const KEEP_ALIVE_TIMEOUT_MS = 65_000;
const HEADERS_TIMEOUT_MS = 66_000;

// Generous for the largest tool input (2000 bibcodes); these are JSON-RPC
// envelopes, not uploads.
const MAX_BODY_BYTES = 4 * 1024 * 1024;

// Any origin is safe here: auth is a bearer header, never a cookie, so there
// is no ambient credential for a hostile page to ride on.
const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type, authorization, mcp-protocol-version',
  'Access-Control-Max-Age': '86400'
};

// The metadata is public and read with GET, so any origin may read it.
const METADATA_CORS_HEADERS: Record<string, string> = {
  ...CORS_HEADERS,
  'Access-Control-Allow-Methods': 'GET, OPTIONS'
};

class BodyTooLargeError extends Error {}

// Shown at and after SCIX_PASTED_TOKEN_END_DATE to a caller that sends a pasted token.
const PASTED_TOKEN_ENDED =
  'Personal SciX API tokens no longer work here. Remove the token from your app\'s settings ' +
  'and click Connect to sign in, or run scix-mcp locally with SCIX_API_TOKEN.';

interface RequestLog {
  method: string;
  path: string;
  status: number;
  duration_ms: number;
  rpc_method?: string;
  request_id?: string;
}

function logRequest(entry: RequestLog): void {
  process.stdout.write(`${JSON.stringify({ ...entry, server: SERVER_NAME })}\n`);
}

function extractBearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (!header) {
    return undefined;
  }
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const token = match?.[1]?.trim();
  return token ? token : undefined;
}

// Node accepts request targets the WHATWG parser rejects ("GET //[/"), and this
// runs before any auth or routing, so an unguarded parse is an unauthenticated
// kill switch for the process.
function parsePath(rawUrl: string | undefined): string | undefined {
  try {
    return new URL(rawUrl ?? '/', 'http://localhost').pathname;
  } catch {
    return undefined;
  }
}

function rpcMethodOf(body: unknown): string | undefined {
  if (body && typeof body === 'object' && 'method' in body) {
    const method = (body as { method: unknown }).method;
    return typeof method === 'string' ? method : undefined;
  }
  return undefined;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      throw new BodyTooLargeError(`Request body exceeds ${MAX_BODY_BYTES} bytes`);
    }
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf-8').trim();
  return raw ? JSON.parse(raw) : undefined;
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {}
): void {
  res.writeHead(status, { 'Content-Type': 'application/json', ...CORS_HEADERS, ...extraHeaders });
  res.end(JSON.stringify(payload));
}

function sendRpcError(res: ServerResponse, status: number, code: number, message: string): void {
  sendJson(res, status, { jsonrpc: '2.0', error: { code, message }, id: null });
}

// Rejecting a request without reading its body leaves Node draining whatever the
// client keeps sending, which bypasses MAX_BODY_BYTES entirely — an unauthorized
// caller can make us ingest and discard gigabytes. Answer, then hang up.
function rejectAndClose(
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
  extraHeaders: Record<string, string> = {}
): void {
  res.setHeader('Connection', 'close');
  res.writeHead(status, { 'Content-Type': 'application/json', ...CORS_HEADERS, ...extraHeaders });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }), () => {
    res.socket?.destroy();
  });
}

// RFC 6750 §3 error_description per error code. OpenAI's Apps SDK auth docs ask for both
// error and error_description in the _meta challenge, so ChatGPT shows its sign-in window.
const CHALLENGE_DESCRIPTIONS = {
  invalid_token: 'Sign in to SciX again',
  insufficient_scope: 'This tool needs write access'
};

// MCP OAuth: the WWW-Authenticate header that sends the app to sign in (RFC 9728 §5.1,
// RFC 6750 §3), with an error code and its description when a token was sent.
// Expose-Headers lets browser apps read the header across origins.
function signInChallenge(
  error?: 'invalid_token' | 'insufficient_scope',
  scope: string = OAUTH_DEFAULT_SCOPE
): Record<string, string> {
  const errorPart = error
    ? `error="${error}", error_description="${CHALLENGE_DESCRIPTIONS[error]}", `
    : '';
  return {
    'WWW-Authenticate': `Bearer ${errorPart}resource_metadata="${resourceMetadataUrl()}", scope="${scope}"`,
    'Access-Control-Expose-Headers': 'WWW-Authenticate'
  };
}

// The first tools/call in the body (one message or a batch) that needs mcp:write.
function findWriteToolCall(body: unknown): { id?: unknown } | undefined {
  const messages: unknown[] = Array.isArray(body) ? body : [body];
  return messages.find((message): message is { id?: unknown } => {
    if (!message || typeof message !== 'object') {
      return false;
    }
    const { method, params } = message as { method?: unknown; params?: { name?: unknown } };
    const name = params && typeof params === 'object' ? params.name : undefined;
    return method === 'tools/call' && typeof name === 'string' && TOOL_SCOPES[name] === WRITE_SCOPE;
  });
}

// A write tool called with a read-only sign-in: ask the app to sign in again with
// mcp:write (step-up). The header is for apps that read HTTP; the same value in
// _meta is for apps that only show the JSON-RPC reply.
function sendWriteScopeNeeded(res: ServerResponse, id: unknown): void {
  const headers = signInChallenge('insufficient_scope', OAUTH_SCOPES_SUPPORTED.join(' '));
  sendJson(
    res,
    403,
    {
      jsonrpc: '2.0',
      id: id ?? null,
      result: {
        content: [
          {
            type: 'text',
            text: 'This tool needs write access. Approve it in the sign-in window to continue.'
          }
        ],
        isError: true,
        _meta: { 'mcp/www_authenticate': [headers['WWW-Authenticate']] }
      }
    },
    headers
  );
}

// Stateless: a fresh server and transport per POST, so any replica can answer
// any request without shared or ingress-pinned session state.
// mcpToken is set when apiToken came from the exchange: if the API then answers 401,
// the cached API token is dropped and the reply goes out as HTTP 401, so the app
// signs in again (the tool error alone would not tell it to).
async function dispatchRpc(
  req: IncomingMessage,
  res: ServerResponse,
  apiToken: string,
  body: unknown,
  mcpToken?: string
): Promise<void> {
  const cancelUpstream = new AbortController();

  let apiRefused = false;
  const onUnauthorized =
    mcpToken === undefined
      ? undefined
      : () => {
          apiRefused = true;
          dropCachedToken(mcpToken);
        };
  if (onUnauthorized) {
    // The SDK transport writes the status itself; change it on its way out.
    const writeHead = res.writeHead.bind(res) as (...args: unknown[]) => ServerResponse;
    res.writeHead = ((statusCode: number, ...rest: unknown[]) => {
      if (!apiRefused) {
        return writeHead(statusCode, ...rest);
      }
      for (const [name, value] of Object.entries(signInChallenge('invalid_token'))) {
        res.setHeader(name, value);
      }
      return writeHead(401, ...rest);
    }) as typeof res.writeHead;
  }

  const server = createServer({
    apiToken,
    transport: 'http',
    signal: cancelUpstream.signal,
    onUnauthorized
  });
  const transport = new StreamableHTTPServerTransport({
    // Plain JSON, not SSE: every tool call here is single-shot, and JSON
    // survives proxy buffering.
    sessionIdGenerator: undefined,
    enableJsonResponse: true
  });

  res.on('close', () => {
    if (!res.writableEnded) {
      cancelUpstream.abort();
    }
    void transport.close();
    void server.close();
  });

  for (const [name, value] of Object.entries(CORS_HEADERS)) {
    res.setHeader(name, value);
  }

  await server.connect(transport);

  // transport.handleRequest() never settles once the socket is gone; race it
  // against close so this handler doesn't hang forever and lose the log line.
  const clientGone = new Promise<void>((resolve) => res.once('close', () => resolve()));
  const handled = transport.handleRequest(req, res, body).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${JSON.stringify({ level: 'error', path: MCP_PATH, message })}\n`);
  });

  await Promise.race([handled, clientGone]);
}

// pastedTokenEndTime: ms since the epoch from SCIX_PASTED_TOKEN_END_DATE; undefined = no end.
async function handleMcpPost(
  req: IncomingMessage,
  res: ServerResponse,
  pastedTokenEndTime: number | undefined
): Promise<string | undefined> {
  const token = extractBearerToken(req);
  if (!token && SCIX_OAUTH_ENABLED) {
    // MCP OAuth: tell the app where to sign in and which scope to ask for.
    rejectAndClose(res, 401, -32001, 'Sign in to SciX to use this server.', signInChallenge());
    return undefined;
  }
  if (!token) {
    // Switch off (today's behaviour): ask for a pasted personal token.
    rejectAndClose(
      res,
      401,
      -32001,
      'Missing or malformed Authorization header. Send "Authorization: Bearer <SciX API token>". ' +
        'Get a token from https://scixplorer.org/user/settings/token'
    );
    return undefined;
  }

  // MCP OAuth: an MCP token is traded for an API token; any other token is a pasted
  // personal token, refused from its end date. Both before the body is read, as above.
  let exchanged: ExchangedToken | undefined;
  if (SCIX_OAUTH_ENABLED && token.startsWith(MCP_TOKEN_PREFIX)) {
    try {
      exchanged = await exchangeToken(token);
    } catch (error) {
      if (error instanceof ExchangeRefusedError) {
        rejectAndClose(
          res,
          401,
          -32001,
          'Your SciX sign-in has ended. Sign in to SciX again.',
          signInChallenge('invalid_token')
        );
        return undefined;
      }
      // Not 401: the fault is ours or the gateway's, and a 401 would loop the app through sign-in.
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`${JSON.stringify({ level: 'error', path: MCP_PATH, message })}\n`);
      rejectAndClose(res, 503, -32603, 'SciX sign-in service unavailable');
      return undefined;
    }
  } else if (pastedTokenEndTime !== undefined && Date.now() >= pastedTokenEndTime) {
    // pastedTokenEndTime is set only with the switch on (createRequestListener).
    rejectAndClose(res, 401, -32001, PASTED_TOKEN_ENDED, signInChallenge());
    return undefined;
  }

  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    const tooLarge = error instanceof BodyTooLargeError;
    rejectAndClose(
      res,
      tooLarge ? 413 : 400,
      tooLarge ? -32600 : -32700,
      tooLarge ? 'Request body too large' : 'Request body is not valid JSON'
    );
    return undefined;
  }

  // Step-up: a read-only sign-in calling a write tool. Pasted tokens: no scope check.
  const writeCall =
    exchanged && !exchanged.scope.split(' ').includes(WRITE_SCOPE)
      ? findWriteToolCall(body)
      : undefined;
  if (writeCall) {
    sendWriteScopeNeeded(res, writeCall.id);
    return rpcMethodOf(body);
  }

  if (exchanged) {
    await dispatchRpc(req, res, exchanged.apiToken, body, token);
  } else {
    await dispatchRpc(req, res, token, body);
  }
  return rpcMethodOf(body);
}

// MCP OAuth metadata paths: the one our 401 points to (…/oauth-protected-resource/mcp),
// and the root form, which some apps try first.
// Built only with the switch on: with it off, SCIX_MCP_RESOURCE is never parsed,
// so a bad value cannot stop today's server from starting.
// Checked here, when the server is built, like readPort() in main(): with the switch on,
// a bad resource or issuer stops the server at start-up, not later in every app's sign-in.
function oauthMetadataPaths(): ReadonlySet<string> {
  if (!SCIX_OAUTH_ENABLED) {
    return new Set();
  }
  checkOAuthConfig();
  return new Set([OAUTH_METADATA_ROOT_PATH, new URL(resourceMetadataUrl()).pathname]);
}

export function createRequestListener() {
  const metadataPaths = oauthMetadataPaths();
  // With the switch on, a missing exchange secret or a bad end date stops start-up.
  const pastedTokenEndTime = SCIX_OAUTH_ENABLED
    ? readExchangeConfig(SCIX_OAUTH_CLIENT_SECRET, SCIX_PASTED_TOKEN_END_DATE)
    : undefined;
  const version = readServerVersion();

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const startedAt = Date.now();
    const requestId = req.headers['x-request-id'];
    const path = parsePath(req.url);
    let rpcMethod: string | undefined;

    if (path === undefined) {
      sendJson(res, 400, { error: 'Malformed request target' });
      logRequest({
        method: req.method ?? 'UNKNOWN',
        path: 'malformed',
        status: res.statusCode,
        duration_ms: Date.now() - startedAt,
        request_id: typeof requestId === 'string' ? requestId : undefined
      });
      return;
    }

    try {
      if (req.method === 'OPTIONS' && path === MCP_PATH) {
        res.writeHead(204, CORS_HEADERS);
        res.end();
      } else if (SCIX_OAUTH_ENABLED && metadataPaths.has(path)) {
        // Only with the switch on. While off, these paths reach the 404 below,
        // so no app tries to sign in before the gateway is ready.
        if (req.method === 'OPTIONS') {
          res.writeHead(204, METADATA_CORS_HEADERS);
          res.end();
        } else if (req.method === 'GET') {
          sendJson(res, 200, protectedResourceMetadata(), METADATA_CORS_HEADERS);
        } else {
          sendJson(res, 405, { error: `${req.method} is not supported on ${path}` }, {
            ...METADATA_CORS_HEADERS,
            Allow: 'GET, OPTIONS'
          });
        }
      } else if (req.method === 'GET' && path === HEALTH_PATH) {
        sendJson(res, 200, { status: 'ok', server: SERVER_NAME, version });
      } else if (req.method === 'POST' && path === MCP_PATH) {
        rpcMethod = await handleMcpPost(req, res, pastedTokenEndTime);
      } else if (path === MCP_PATH) {
        // Stateless: no SSE stream to open, no session to delete.
        res.setHeader('Allow', 'POST, OPTIONS');
        rejectAndClose(res, 405, -32000, `${req.method} is not supported on ${MCP_PATH}`);
      } else {
        sendJson(res, 404, { error: 'Not found' });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`${JSON.stringify({ level: 'error', path, message })}\n`);
      if (!res.headersSent) {
        sendRpcError(res, 500, -32603, 'Internal server error');
      } else {
        res.end();
      }
    }

    logRequest({
      method: req.method ?? 'UNKNOWN',
      path,
      // nginx's convention for a caller that closed before a response was sent.
      status: res.writableEnded ? res.statusCode : CLIENT_CLOSED_REQUEST,
      duration_ms: Date.now() - startedAt,
      rpc_method: rpcMethod,
      request_id: typeof requestId === 'string' ? requestId : undefined
    });
  }

  // node:http ignores the promise a listener returns, so any rejection escaping
  // handle() would reach the unhandledRejection default and exit the process.
  return function requestListener(req: IncomingMessage, res: ServerResponse): void {
    void handle(req, res).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`${JSON.stringify({ level: 'error', path: 'unhandled', message })}\n`);
      if (!res.headersSent) {
        sendRpcError(res, 500, -32603, 'Internal server error');
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  };
}

export function startHttpServer(port = DEFAULT_PORT, host = DEFAULT_HOST): Server {
  const server = createNodeServer(createRequestListener());
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.listen(port, host);
  return server;
}

function readPort(): number {
  const raw = process.env.PORT?.trim();
  if (!raw) {
    return DEFAULT_PORT;
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT: ${raw}`);
  }
  return port;
}

function main(): void {
  const port = readPort();
  const host = process.env.HOST?.trim() || DEFAULT_HOST;
  const server = startHttpServer(port, host);

  server.on('listening', () => {
    console.error(`SciX MCP Server listening on http://${host}:${port}${MCP_PATH}`);
  });

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      server.close(() => process.exit(0));
    });
  }
}

if (isDirectRun(import.meta.url)) {
  main();
}
