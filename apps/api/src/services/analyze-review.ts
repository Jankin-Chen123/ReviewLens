import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type {
  Api,
  AssistantMessage,
  Context,
  Model,
  ModelsSimpleStreamOptions,
} from '@earendil-works/pi-ai';
import {
  classificationCandidateSchema,
  extractionCandidateSchema,
  productExtractionInputSchema,
  type Classification,
  type Quadruple,
  type ExtractionVariant,
} from '@reviewlens/contracts';
import {
  opinionRepairVersion,
  opinionRepairSchema,
  type AnalysisResources,
} from './analysis-resources.js';
import {
  modelReviewInput,
  normalizeReviewText,
  type ReviewContext,
} from './review-context.js';
import { validateAtos } from './validate-atos.js';

import {
  applyGroundingDecision,
  groundingPayload,
  jevVersion,
  requestJev,
  type JevClient,
  type JevPayload,
} from './jev-decisions.js';

export type ModelClient = {
  model: Model<Api>;
  runtime: {
    completeSimple(
      model: Model<Api>,
      context: Context,
      options?: ModelsSimpleStreamOptions,
    ): Promise<AssistantMessage>;
  };
};
export type ModelCallRecord = {
  model_call_id: string;
  run_id: string;
  review_id: string;
  stage: 'classify' | 'extract' | 'verify';
  prompt_version: string;
  resources_hash: string;
  model: string;
  provider_id: string;
  attempt: number;
  request_hash: string;
  visible_request: { system: string; input: string };
  output_text: string;
  started_at: string;
  elapsed_ms: number;
  usage: { input: number; output: number; total_tokens: number } | null;
  status: 'started' | 'succeeded' | 'failed';
  error_code: string | null;
  http_status: number | null;
  estimated_cost: null;
};
export type ReviewAnalysis = {
  review_id: string;
  context_review_ids: string[];
  classification: Classification | null;
  quadruples: Quadruple[];
  raw_extractions: { model_call_id: string; output: unknown }[];
  status: 'accepted' | 'needs_review' | 'failed';
  reasons: string[];
  calls: ModelCallRecord[];
};

function redact(text: string) {
  for (const value of [
    process.env.LLM_API_KEY,
    process.env.EMBEDDING_API_KEY,
    process.env.TYPESAFE_API_KEY,
  ])
    if (value) text = text.split(value).join('[REDACTED]');
  return text;
}
function httpCode(errorText: string) {
  const match = errorText.match(
    /(?:^|\b(?:status|http)\s*[:=]?\s*)(400|401|402|403|408|409|422|429|5\d\d)\b/i,
  );
  return match ? Number(match[1]) : null;
}

export function decodeAnalysisJson(
  text: string,
  stage: 'classify' | 'extract',
): unknown {
  const trimmed = text.trim();
  const block = trimmed.match(/^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i);
  const parsed: unknown = JSON.parse(block?.[1] ?? trimmed);
  if (
    stage === 'extract' &&
    parsed !== null &&
    typeof parsed === 'object' &&
    'reason' in parsed &&
    parsed.reason === null
  )
    return { ...parsed, reason: '' };
  return parsed;
}

type DecodedOutput<T> = { value: T; id: string; promptVersion: string };

export async function analyzeReview(options: {
  runId: string;
  context: ReviewContext;
  resources: AnalysisResources;
  client: ModelClient;
  duplicateGroupId?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  recordCall?: (call: ModelCallRecord) => void;
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  previousCalls?: ModelCallRecord[];
  extractionVariant?: ExtractionVariant;
  jev?: JevClient;
  simulated?: boolean;
  archivedOpinions?: Quadruple[];
  previouslyRepaired?: ReadonlySet<string>;
}): Promise<ReviewAnalysis> {
  const { resources, client, signal } = options;
  const variant = options.extractionVariant ?? 'validated';
  const jev =
    variant === 'validated'
      ? (options.jev ?? (options.simulated ? undefined : requestJev))
      : undefined;
  const context: ReviewContext =
    variant === 'focus_only'
      ? {
          focus: options.context.focus,
          ancestors: [],
          warnings: ['EXPERIMENT_CONTEXT_DISABLED'],
        }
      : options.context;
  const result: ReviewAnalysis = {
    review_id: context.focus.review_id,
    context_review_ids: context.ancestors.map((review) => review.review_id),
    classification: null,
    quadruples: [],
    raw_extractions: [],
    status: 'failed',
    reasons: [],
    calls: [],
  };
  const previous = options.previousCalls ?? [];
  let requests = previous.length;
  let networkRetries = Math.min(
    2,
    previous.filter(
      (call) =>
        call.status === 'failed' &&
        call.error_code !== 'MODEL_OUTPUT_INCOMPLETE',
    ).length,
  );
  let corrections =
    variant !== 'validated' ||
    previous.some((call) => call.prompt_version.includes('+repair-v'))
      ? 1
      : 0;
  const wait =
    options.wait ??
    (async (ms, cancellation) => {
      await delay(ms, undefined, { signal: cancellation });
    });
  const publish = (record: ModelCallRecord) => {
    options.recordCall?.(record);
  };
  const request = async (
    stage: ModelCallRecord['stage'],
    system: string,
    input: string,
    version: string,
    decision?: JevPayload,
  ) => {
    // Conservative byte budget includes schema, taxonomy and any repair response. Never truncate focal text.
    if (
      !decision &&
      Buffer.byteLength(system + input, 'utf8') +
        client.model.maxTokens +
        1024 >
        client.model.contextWindow
    )
      throw new Error('INPUT_BUDGET_EXCEEDED');
    const limit =
      stage === 'verify' ? 6 : version === opinionRepairVersion ? 5 : 4;
    while (true) {
      if (signal?.aborted) throw new Error('RUN_CANCELLED');
      if (requests >= limit) throw new Error('COMMENT_CALL_BUDGET_EXCEEDED');
      requests++;
      const started = Date.now();
      const timeout = AbortSignal.timeout(options.timeoutMs ?? 90_000);
      const cancellation = signal
        ? AbortSignal.any([timeout, signal])
        : timeout;
      const call: ModelCallRecord = {
        model_call_id: randomUUID(),
        run_id: options.runId,
        review_id: context.focus.review_id,
        stage,
        prompt_version: version,
        resources_hash: resources.hash,
        model: decision?.model ?? client.model.id,
        provider_id: decision ? 'typesafe' : client.model.provider,
        attempt: requests,
        request_hash: createHash('sha256')
          .update(JSON.stringify({ system, input }))
          .digest('hex'),
        visible_request: { system, input },
        output_text: '',
        started_at: new Date(started).toISOString(),
        elapsed_ms: 0,
        usage: null,
        status: 'started',
        error_code: null,
        http_status: null,
        estimated_cost: null,
      };
      result.calls.push(call);
      publish(call);
      let retryAfterMs: number | undefined;
      try {
        const observe = (status: number, hint?: string) => {
          call.http_status = status;
          if (hint) {
            const seconds = Number(hint);
            retryAfterMs = Number.isFinite(seconds)
              ? Math.max(0, seconds * 1000)
              : Math.max(0, Date.parse(hint) - Date.now());
          }
        };
        if (decision && jev) {
          const response = await jev(decision, cancellation, observe);
          call.output_text = JSON.stringify(response.scores);
          call.usage = response.usage;
        } else {
          const response = await client.runtime.completeSimple(
            client.model,
            {
              systemPrompt: system,
              messages: [
                { role: 'user', content: input, timestamp: Date.now() },
              ],
            },
            {
              signal: cancellation,
              timeoutMs: options.timeoutMs ?? 90_000,
              maxRetries: 0,
              maxTokens: client.model.maxTokens,
              onResponse: (response) => {
                observe(response.status, response.headers['retry-after']);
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
              call.http_status = httpCode(response.errorMessage ?? '');
            throw new Error(
              cancellation.aborted
                ? signal?.aborted
                  ? 'RUN_CANCELLED'
                  : 'MODEL_TIMEOUT'
                : 'MODEL_REQUEST_FAILED',
            );
          }
          if (response.stopReason !== 'stop')
            throw new Error('MODEL_OUTPUT_INCOMPLETE');
        }
        if (cancellation.aborted)
          throw new Error(signal?.aborted ? 'RUN_CANCELLED' : 'MODEL_TIMEOUT');
        call.status = 'succeeded';
        call.elapsed_ms = Date.now() - started;
        publish(call);
        return { text: call.output_text, id: call.model_call_id };
      } catch (error) {
        if (call.http_status === null || call.http_status < 400)
          call.http_status = httpCode(
            error instanceof Error ? error.message : '',
          );
        const known = cancellation.aborted
          ? signal?.aborted
            ? 'RUN_CANCELLED'
            : 'MODEL_TIMEOUT'
          : error instanceof Error &&
              /^(RUN_CANCELLED|MODEL_TIMEOUT|MODEL_OUTPUT_INCOMPLETE|JEV_INVALID_RESPONSE|JEV_NOT_CONFIGURED)$/.test(
                error.message,
              )
            ? error.message
            : 'MODEL_REQUEST_FAILED';
        call.error_code =
          call.http_status && call.http_status >= 400
            ? `MODEL_HTTP_${call.http_status}`
            : known;
        call.status = 'failed';
        call.elapsed_ms = Date.now() - started;
        publish(call);
        const retryable =
          ![
            'MODEL_OUTPUT_INCOMPLETE',
            'JEV_INVALID_RESPONSE',
            'JEV_NOT_CONFIGURED',
          ].includes(known) &&
          !signal?.aborted &&
          (call.http_status === null ||
            call.http_status === 408 ||
            call.http_status === 429 ||
            call.http_status >= 500);
        if (!retryable || networkRetries >= 2 || requests >= limit)
          throw new Error(call.error_code);
        networkRetries++;
        const pause = Number.isFinite(retryAfterMs)
          ? retryAfterMs!
          : 500 * 2 ** networkRetries;
        if (pause > 60_000) throw new Error('MODEL_RETRY_AFTER_EXCEEDS_BUDGET');
        await wait(pause, signal);
      }
    }
  };
  const structured = async <T>(
    stage: 'classify' | 'extract',
    schema: z.ZodType<T>,
    validate?: (output: T, callId: string) => string[],
  ): Promise<DecodedOutput<T>> => {
    const version = stage === 'classify' ? 'classify-v3' : 'extract-v3';
    const system = `${resources.prompts[version]!}\nJSON Schema:\n${JSON.stringify(z.toJSONSchema(schema))}\nTaxonomy:\n${JSON.stringify(resources.taxonomy)}`;
    const originalInput = JSON.stringify(modelReviewInput(context));
    let input = originalInput;
    let currentSystem = system;
    let currentVersion = version;
    let beforeRepair: DecodedOutput<T> | undefined;
    while (true) {
      const output = await request(
        stage,
        currentSystem,
        input,
        currentVersion,
      ).catch((error: unknown) => {
        if (beforeRepair && !signal?.aborted) return null;
        throw error;
      });
      if (!output) return beforeRepair!;
      let parsed: unknown;
      let issues: string[];
      try {
        parsed = decodeAnalysisJson(output.text, stage);
        issues = [];
      } catch {
        issues = ['INVALID_JSON'];
      }
      const checked = schema.safeParse(parsed);
      if (!issues.length && !checked.success)
        issues = checked.error.issues.map(
          (issue) => `${issue.path.join('.')}: ${issue.code}`,
        );
      if (stage === 'extract')
        result.raw_extractions.push({
          model_call_id: output.id,
          output: parsed ?? output.text,
        });
      if (!issues.length && checked.success) {
        issues = validate?.(checked.data, output.id) ?? [];
        const decoded = {
          value: checked.data,
          id: output.id,
          promptVersion: currentVersion,
        };
        if (!issues.length || corrections >= 1 || requests >= 4) return decoded;
        beforeRepair = decoded;
      }
      if (beforeRepair && currentVersion !== version) return beforeRepair;
      if (corrections >= 1 || requests >= 4)
        throw new Error('MODEL_INVALID_STRUCTURE');
      corrections++;
      currentSystem = `${system}\n${resources.prompts['repair-v3']!}`;
      currentVersion = `${version}+repair-v3`;
      input = JSON.stringify({
        original_input: JSON.parse(originalInput),
        previous_output: output.text,
        reported_issues: issues,
      });
    }
  };
  // Preserve passing opinions and their extraction calls. Repair responses are
  // indexed within this batch, never against the complete review.
  const reviewPending = async (quads: Quadruple[], archived = false) => {
    const pending = quads.filter(
      (q) => q.status === 'needs_review' && !q.human_review,
    );
    if (!pending.length || variant !== 'validated') return;
    const toRepair = pending.filter(
      (q) =>
        !archived ||
        !(
          q.prompt_version === opinionRepairVersion ||
          options.previouslyRepaired?.has(q.quadruple_id)
        ),
    );
    const eligible = pending.filter((q) => !toRepair.includes(q));
    if (toRepair.length) {
      const version = opinionRepairVersion;
      const schema = opinionRepairSchema;
      const system = [
        resources.prompts['extract-v3'],
        resources.prompts['repair-v3'],
        '仅修改 previous_output 中的待复核项。每项返回一条四元组，带相同 repair_index。先核对原文，修正实际存在的问题。原文支持具体分类时保留该分类和引用，即使初检提示冲突；不要为了通过初检改成更宽的分类。',
        JSON.stringify(z.toJSONSchema(schema)),
        JSON.stringify(resources.taxonomy),
      ].join('\n');
      const input = JSON.stringify({
        original_input: modelReviewInput(context),
        previous_output: {
          quadruples: toRepair.map((q, repair_index) => ({
            repair_index,
            aspect: q.aspect,
            target: q.target,
            opinion: q.opinion,
            sentiment: q.sentiment,
            normalized_aspect: q.normalized_aspect,
            normalized_target: q.normalized_target,
            aspect_resolution: q.aspect_resolution,
            target_granularity: q.target_granularity,
            evidence: q.evidence,
          })),
        },
        reported_issues: toRepair.flatMap((q, i) =>
          q.review_reasons.map((r) => i + ':' + r),
        ),
      });
      const requestHash = createHash('sha256')
        .update(JSON.stringify({ system, input }))
        .digest('hex');
      const saved = previous.find(
        (c) =>
          c.stage === 'extract' &&
          c.request_hash === requestHash &&
          c.status === 'succeeded',
      );
      try {
        const answer = saved
          ? { id: saved.model_call_id, text: saved.output_text }
          : await request('extract', system, input, version);
        let raw: unknown = answer.text;
        try {
          raw = decodeAnalysisJson(answer.text, 'extract');
        } catch {
          /* Keep the unsuccessful correction for audit. */
        }
        result.raw_extractions.push({ model_call_id: answer.id, output: raw });
        const parsed = schema.safeParse(raw);
        const byIndex = new Map<number, Quadruple>();
        const duplicate = new Set<number>();
        for (const row of parsed.data?.quadruples ?? []) {
          const { repair_index, ...item } = row;
          const idx = repair_index ?? (toRepair.length === 1 ? 0 : -1);
          const original = toRepair[idx];
          if (!original) continue;
          if (byIndex.has(idx)) duplicate.add(idx);
          const fixed = validateAtos(item, context, resources, {
            runId: options.runId,
            modelCallId: answer.id,
            index: idx,
            promptVersion: version,
          });
          byIndex.set(idx, { ...fixed, quadruple_id: original.quadruple_id });
        }
        for (const [idx, orig] of toRepair.entries()) {
          const fixed = duplicate.has(idx) ? orig : (byIndex.get(idx) ?? orig);
          quads[quads.indexOf(orig)] = fixed;
          if (fixed.status === 'needs_review') eligible.push(fixed);
        }
      } catch (err) {
        if (signal?.aborted) throw err;
        result.reasons.push(
          err instanceof Error ? err.message : 'MODEL_REQUEST_FAILED',
        );
      }
    }
    if (jev && eligible.length) {
      const version = jevVersion + '-verify';
      const body = groundingPayload(context, eligible);
      try {
        const answer = await request(
          'verify',
          version,
          JSON.stringify(body),
          version,
          body,
        );
        const scores = JSON.parse(answer.text) as Record<string, number>;
        eligible.forEach((q, i) => {
          quads[quads.indexOf(q)] = applyGroundingDecision(
            q,
            scores['opinion_' + i]!,
            answer.id,
            scores['aspect_' + i],
          );
        });
      } catch (err) {
        if (signal?.aborted) throw err;
        result.reasons.push(
          err instanceof Error ? err.message : 'MODEL_REQUEST_FAILED',
        );
      }
    }
  };
  try {
    if (options.archivedOpinions) {
      result.quadruples = [...options.archivedOpinions];
      await reviewPending(result.quadruples, true);
      if (result.quadruples.some((q) => q.status === 'needs_review'))
        result.reasons.push('ATOS_REQUIRES_REVIEW');
      result.status = result.reasons.length ? 'needs_review' : 'accepted';
      return result;
    }
    if (context.focus.text.length > 8000)
      throw new Error('FOCAL_TEXT_TOO_LONG');
    if (!normalizeReviewText(context.focus.text)) {
      result.classification = {
        run_id: options.runId,
        review_id: context.focus.review_id,
        normalized_text: '',
        duplicate_group_id: options.duplicateGroupId ?? null,
        context_review_ids: context.ancestors.map((review) => review.review_id),
        warnings: context.warnings,
        is_effective: false,
        labels: ['invalid'],
        reason: '原文为空白，无可分析内容。',
        status: 'accepted',
        prompt_version: 'preprocess-v1',
        model_call_id: null,
      };
      result.status = 'accepted';
      return result;
    }
    const hasOpinionLabel = (
      value: z.infer<typeof classificationCandidateSchema>,
    ) =>
      value.labels.some((label) =>
        ['defect', 'request', 'experience'].includes(label),
      );
    const classified = await structured(
      'classify',
      classificationCandidateSchema,
      (value) =>
        value.is_effective === hasOpinionLabel(value)
          ? []
          : ['CLASSIFICATION_LABEL_CONFLICT'],
    );
    const opinionLabel = hasOpinionLabel(classified.value);
    const inconsistent = classified.value.is_effective !== opinionLabel;
    result.classification = {
      ...classified.value,
      run_id: options.runId,
      review_id: context.focus.review_id,
      normalized_text: normalizeReviewText(context.focus.text),
      duplicate_group_id: options.duplicateGroupId ?? null,
      context_review_ids: context.ancestors.map((review) => review.review_id),
      warnings: context.warnings,
      status: inconsistent ? 'needs_review' : 'accepted',
      prompt_version: classified.promptVersion,
      model_call_id: classified.id,
    };
    if (inconsistent) result.reasons.push('CLASSIFICATION_LABEL_CONFLICT');
    if (
      classified.value.is_effective ||
      (variant === 'validated' && opinionLabel)
    ) {
      const extracted = await structured(
        'extract',
        variant === 'validated'
          ? productExtractionInputSchema
          : extractionCandidateSchema,
        (value) =>
          value.quadruples.length
            ? []
            : ['CHECK_EMPTY_EXTRACTION_AFTER_EFFECTIVE_CLASSIFICATION'],
      );
      result.quadruples = extracted.value.quadruples.map((item, index) =>
        validateAtos(
          item,
          context,
          resources,
          {
            runId: options.runId,
            modelCallId: extracted.id,
            index,
            promptVersion: extracted.promptVersion,
          },
          variant === 'validated' ? 'model' : 'baseline',
        ),
      );
      await reviewPending(result.quadruples);
      if (!result.quadruples.length && variant !== 'validated')
        result.reasons.push('EFFECTIVE_WITHOUT_SUPPORTED_ATOS');
      if (result.quadruples.some((item) => item.status !== 'accepted'))
        result.reasons.push('ATOS_REQUIRES_REVIEW');
    }
    result.status = result.reasons.length ? 'needs_review' : 'accepted';
  } catch (error) {
    const code =
      error instanceof Error && /^[A-Z_0-9]+$/.test(error.message)
        ? error.message
        : 'ANALYSIS_FAILED';
    result.reasons.push(signal?.aborted ? 'RUN_CANCELLED' : code);
  }
  return result;
}
