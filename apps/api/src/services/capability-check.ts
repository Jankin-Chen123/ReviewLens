import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import {
  getCapabilities,
  getLocalConfig,
  projectRoot,
} from '../config/environment.js';
import { createReviewSession } from '../agent/review-session.js';
import { createTextModelRuntime } from './model-runtime.js';
import { requestEmbeddings } from './embedding-client.js';

const checkResultSchema = z.object({
  status: z.enum([
    'available',
    'failed',
    'not_configured',
    'invalid',
    'unverified',
  ]),
  checked_at: z.string(),
  config_hash: z.string(),
  error_code: z.string().nullable(),
  details: z.record(
    z.string(),
    z.union([z.boolean(), z.number(), z.string(), z.null()]),
  ),
});
const reportSchema = z.object({
  llm: checkResultSchema,
  embedding: checkResultSchema,
});
type CheckResult = z.infer<typeof checkResultSchema>;
function fingerprint(prefix: 'LLM' | 'EMBEDDING') {
  const fields =
    prefix === 'LLM'
      ? ['BASE_URL', 'MODEL', 'API_KEY', 'CONTEXT_WINDOW', 'MAX_OUTPUT_TOKENS']
      : ['BASE_URL', 'MODEL', 'API_KEY', 'DIMENSION', 'BATCH_SIZE'];
  return createHash('sha256')
    .update(
      JSON.stringify([
        ...fields.map((field) => process.env[`${prefix}_${field}`] || ''),
        ...(prefix === 'LLM' && process.env.LLM_THINKING_FORMAT
          ? [process.env.LLM_THINKING_FORMAT]
          : []),
      ]),
    )
    .digest('hex');
}

export function getVerifiedCapabilities() {
  const capabilities = getCapabilities();
  try {
    const report = reportSchema.parse(
      JSON.parse(
        readFileSync(
          join(getLocalConfig().dataDir, 'capabilities.json'),
          'utf8',
        ),
      ),
    );
    for (const key of ['llm', 'embedding'] as const) {
      if (
        capabilities[key].status === 'unverified' &&
        report[key].config_hash ===
          fingerprint(key === 'llm' ? 'LLM' : 'EMBEDDING')
      )
        capabilities[key] = {
          ...capabilities[key],
          status: report[key].status,
          checked_at: report[key].checked_at,
          error_code: report[key].error_code,
        };
    }
  } catch {
    /* No verified report for this local configuration. */
  }
  return capabilities;
}

export async function checkModelCapabilities(
  services: ('llm' | 'embedding')[] = ['llm', 'embedding'],
) {
  const config = getLocalConfig();
  const capabilities = getCapabilities();
  mkdirSync(config.dataDir, { recursive: true });
  let previous: z.infer<typeof reportSchema> | undefined;
  try {
    previous = reportSchema.parse(
      JSON.parse(
        readFileSync(join(config.dataDir, 'capabilities.json'), 'utf8'),
      ),
    );
  } catch {
    /* No prior check. */
  }
  const reuse = (key: 'llm' | 'embedding'): CheckResult => {
    const hash = fingerprint(key === 'llm' ? 'LLM' : 'EMBEDDING');
    if (previous?.[key].config_hash === hash) return previous[key];
    return {
      status: 'unverified',
      checked_at: new Date().toISOString(),
      config_hash: hash,
      error_code: null,
      details: {},
    };
  };
  const check = async (
    prefix: 'LLM' | 'EMBEDDING',
    operation: () => Promise<CheckResult['details']>,
  ): Promise<CheckResult> => {
    const status = capabilities[prefix === 'LLM' ? 'llm' : 'embedding'].status;
    const base = {
      checked_at: new Date().toISOString(),
      config_hash: fingerprint(prefix),
      error_code: null,
      details: {},
    };
    if (status === 'not_configured' || status === 'invalid')
      return { ...base, status };
    try {
      return { ...base, status: 'available', details: await operation() };
    } catch (error) {
      // Only local enumerated codes survive. Provider messages may contain private data.
      const code =
        error instanceof Error &&
        /^(EMBEDDING_[A-Z_0-9]+|LLM_[A-Z_0-9]+)$/.test(error.message)
          ? error.message
          : `${prefix}_CHECK_FAILED`;
      return { ...base, status: 'failed', error_code: code };
    }
  };
  const llm = services.includes('llm')
    ? await check('LLM', async () => {
        const { runtime, model } = await createTextModelRuntime();
        const runId = `capability-${randomUUID()}`;
        const { session } = await createReviewSession({
          cwd: projectRoot,
          agentDir: join(config.dataDir, 'pi'),
          runId,
          modelRuntime: runtime,
          model,
          sessionManager: SessionManager.create(
            projectRoot,
            join(config.dataDir, 'capability-sessions'),
          ),
        });
        let toolExecuted = false;
        let settled = false;
        let calls = 0;
        const timeout = setTimeout(
          () => {
            void session.abort();
          },
          Number(process.env.MODEL_REQUEST_TIMEOUT_MS || 90000),
        );
        session.subscribe((event) => {
          if (event.type === 'tool_execution_end' && !event.isError)
            toolExecuted = true;
          if (event.type === 'agent_settled') settled = true;
          if (
            event.type === 'message_end' &&
            event.message.role === 'assistant'
          ) {
            calls++;
            if (calls >= 3) void session.abort();
          }
        });
        try {
          await session.prompt(
            `This is a real capability check with no review data. First call inspect_environment with run_id ${JSON.stringify(runId)}. After receiving the tool result, respond with ONLY the JSON object {"status":"ok"}. Do not call any other tool.`,
          );
          await session.waitForIdle();
          const text = session.getLastAssistantText() || '';
          let parsed: unknown;
          try {
            parsed = JSON.parse(
              text.replace(/^```(?:json)?\s*|\s*```$/g, '').trim(),
            );
          } catch {
            throw new Error('LLM_INVALID_JSON');
          }
          if (
            !z.object({ status: z.literal('ok') }).safeParse(parsed).success ||
            !toolExecuted ||
            !settled
          )
            throw new Error('LLM_TOOL_ROUNDTRIP_FAILED');
          return {
            tool_call: true,
            tool_result_roundtrip: true,
            json_output: true,
            agent_settled: true,
            calls,
            simulated: false,
            estimated_cost: null,
          };
        } finally {
          clearTimeout(timeout);
          session.dispose();
        }
      })
    : reuse('llm');
  const embedding = services.includes('embedding')
    ? await check('EMBEDDING', async () => {
        const result = await requestEmbeddings([
          '手机拍照清晰',
          '手机续航不错',
        ]);
        return {
          response_indices: true,
          finite_vectors: true,
          dimension: result.dimension,
          sample_count: result.vectors.length,
          simulated: false,
          estimated_cost: null,
        };
      })
    : reuse('embedding');
  const report = { llm, embedding };
  const path = join(config.dataDir, 'capabilities.json');
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(report, null, 2) + '\n', 'utf8');
  renameSync(temporary, path);
  return report;
}
