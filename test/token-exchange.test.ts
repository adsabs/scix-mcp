import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setEnv } from './helpers/env.js';

// MCP OAuth token exchange (RFC 8693) against a mocked gateway.

const MCP_TOKEN = `scixmcp_${'m'.repeat(40)}`;
const OTHER_MCP_TOKEN = `scixmcp_${'n'.repeat(40)}`;
const API_TOKEN = 'a'.repeat(40);
const SECRET = 'exchange-secret-value';
const NOW = new Date('2026-12-09T12:00:00Z').getTime();

type ExchangeModule = typeof import('../src/token-exchange.js');

let exchange: ExchangeModule;
let fetchMock: ReturnType<typeof vi.fn>;
let restoreEnv: () => void;

function jsonReply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function grantReply(expiresIn = 3600, scope = 'mcp:read', apiToken = API_TOKEN): Response {
  return jsonReply(200, {
    access_token: apiToken,
    issued_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    token_type: 'Bearer',
    expires_in: expiresIn,
    scope
  });
}

// config.ts reads env at import, so each test loads a fresh copy (and an empty cache).
async function loadWith(env: Record<string, string | undefined> = {}): Promise<ExchangeModule> {
  restoreEnv = setEnv({
    SCIX_API_BASE: 'http://gateway.test/v1',
    SCIX_OAUTH_CLIENT_ID: undefined,
    SCIX_OAUTH_CLIENT_SECRET: SECRET,
    ...env
  });
  vi.resetModules();
  return import('../src/token-exchange.js');
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  fetchMock = vi.fn(async () => grantReply());
  vi.stubGlobal('fetch', fetchMock);
  exchange = await loadWith();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  restoreEnv();
});

describe('exchangeToken request', () => {
  it('posts an RFC 8693 request with Basic client auth to SCIX_API_BASE/oauth/token', async () => {
    // Act
    await exchange.exchangeToken(MCP_TOKEN);

    // Assert
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://gateway.test/v1/oauth/token');
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(headers['Authorization']).toBe(
      `Basic ${Buffer.from(`scix-mcp:${SECRET}`).toString('base64')}`
    );
    expect(headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token: MCP_TOKEN,
      subject_token_type: 'urn:ietf:params:oauth:token-type:access_token'
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('percent-encodes the client id and secret inside Basic auth (RFC 6749 §2.3.1)', async () => {
    // Arrange
    restoreEnv();
    exchange = await loadWith({ SCIX_OAUTH_CLIENT_ID: 'my client', SCIX_OAUTH_CLIENT_SECRET: 'a:b%c' });

    // Act
    await exchange.exchangeToken(MCP_TOKEN);

    // Assert
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const encoded = (init.headers as Record<string, string>)['Authorization'].slice('Basic '.length);
    expect(Buffer.from(encoded, 'base64').toString()).toBe('my%20client:a%3Ab%25c');
  });

  it('says the request came in on https, so the gateway accepts an in-cluster http call', async () => {
    // Arrange
    restoreEnv();
    exchange = await loadWith({ SCIX_API_BASE: 'http://api-gateway/v1' });

    // Act
    await exchange.exchangeToken(MCP_TOKEN);

    // Assert
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://api-gateway/v1/oauth/token');
    expect((init.headers as Record<string, string>)['X-Forwarded-Proto']).toBe('https');
  });

  it('returns the API token, its scope and when it expires', async () => {
    // Arrange
    fetchMock.mockImplementation(async () => grantReply(1800, 'mcp:read mcp:write'));

    // Act
    const result = await exchange.exchangeToken(MCP_TOKEN);

    // Assert
    expect(result).toEqual({
      apiToken: API_TOKEN,
      scope: 'mcp:read mcp:write',
      expiresAt: NOW + 1800 * 1000
    });
  });
});

describe('exchangeToken cache', () => {
  it('serves a second request for the same MCP token without a gateway call', async () => {
    // Arrange
    await exchange.exchangeToken(MCP_TOKEN);

    // Act
    const second = await exchange.exchangeToken(MCP_TOKEN);

    // Assert
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(second.apiToken).toBe(API_TOKEN);
  });

  it('keeps one entry per MCP token', async () => {
    // Arrange
    fetchMock
      .mockImplementationOnce(async () => grantReply(3600, 'mcp:read', 'first-api-token'))
      .mockImplementationOnce(async () => grantReply(3600, 'mcp:read', 'second-api-token'));

    // Act
    const first = await exchange.exchangeToken(MCP_TOKEN);
    const second = await exchange.exchangeToken(OTHER_MCP_TOKEN);
    const firstAgain = await exchange.exchangeToken(MCP_TOKEN);

    // Assert
    expect(first.apiToken).toBe('first-api-token');
    expect(second.apiToken).toBe('second-api-token');
    expect(firstAgain.apiToken).toBe('first-api-token');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keys the cache by the SHA-256 of the MCP token, not the token itself', async () => {
    // Arrange
    const setSpy = vi.spyOn(Map.prototype, 'set');

    // Act
    await exchange.exchangeToken(MCP_TOKEN);

    // Assert
    const keys = setSpy.mock.calls
      .filter(([, value]) => (value as { apiToken?: string })?.apiToken === API_TOKEN)
      .map(([key]) => key);
    expect(keys).toEqual([sha256(MCP_TOKEN)]);
  });

  it('uses a cached token until 30 s before it expires, then exchanges again', async () => {
    // Arrange
    await exchange.exchangeToken(MCP_TOKEN);

    // Act
    vi.setSystemTime(NOW + (3600 - 31) * 1000);
    await exchange.exchangeToken(MCP_TOKEN);
    const callsBeforeMargin = fetchMock.mock.calls.length;
    vi.setSystemTime(NOW + (3600 - 30) * 1000);
    await exchange.exchangeToken(MCP_TOKEN);

    // Assert
    expect(callsBeforeMargin).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('uses a reply with 30 s or less left for one request only', async () => {
    // Arrange
    fetchMock.mockImplementation(async () => grantReply(30));

    // Act
    const first = await exchange.exchangeToken(MCP_TOKEN);
    await exchange.exchangeToken(MCP_TOKEN);

    // Assert
    expect(first.apiToken).toBe(API_TOKEN);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('serves a reply with 31 s left from the cache', async () => {
    // Arrange
    fetchMock.mockImplementation(async () => grantReply(31));

    // Act
    await exchange.exchangeToken(MCP_TOKEN);
    await exchange.exchangeToken(MCP_TOKEN);

    // Assert
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('removes expired entries when it stores a new one', async () => {
    // Arrange
    await exchange.exchangeToken(MCP_TOKEN);
    vi.setSystemTime(NOW + 3600 * 1000);
    const deleteSpy = vi.spyOn(Map.prototype, 'delete');

    // Act
    await exchange.exchangeToken(OTHER_MCP_TOKEN);

    // Assert
    expect(deleteSpy.mock.calls.map(([key]) => key)).toContain(sha256(MCP_TOKEN));
  });

  it('exchanges again after dropCachedToken', async () => {
    // Arrange
    await exchange.exchangeToken(MCP_TOKEN);

    // Act
    exchange.dropCachedToken(MCP_TOKEN);
    await exchange.exchangeToken(MCP_TOKEN);

    // Assert
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('shares one gateway call among parallel requests for the same MCP token', async () => {
    // Arrange: the gateway answers only when the test says so, so all 20 requests overlap
    let answer: (reply: Response) => void = () => undefined;
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => (answer = resolve)));

    // Act
    const requests = Array.from({ length: 20 }, () => exchange.exchangeToken(MCP_TOKEN));
    await Promise.resolve();
    answer(grantReply());
    const results = await Promise.all(requests);

    // Assert
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(results.every((result) => result.apiToken === API_TOKEN)).toBe(true);
  });

  it('gives every waiting request the shared error, and the next request tries again', async () => {
    // Arrange
    let answer: (reply: Response) => void = () => undefined;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => (answer = resolve)));

    // Act
    const requests = Array.from({ length: 5 }, () =>
      exchange.exchangeToken(MCP_TOKEN).then(
        () => 'ok',
        (error: unknown) => error
      )
    );
    await Promise.resolve();
    answer(jsonReply(500, {}));
    const outcomes = await Promise.all(requests);
    const retry = await exchange.exchangeToken(MCP_TOKEN);

    // Assert
    expect(outcomes.every((outcome) => outcome instanceof exchange.ExchangeUnavailableError)).toBe(true);
    expect(retry.apiToken).toBe(API_TOKEN);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not share an exchange between different MCP tokens', async () => {
    // Act
    await Promise.all([exchange.exchangeToken(MCP_TOKEN), exchange.exchangeToken(OTHER_MCP_TOKEN)]);

    // Assert
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not store a failed exchange', async () => {
    // Arrange
    fetchMock.mockImplementationOnce(async () => jsonReply(500, {}));
    await exchange.exchangeToken(MCP_TOKEN).catch(() => undefined);

    // Act
    const result = await exchange.exchangeToken(MCP_TOKEN);

    // Assert
    expect(result.apiToken).toBe(API_TOKEN);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('exchangeToken errors', () => {
  it('throws ExchangeRefusedError on 400 invalid_grant', async () => {
    // Arrange
    fetchMock.mockImplementation(async () => jsonReply(400, { error: 'invalid_grant' }));

    // Act
    const error = await exchange.exchangeToken(MCP_TOKEN).catch((caught: unknown) => caught);

    // Assert
    expect(error).toBeInstanceOf(exchange.ExchangeRefusedError);
  });

  it.each([
    ['401 invalid_client', () => jsonReply(401, { error: 'invalid_client' })],
    ['400 invalid_request', () => jsonReply(400, { error: 'invalid_request' })],
    ['404 (switch off at the gateway)', () => jsonReply(404, { error: 'not found' })],
    ['500', () => jsonReply(500, { error: 'server_error' })],
    ['502 with an HTML body', () => new Response('<html>bad gateway</html>', { status: 502 })],
    ['200 without access_token', () => jsonReply(200, { expires_in: 3600, scope: 'mcp:read' })],
    ['200 without scope', () => jsonReply(200, { access_token: API_TOKEN, expires_in: 3600 })],
    ['200 with a string expires_in', () => jsonReply(200, { access_token: API_TOKEN, expires_in: '3600', scope: 'mcp:read' })],
    ['200 with a non-JSON body', () => new Response('ok', { status: 200 })]
  ])('throws ExchangeUnavailableError on %s', async (_label, makeReply) => {
    // Arrange
    fetchMock.mockImplementation(async () => makeReply());

    // Act
    const error = await exchange.exchangeToken(MCP_TOKEN).catch((caught: unknown) => caught);

    // Assert
    expect(error).toBeInstanceOf(exchange.ExchangeUnavailableError);
  });

  it.each([
    ['a network error', new TypeError('fetch failed')],
    ['a timeout', Object.assign(new Error('timed out'), { name: 'TimeoutError' })]
  ])('throws ExchangeUnavailableError on %s', async (_label, failure) => {
    // Arrange
    fetchMock.mockImplementation(async () => {
      throw failure;
    });

    // Act
    const error = await exchange.exchangeToken(MCP_TOKEN).catch((caught: unknown) => caught);

    // Assert
    expect(error).toBeInstanceOf(exchange.ExchangeUnavailableError);
  });

  it('puts no token or secret in any error text', async () => {
    // Arrange: a gateway that echoes everything back in its error body.
    const echoes = [
      () => jsonReply(400, { error: 'invalid_grant', error_description: MCP_TOKEN + SECRET }),
      () => jsonReply(500, { error: 'server_error', error_description: MCP_TOKEN + SECRET }),
      () => jsonReply(200, { access_token: API_TOKEN, scope: 'mcp:read' }),
      () => {
        throw new Error(`connect failed ${MCP_TOKEN} ${SECRET}`);
      }
    ];
    const messages: string[] = [];

    // Act
    for (const echo of echoes) {
      fetchMock.mockImplementationOnce(async () => echo());
      await exchange.exchangeToken(MCP_TOKEN).catch((error: Error) => messages.push(error.message));
    }

    // Assert
    expect(messages).toHaveLength(4);
    for (const message of messages) {
      expect(message).not.toContain(MCP_TOKEN);
      expect(message).not.toContain(API_TOKEN);
      expect(message).not.toContain(SECRET);
    }
  });
});
