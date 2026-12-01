import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Capabilities } from '@reviewlens/contracts';

export const projectRoot = fileURLToPath(
  new URL('../../../../', import.meta.url),
);
type Environment = Record<string, string | undefined>;

function inspectService(env: Environment, prefix: 'LLM' | 'EMBEDDING') {
  const required = [
    'BASE_URL',
    'MODEL',
    'API_KEY',
    ...(prefix === 'LLM' ? ['CONTEXT_WINDOW', 'MAX_OUTPUT_TOKENS'] : []),
  ];
  const missingFields = required
    .map((name) => `${prefix}_${name}`)
    .filter((name) => !env[name]?.trim());
  const invalidFields: string[] = [];
  const address = env[`${prefix}_BASE_URL`]?.trim();
  if (address) {
    try {
      const url = new URL(address);
      if (
        !['http:', 'https:'].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      )
        invalidFields.push(`${prefix}_BASE_URL`);
    } catch {
      invalidFields.push(`${prefix}_BASE_URL`);
    }
  }
  for (const name of prefix === 'LLM'
    ? ['CONTEXT_WINDOW', 'MAX_OUTPUT_TOKENS']
    : ['DIMENSION', 'BATCH_SIZE']) {
    const key = `${prefix}_${name}`;
    if (
      env[key] &&
      (!Number.isSafeInteger(Number(env[key])) || Number(env[key]) <= 0)
    )
      invalidFields.push(key);
  }
  if (
    prefix === 'LLM' &&
    Number(env.LLM_MAX_OUTPUT_TOKENS) >= Number(env.LLM_CONTEXT_WINDOW)
  )
    invalidFields.push('LLM_MAX_OUTPUT_TOKENS');
  if (
    prefix === 'LLM' &&
    env.LLM_THINKING_FORMAT &&
    env.LLM_THINKING_FORMAT !== 'deepseek'
  )
    invalidFields.push('LLM_THINKING_FORMAT');
  return {
    status: invalidFields.length
      ? 'invalid'
      : missingFields.length
        ? 'not_configured'
        : 'unverified',
    missing_fields: missingFields,
    invalid_fields: invalidFields,
  } as Capabilities['llm'];
}

export function getCapabilities(env: Environment = process.env): Capabilities {
  return {
    llm: inspectService(env, 'LLM'),
    embedding: inspectService(env, 'EMBEDDING'),
  };
}

export function getLocalConfig(env: Environment = process.env) {
  const port = Number(env.REVIEWLENS_PORT || 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('Invalid REVIEWLENS_PORT');
  return {
    host: env.REVIEWLENS_HOST || '127.0.0.1',
    port,
    dataDir: resolve(projectRoot, env.REVIEWLENS_DATA_DIR || 'data/local'),
    webDir: resolve(projectRoot, 'apps/web/dist'),
  };
}
