import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  narrativeCandidateSchema,
  narrativeResultSchema,
  type NarrativeResult,
} from '@reviewlens/contracts';
import { sha256 } from '../repositories/artifacts.js';
import { runById, runSummary } from '../repositories/analysis.js';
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
function parseNarrativeOutput(output: string) {
  let value: unknown;
  try {
    value = JSON.parse(output);
  } catch {
    return { details: ['请输出完整、可解析的 JSON 对象。'] };
  }
  const parsed = narrativeCandidateSchema.safeParse(value);
  if (parsed.success) return { candidate: parsed.data };
  return {
    details: parsed.error.issues
      .slice(0, 24)
      .map((issue) => `${issue.path.join('.') || '$'}: ${issue.message}`),
  };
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
    if (existing.status !== 'pending') {
      const result = narrativeResultSchema.parse(
        JSON.parse(existing.payload_json!),
      );
      if (
        result.status !== 'needs_review' ||
        !result.reasons.includes('NARRATIVE_INVALID_STRUCTURE')
      )
        return {
          result,
          reused: true,
        };
    }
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
    db.transaction(() => {
      db.prepare(
        'UPDATE narrative_units SET status=?,payload_json=? WHERE narrative_id=?',
      ).run(parsed.status, JSON.stringify(parsed), base.narrative_id);
      if (existing?.status === 'needs_review' && parsed.status === 'accepted') {
        const run = runById(db, unit.runId)!;
        if (run.status === 'completed_with_issues') {
          const summary = runSummary(db, run);
          if (
            !summary.failed_count &&
            !summary.needs_review_count &&
            !summary.narrative_issue_count
          )
            db.prepare(
              "UPDATE runs SET status='completed',updated_at=? WHERE run_id=?",
            ).run(new Date().toISOString(), unit.runId);
        }
      }
    }).immediate();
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
  if (existing?.status === 'needs_review' && requests >= 3)
    return {
      result: narrativeResultSchema.parse(JSON.parse(existing.payload_json!)),
      reused: true,
    };
  let retries = calls.filter((call) => call.status === 'failed').length;
  let previous = calls.findLast((call) => call.status === 'succeeded');
  let problems = ['NARRATIVE_REQUEST_BUDGET_EXHAUSTED'];
  let lastId = calls.at(-1)?.call_id ?? null;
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
  while (true) {
    if (options.signal?.aborted) throw new Error('RUN_CANCELLED');
    const output = previous && parseNarrativeOutput(previous.output_text);
    if (previous && output) {
      const checked =
        output.candidate &&
        validateNarrative(output.candidate, unit, sampled.evidence);
      problems = checked ? checked.errors : ['NARRATIVE_INVALID_STRUCTURE'];
      if (!problems.length && checked?.statements.length)
        return save({
          ...base,
          status: 'accepted',
          title: checked.titleAspects
            ? `${base.title}：${checked.titleAspects}`
            : base.title,
          statements: checked.statements,
          model_call_id: previous.call_id,
        });
      if (!problems.length) problems = ['NARRATIVE_NO_SUPPORTED_STATEMENTS'];
      if (previous.repair && !output.details) break;
    }
    if (requests >= 3) break;
    const input = previous
      ? JSON.stringify({
          original_input: sampled.input,
          previous_output: previous.output_text,
          validation_errors: problems,
          field_errors: output?.details,
          instruction:
            '按错误位置重做摘要。每个引用仅含 quadruple_id 和 quote，逐字复制同一条 evidence 的 ID 和原话。优先选取少量代表性引用，核实情感分类。只返回完整 JSON。',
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
      repair: Boolean(previous),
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
      previous = call;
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
      if (!retryable || retries >= 1 || requests >= 3)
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
