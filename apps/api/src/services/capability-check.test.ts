import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { getVerifiedCapabilities } from './capability-check.js';

it('SIMULATED local capability report: requires the same configuration and returns no secret or endpoint', () => {
  const directory = mkdtempSync(join(tmpdir(), 'ReviewLens capability '));
  const values = [
    'https://example.invalid/v1',
    'test-model',
    'synthetic-test-key',
    '8192',
    '1024',
  ];
  const fields = [
    'BASE_URL',
    'MODEL',
    'API_KEY',
    'CONTEXT_WINDOW',
    'MAX_OUTPUT_TOKENS',
  ];
  try {
    vi.stubEnv('REVIEWLENS_DATA_DIR', directory);
    fields.forEach((field, index) =>
      vi.stubEnv(`LLM_${field}`, values[index]!),
    );
    expect(getVerifiedCapabilities().llm.status).toBe('unverified');
    const report = {
      llm: {
        status: 'available',
        config_hash: createHash('sha256')
          .update(JSON.stringify(values))
          .digest('hex'),
        checked_at: '2026-11-11T00:00:00Z',
        error_code: null,
        details: { simulated: true },
      },
      embedding: {
        status: 'not_configured',
        config_hash: 'unused-test-hash',
        checked_at: '2026-11-11T00:00:00Z',
        error_code: null,
        details: { simulated: true },
      },
    };
    writeFileSync(join(directory, 'capabilities.json'), JSON.stringify(report));
    expect(getVerifiedCapabilities().llm.status).toBe('available');
    expect(JSON.stringify(getVerifiedCapabilities())).not.toMatch(
      /synthetic-test-key|example.invalid|config_hash/,
    );
    vi.stubEnv('LLM_THINKING_FORMAT', 'unsupported');
    expect(getVerifiedCapabilities().llm.status).toBe('invalid');
    vi.stubEnv('LLM_THINKING_FORMAT', 'deepseek');
    expect(getVerifiedCapabilities().llm.status).toBe('unverified');
    vi.stubEnv('LLM_THINKING_FORMAT', undefined);
    vi.stubEnv('LLM_API_KEY', 'different-synthetic-key');
    expect(getVerifiedCapabilities().llm.status).toBe('unverified');
  } finally {
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  }
});
