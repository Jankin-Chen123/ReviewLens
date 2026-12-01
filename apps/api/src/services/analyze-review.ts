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
  type QuadrupleCandidate,
  type ExtractionVariant,
} from '@reviewlens/contracts';
import type { AnalysisResources } from './analysis-resources.js';
import {
  modelReviewInput,
  normalizeReviewText,
  type ReviewContext,
} from './review-context.js';
import { validateAtos } from './validate-atos.js';

import {
  applyGroundingDecision,
  classificationPayload,
  classifyWithProbabilities,
  groundingPayload,
  jevVersion,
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
}): Promise<ReviewAnalysis> {
  const { resources, client, signal } = options;
  const variant = options.extractionVariant ?? 'validated';
  const jev = variant === 'validated' ? options.jev : undefined;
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
    const limit = jev && stage === 'verify' ? 5 : 4;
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
  const decisionRequest = async (
    stage: 'classify' | 'verify',
    body: JevPayload,
  ) => {
    const version = jevVersion + '-' + stage;
    const response = await request(
      stage,
      version,
      JSON.stringify(body),
      version,
      body,
    );
    return {
      scores: JSON.parse(response.text) as Record<string, number>,
      id: response.id,
      promptVersion: version,
    };
  };
  const structured = async <T>(
    stage: 'classify' | 'extract',
    schema: z.ZodType<T>,
    validate?: (output: T, callId: string) => string[],
  ): Promise<DecodedOutput<T> & { beforeRepair?: DecodedOutput<T> }> => {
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
        if (!issues.length || corrections >= 1 || requests >= 4)
          return { ...decoded, beforeRepair };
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
  try {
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
    const labelAnswer = jev
      ? await decisionRequest('classify', classificationPayload(context))
      : undefined;
    const labels = labelAnswer && classifyWithProbabilities(labelAnswer.scores);
    const classified =
      labels && labelAnswer
        ? {
            value: labels,
            id: labelAnswer.id,
            promptVersion: labelAnswer.promptVersion,
          }
        : await structured(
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
        (value, callId) =>
          value.quadruples.length
            ? value.quadruples.flatMap((item, index) =>
                validateAtos(
                  item,
                  context,
                  resources,
                  {
                    runId: options.runId,
                    modelCallId: callId,
                    index,
                  },
                  variant === 'validated' ? 'model' : 'baseline',
                )
                  .review_reasons.filter(
                    (reason) =>
                      !jev ||
                      ![
                        'OPINION_NOT_IN_FOCUS_EVIDENCE',
                        'SENTIMENT_NOT_IN_FOCUS_EVIDENCE',
                      ].includes(reason),
                  )
                  .map((reason) => `${index}:${reason}`),
              )
            : ['CHECK_EMPTY_EXTRACTION_AFTER_EFFECTIVE_CLASSIFICATION'],
      );
      const resolve = (
        item: QuadrupleCandidate,
        index: number,
        source: DecodedOutput<unknown>,
      ) =>
        validateAtos(
          item,
          context,
          resources,
          {
            runId: options.runId,
            modelCallId: source.id,
            index,
            promptVersion: source.promptVersion,
          },
          variant === 'validated' ? 'model' : 'baseline',
        );
      const earlier = extracted.beforeRepair;
      if (earlier && !extracted.value.quadruples.length) {
        result.quadruples = earlier.value.quadruples.map((item, index) =>
          resolve(item, index, earlier),
        );
      } else {
        const key = (quad: Quadruple) =>
          JSON.stringify([
            quad.normalized_aspect ?? quad.aspect,
            quad.normalized_target ?? quad.target,
            quad.opinion,
          ]);
        const retained =
          earlier?.value.quadruples.filter(
            (item, index) =>
              resolve(item, index, earlier).status === 'accepted',
          ) ?? [];
        const seen = new Set<string>();
        for (const source of [
          ...(earlier ? [{ ...earlier, value: { quadruples: retained } }] : []),
          extracted,
        ]) {
          for (const item of source.value.quadruples) {
            const quad = resolve(item, result.quadruples.length, source);
            const tuple = key(quad);
            if (earlier && seen.has(tuple)) continue;
            seen.add(tuple);
            result.quadruples.push(quad);
            if (result.quadruples.length === 20) break;
          }
          if (result.quadruples.length === 20) break;
        }
      }
      if (jev && result.quadruples.length) {
        // Only publish candidates after the whole typed response has passed validation.
        const candidates = result.quadruples;
        result.quadruples = [];
        const judgment = await decisionRequest(
          'verify',
          groundingPayload(context, candidates),
        );
        result.quadruples = candidates.map((quad, index) =>
          applyGroundingDecision(
            quad,
            judgment.scores['opinion_' + index]!,
            judgment.id,
          ),
        );
      }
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
