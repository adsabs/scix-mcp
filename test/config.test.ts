import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  SCIX_API_BASE,
  DEFAULT_FIELDS,
  REQUEST_TIMEOUT,
  MAX_BIBCODES,
  MAX_ROWS,
  getAPIKey,
} from '../src/config.js';
import { setEnv } from './helpers/env.js';

describe('config', () => {
  const originalToken = process.env.SCIX_API_TOKEN;

  afterEach(() => {
    if (originalToken === undefined) {
      delete process.env.SCIX_API_TOKEN;
    } else {
      process.env.SCIX_API_TOKEN = originalToken;
    }
  });

  describe('constants', () => {
    it('targets the SciX v1 API base', () => {
      expect(SCIX_API_BASE).toBe('https://api.scixplorer.org/v1');
    });

    it('caps rows at 100 and bibcodes at 2000', () => {
      expect(MAX_ROWS).toBe(100);
      expect(MAX_BIBCODES).toBe(2000);
    });

    it('uses a 30s request timeout', () => {
      expect(REQUEST_TIMEOUT).toBe(30000);
    });

    it('requests bibcode and identifier among default fields', () => {
      expect(DEFAULT_FIELDS).toContain('bibcode');
      expect(DEFAULT_FIELDS).toContain('identifier');
    });

    it('omits the phantom arxiv_id field (not a real Solr field)', () => {
      expect(DEFAULT_FIELDS).not.toContain('arxiv_id');
    });
  });

  describe('getAPIKey', () => {
    it('returns the token when set', () => {
      process.env.SCIX_API_TOKEN = 'abc123';
      expect(getAPIKey()).toBe('abc123');
    });

    it('trims surrounding whitespace', () => {
      process.env.SCIX_API_TOKEN = '  abc123  ';
      expect(getAPIKey()).toBe('abc123');
    });

    it('throws a helpful error when unset', () => {
      delete process.env.SCIX_API_TOKEN;
      expect(() => getAPIKey()).toThrow(/SCIX_API_TOKEN environment variable is not set/);
    });

    it('throws when set to whitespace only', () => {
      process.env.SCIX_API_TOKEN = '   ';
      expect(() => getAPIKey()).toThrow(/SCIX_API_TOKEN/);
    });
  });

  describe('MCP OAuth', () => {
    // Defaults are read when the module loads, so clear the env vars (a developer's
    // shell may set them) and load a fresh copy of config. Restore them afterwards.
    async function loadDefaults() {
      const restoreEnv = setEnv({
        SCIX_OAUTH_ENABLED: undefined,
        SCIX_MCP_RESOURCE: undefined,
        SCIX_OAUTH_ISSUER: undefined
      });
      vi.resetModules();
      try {
        return await import('../src/config.js');
      } finally {
        restoreEnv();
      }
    }

    it('is off by default, so the 401 stays as today', async () => {
      const config = await loadDefaults();
      expect(config.SCIX_OAUTH_ENABLED).toBe(false);
    });

    it('defaults the resource to the production MCP URL', async () => {
      const config = await loadDefaults();
      expect(config.SCIX_MCP_RESOURCE).toBe('https://mcp.scixplorer.org/mcp');
    });

    it('defaults the issuer to the production gateway', async () => {
      const config = await loadDefaults();
      expect(config.SCIX_OAUTH_ISSUER).toBe('https://scixplorer.org/v1');
    });
  });
});
