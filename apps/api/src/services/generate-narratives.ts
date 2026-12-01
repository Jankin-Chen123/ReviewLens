import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  narrativeCandidateSchema,
  narrativeResultSchema,
  type NarrativeResult,
} from '@reviewlens/contracts';
import { sha256 } from '../repositories/artifacts.js';
import type { ModelClient } from './analyze-review.js';
import {
  buildNarrativeUnits,
  narrativeBase,
  narrativeResources,
  sampleNarrativeEvidence,
  validateNarrative,
  type NarrativeUnit,
} from './narrative-evidence.js';

type NarrativeCall = {
  call_id: string;
  narrative_id: string;
  attempt: number;
  repair: boolean;
  status: 'started' | 'succeeded' | 'failed';
  model: string;
  provider_id: string;
  prompt_version: 'narrative-v1';
  resources_hash: string;
  visible_request: { system: string; input: string };
  request_hash: string;
  output_text: string;
  started_at: string;
  elapsed_ms: number;
  usage: { input: number; output: number; total_tokens: number } | null;
  error_code: string | null;
  http_status: number | null;
  estimated_cost: null;
};
export function narrativeProgress(db: Database.Database, runId: string) {
  const units = buildNarrativeUnits(db, runId);
  const rows = db
    .prepare('SELECT unit_key,status FROM narrative_units WHERE run_id=?')
    .all(runId) as { unit_key: string; status: string }[];
  const completed = new Map(
    rows
      .filter((row) => row.status !== 'pending')
      .map((row) => [row.unit_key, row.status]),
  );
  return {
    unit_count: units.length,
    processed_count: units.filter((unit) => completed.has(unit.unitKey)).length,
    issue_count: units.filter((unit) =>
      ['needs_review', 'failed'].includes(completed.get(unit.unitKey) ?? ''),
    ).length,
    remaining_count: units.filter((unit) => !completed.has(unit.unitKey))
      .length,
  };
}
function errorStatus(text: string) {
  const match = text.match(
    /(?:\b(?:status|http)\s*[:=]?\s*|^)(401|403|408|429|5\d\d)\b/i,
  );
  return match ? Number(match[1]) : null;
}
function redact(text: string) {
  for (const value of [
    process.env.LLM_API_KEY,
    process.env.EMBEDDING_API_KEY,
    process.env.TYPESAFE_API_KEY,
  ])
    if (value) text = text.split(value).join('[REDACTED]');
  return text;
}
export async function generateNarrativeUnit(
  db: Database.Database,
  unit: NarrativeUnit,
  options: {
    client: ModelClient;
    signal?: AbortSignal;
    timeoutMs?: number;
    wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  },
) {
  const resources = narrativeResources();
  const sampled = sampleNarrativeEvidence(unit);
  const base = narrativeBase(unit, sampled.evidence.length);
  const configHash = sha256(
    JSON.stringify({
      version: 'narrative-unit-v1',
      unit,
      input: sampled.input,
      prompt: resources.hash,
    }),
  );
  const existing = db
    .prepare(
      'SELECT config_hash,status,payload_json FROM narrative_units WHERE narrative_id=?',
    )
    .get(base.narrative_id) as
    | { config_hash: string; status: string; payload_json: string | null }
    | undefined;
  if (existing) {
    if (existing.config_hash !== configHash)
      throw new Error('NARRATIVE_CHECKPOINT_CHANGED');
    if (existing.status !== 'pending')
      return {
        result: narrativeResultSchema.parse(JSON.parse(existing.payload_json!)),
        reused: true,
      };
  } else
    db.prepare(
      "INSERT INTO narrative_units(narrative_id,run_id,unit_key,scope,user_id,review_id,cluster_id,config_hash,input_json,status) VALUES(?,?,?,?,?,?,?,?,?,'pending')",
    ).run(
      base.narrative_id,
      unit.runId,
      unit.unitKey,
      unit.scope,
      unit.userId,
      unit.reviewId,
      unit.clusterId,
      configHash,
      JSON.stringify(sampled.input),
    );
  const save = (result: NarrativeResult) => {
    if (options.signal?.aborted) throw new Error('RUN_CANCELLED');
    const parsed = narrativeResultSchema.parse(result);
    db.prepare(
      'UPDATE narrative_units SET status=?,payload_json=? WHERE narrative_id=?',
    ).run(parsed.status, JSON.stringify(parsed), base.narrative_id);
    return { result: parsed, reused: false };
  };
  if (options.signal?.aborted) throw new Error('RUN_CANCELLED');
  if (!unit.evidence.length)
    return save({ ...base, reasons: ['NO_ACCEPTED_EVIDENCE'] });
  if (!sampled.evidence.length)
    return save({
      ...base,
      status: 'failed',
      reasons: ['NARRATIVE_INPUT_BUDGET_EXCEEDED'],
    });
  const calls = (
    db
      .prepare(
        'SELECT payload_json FROM narrative_calls WHERE narrative_id=? ORDER BY attempt',
      )
      .all(base.narrative_id) as { payload_json: string }[]
  ).map((row) => JSON.parse(row.payload_json) as NarrativeCall);
  let requests = calls.length;
  let repaired = calls.some((call) => call.repair);
  let retries = calls.filter((call) => call.status === 'failed').length;
  let lastOutput = calls.at(-1)?.output_text ?? '';
  let problems = ['NARRATIVE_REQUEST_BUDGET_EXHAUSTED'];
  let lastId = calls.at(-1)?.call_id ?? null;
  let repairing = false;
  const persistCall = (call: NarrativeCall) =>
    db
      .prepare(
        'INSERT INTO narrative_calls(call_id,narrative_id,attempt,status,payload_json) VALUES(?,?,?,?,?) ON CONFLICT(call_id) DO UPDATE SET status=excluded.status,payload_json=excluded.payload_json',
      )
      .run(
        call.call_id,
        call.narrative_id,
        call.attempt,
        call.status,
        JSON.stringify(call),
      );
  while (requests < 3) {
    if (options.signal?.aborted) throw new Error('RUN_CANCELLED');
    const input = repairing
      ? JSON.stringify({
          original_input: sampled.input,
          previous_output: lastOutput,
          validation_errors: problems,
          instruction: '仅修正JSON结构、引用或原文摘录，不新增证据或解释。',
        })
      : JSON.stringify(sampled.input);
    if (
      Buffer.byteLength(resources.system + input, 'utf8') +
        options.client.model.maxTokens +
        1024 >
      options.client.model.contextWindow
    )
      return save({
        ...base,
        status: 'failed',
        reasons: ['NARRATIVE_INPUT_BUDGET_EXCEEDED'],
      });
    const started = Date.now();
    const call: NarrativeCall = {
      call_id: randomUUID(),
      narrative_id: base.narrative_id,
      attempt: ++requests,
      repair: repairing,
      status: 'started',
      model: options.client.model.id,
      provider_id: options.client.model.provider,
      prompt_version: 'narrative-v1',
      resources_hash: resources.hash,
      visible_request: { system: resources.system, input },
      request_hash: sha256(JSON.stringify({ system: resources.system, input })),
      output_text: '',
      started_at: new Date(started).toISOString(),
      elapsed_ms: 0,
      usage: null,
      error_code: null,
      http_status: null,
      estimated_cost: null,
    };
    lastId = call.call_id;
    persistCall(call);
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 90000);
    const signal = options.signal
      ? AbortSignal.any([timeout, options.signal])
      : timeout;
    try {
      const response = await options.client.runtime.completeSimple(
        options.client.model,
        {
          systemPrompt: resources.system,
          messages: [{ role: 'user', content: input, timestamp: Date.now() }],
        },
        {
          signal,
          maxRetries: 0,
          maxTokens: options.client.model.maxTokens,
          timeoutMs: options.timeoutMs ?? 90000,
          onResponse: (response) => {
            call.http_status = response.status;
          },
        },
      );
      call.output_text = redact(
        response.content
          .filter((part) => part.type === 'text')
          .map((part) => part.text)
          .join('\n'),
      );
      lastOutput = call.output_text;
      call.usage = {
        input: response.usage.input,
        output: response.usage.output,
        total_tokens: response.usage.totalTokens,
      };
      if (
        response.stopReason === 'error' ||
        response.stopReason === 'aborted'
      ) {
        if (call.http_status === null || call.http_status < 400)
          call.http_status = errorStatus(response.errorMessage ?? '');
        throw new Error(
          signal.aborted
            ? 'NARRATIVE_MODEL_TIMEOUT'
            : 'NARRATIVE_MODEL_REQUEST_FAILED',
        );
      }
      if (signal.aborted) throw new Error('NARRATIVE_MODEL_TIMEOUT');
      if (response.stopReason !== 'stop')
        throw new Error('NARRATIVE_OUTPUT_INCOMPLETE');
      call.status = 'succeeded';
      call.elapsed_ms = Date.now() - started;
      persistCall(call);
      let parsed: unknown;
      try {
        parsed = JSON.parse(lastOutput);
      } catch {
        parsed = null;
      }
      const candidate = narrativeCandidateSchema.safeParse(parsed);
      const checked = candidate.success
        ? validateNarrative(candidate.data, unit, sampled.evidence)
        : undefined;
      problems = candidate.success
        ? checked!.errors
        : ['NARRATIVE_INVALID_STRUCTURE'];
      if (!problems.length && checked?.statements.length)
        return save({
          ...base,
          status: 'accepted',
          title: checked.titleAspects
            ? `${base.title}：${checked.titleAspects}`
            : base.title,
          statements: checked.statements,
          model_call_id: lastId,
        });
      if (!problems.length) problems = ['NARRATIVE_NO_SUPPORTED_STATEMENTS'];
      if (repaired) break;
      repaired = true;
      repairing = true;
    } catch (error) {
      if (call.status === 'succeeded') throw error;
      call.status = 'failed';
      call.elapsed_ms = Date.now() - started;
      if (call.http_status === null || call.http_status < 400)
        call.http_status = errorStatus(
          error instanceof Error ? error.message : '',
        );
      call.error_code = options.signal?.aborted
        ? 'RUN_CANCELLED'
        : call.http_status
          ? `NARRATIVE_MODEL_HTTP_${call.http_status}`
          : error instanceof Error &&
              /^(NARRATIVE_MODEL_TIMEOUT|NARRATIVE_OUTPUT_INCOMPLETE)$/.test(
                error.message,
              )
            ? error.message
            : 'NARRATIVE_MODEL_REQUEST_FAILED';
      persistCall(call);
      if (options.signal?.aborted) throw new Error('RUN_CANCELLED');
      if (call.http_status === 401 || call.http_status === 403)
        throw new Error('NARRATIVE_MODEL_AUTH_REJECTED');
      problems = [call.error_code];
      const retryable =
        call.error_code !== 'NARRATIVE_OUTPUT_INCOMPLETE' &&
        (call.http_status === null ||
          call.http_status === 408 ||
          call.http_status === 429 ||
          call.http_status >= 500);
      if (!retryable || retries >= 1)
        return save({
          ...base,
          status: 'failed',
          reasons: problems,
          model_call_id: lastId,
        });
      retries++;
      await (
        options.wait ??
        (async (ms, signal) => {
          await delay(ms, undefined, { signal });
        })
      )(1000, options.signal);
    }
  }
  return save({
    ...base,
    status: problems.some(
      (code) =>
        code.startsWith('NARRATIVE_MODEL_') ||
        code === 'NARRATIVE_REQUEST_BUDGET_EXHAUSTED',
    )
      ? 'failed'
      : 'needs_review',
    reasons: problems,
    model_call_id: lastId,
  });
}
export async function generatePendingNarratives(
  db: Database.Database,
  runId: string,
  options: {
    client: ModelClient;
    signal?: AbortSignal;
    timeoutMs?: number;
    onUnit?: (result: NarrativeResult) => void;
  },
) {
  const units = buildNarrativeUnits(db, runId);
  const complete = new Set(
    (
      db
        .prepare(
          "SELECT unit_key FROM narrative_units WHERE run_id=? AND status!='pending'",
        )
        .all(runId) as { unit_key: string }[]
    ).map((row) => row.unit_key),
  );
  const pending = units.filter((unit) => !complete.has(unit.unitKey));
  for (let offset = 0; offset < pending.length; offset += 3) {
    if (options.signal?.aborted) throw new Error('RUN_CANCELLED');
    const results = await Promise.allSettled(
      pending.slice(offset, offset + 3).map(async (unit) => {
        const result = await generateNarrativeUnit(db, unit, options);
        options.onUnit?.(result.result);
      }),
    );
    const failed = results.find((result) => result.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  }
  return narrativeProgress(db, runId);
}
