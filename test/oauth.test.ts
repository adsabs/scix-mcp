import { describe, it, expect } from 'vitest';
import {
  TOOL_SCOPES,
  checkOAuthConfig,
  protectedResourceMetadata,
  readExchangeConfig,
  resourceMetadataUrl
} from '../src/oauth.js';

describe('oauth', () => {
  describe('resourceMetadataUrl', () => {
    it('puts the well-known part between host and path (RFC 9728)', () => {
      expect(resourceMetadataUrl('https://mcp.scixplorer.org/mcp')).toBe(
        'https://mcp.scixplorer.org/.well-known/oauth-protected-resource/mcp'
      );
    });

    it('keeps a local port in the metadata URL', () => {
      expect(resourceMetadataUrl('http://localhost:8000/mcp')).toBe(
        'http://localhost:8000/.well-known/oauth-protected-resource/mcp'
      );
    });

    it('drops a lone slash after the host (RFC 9728 §3.1)', () => {
      expect(resourceMetadataUrl('https://mcp.scixplorer.org/')).toBe(
        'https://mcp.scixplorer.org/.well-known/oauth-protected-resource'
      );
    });

    it('keeps a query in the metadata URL (RFC 9728 §3.1)', () => {
      expect(resourceMetadataUrl('https://mcp.scixplorer.org/mcp?x=1')).toBe(
        'https://mcp.scixplorer.org/.well-known/oauth-protected-resource/mcp?x=1'
      );
    });

    it.each(['mcp.scixplorer.org/mcp', 'urn:scix:mcp'])(
      'rejects a resource that is not an http(s) URL: %s',
      (resource) => {
        expect(() => resourceMetadataUrl(resource)).toThrow(
          `SCIX_MCP_RESOURCE must be an http(s) URL, got "${resource}"`
        );
      }
    );
  });

  describe('checkOAuthConfig', () => {
    it.each([
      ['https://mcp.scixplorer.org/mcp', 'https://scixplorer.org/v1'],
      ['https://mcp-test.scixplorer.org/mcp', 'https://qa.scixplorer.org/v1'],
      ['http://localhost:8000/mcp', 'https://dev.scixplorer.org/v1'],
      ['http://127.0.0.1:8000/mcp', 'http://localhost:5000/v1']
    ])('accepts resource %s with issuer %s', (resource, issuer) => {
      expect(() => checkOAuthConfig(resource, issuer)).not.toThrow();
    });

    it.each([
      'https://mcp.scixplorer.org/mcp/', // trailing slash: apps call /mcp
      'https://mcp.scixplorer.org/foo', // we only serve /mcp
      'https://mcp.scixplorer.org/mcp?x=1',
      'https://mcp.scixplorer.org/mcp#f', // URL() would drop the fragment silently
      'http://mcp.scixplorer.org/mcp', // plain http off localhost
      'https://mcp.scixplorer.org/mcp?', // empty query, still in the published string
      'https://mcp.scixplorer.org/mcp#',
      'https://mcp.scixplorer.org/mcp\n', // newline from a manifest
      'https://u:p@mcp.scixplorer.org/mcp'
    ])('rejects resource %s', (resource) => {
      expect(() => checkOAuthConfig(resource, 'https://scixplorer.org/v1')).toThrow(
        'SCIX_MCP_RESOURCE must look like'
      );
    });

    it('names the env var when the resource is not a URL', () => {
      expect(() => checkOAuthConfig('mcp.scixplorer.org/mcp', 'https://scixplorer.org/v1')).toThrow(
        'SCIX_MCP_RESOURCE must be an http(s) URL'
      );
    });

    it.each([
      'scixplorer.org/v1', // no scheme
      'https://scixplorer.org/v1/', // trailing slash: no longer equals the gateway's issuer
      'https://scixplorer.org/v1?x=1',
      'https://scixplorer.org/v1#x',
      'http://scixplorer.org/v1', // plain http off localhost
      'https://scixplorer.org/v1?',
      'https://scixplorer.org/v1#',
      'https://scixplorer.org', // no /v1: not the gateway's issuer
      'https://scixplorer.org/api',
      ' https://scixplorer.org/v1',
      'https://u:p@scixplorer.org/v1',
      'https://SciXplorer.org/v1', // same rule as the gateway: lowercase host only
      'https://scixplorer.org:443/v1' // default port written out
    ])('rejects issuer %s', (issuer) => {
      expect(() => checkOAuthConfig('https://mcp.scixplorer.org/mcp', issuer)).toThrow(
        'SCIX_OAUTH_ISSUER must look like'
      );
    });
  });

  describe('readExchangeConfig', () => {
    it('stops start-up without the exchange secret', () => {
      // Act / Assert
      expect(() => readExchangeConfig(undefined, undefined)).toThrow(
        'SCIX_OAUTH_CLIENT_SECRET must be set'
      );
    });

    it('returns no end time when no end date is set', () => {
      // Act
      const end = readExchangeConfig('secret', undefined);

      // Assert
      expect(end).toBeUndefined();
    });

    it.each([
      ['2027-03-01', Date.UTC(2027, 2, 1)],
      ['2027-03-01T00:00:00Z', Date.UTC(2027, 2, 1)],
      ['2027-03-01T09:30Z', Date.UTC(2027, 2, 1, 9, 30)],
      ['2027-03-01T00:00:00.500Z', Date.UTC(2027, 2, 1, 0, 0, 0, 500)],
      ['2027-03-01T02:00:00+02:00', Date.UTC(2027, 2, 1)]
    ])('parses end date %s', (endDate, expected) => {
      // Act
      const end = readExchangeConfig('secret', endDate);

      // Assert
      expect(end).toBe(expected);
    });

    it.each([
      'March 1 2027', // Date.parse accepts it; not ISO 8601
      '2027-03-01T00:00:00', // local time: the pod's time zone would move the end
      '2027-13-01',
      '2027-03-01T25:00:00Z',
      '01/03/2027',
      'tomorrow'
    ])('stops start-up on end date %s', (endDate) => {
      // Act / Assert
      expect(() => readExchangeConfig('secret', endDate)).toThrow(
        `SCIX_PASTED_TOKEN_END_DATE must be an ISO 8601 date`
      );
    });
  });

  describe('TOOL_SCOPES', () => {
    it('gives mcp:write to exactly the 10 tools that change data, mcp:read to the other 13', () => {
      // Arrange
      const writeTools = [
        'add_documents_by_query',
        'create_library',
        'delete_annotation',
        'delete_library',
        'edit_library',
        'library_operation',
        'manage_annotation',
        'manage_documents',
        'transfer_library',
        'update_permissions'
      ];

      // Act
      const names = Object.keys(TOOL_SCOPES);

      // Assert
      expect(names.filter((name) => TOOL_SCOPES[name] === 'mcp:write').sort()).toEqual(writeTools);
      expect(names.filter((name) => TOOL_SCOPES[name] === 'mcp:read')).toHaveLength(13);
      expect(names).toHaveLength(23);
    });
  });

  it('returns a copy of the scopes, so a caller cannot change the shared list', () => {
    protectedResourceMetadata().scopes_supported.push('mcp:admin');
    expect(protectedResourceMetadata().scopes_supported).toEqual(['mcp:read', 'mcp:write']);
  });
});
