import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import {
  SessionManager,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import {
  classificationCandidateSchema,
  extractionCandidateSchema,
  productExtractionInputSchema,
  type Review,
  analyticsParametersSchema,
  type AnalyticsParameters,
  type EmbeddingTemplate,
  type ExtractionVariant,
  extractionVariantSchema,
} from '@reviewlens/contracts';
import { createReviewSession } from '../agent/review-session.js';
import {
  getCapabilities,
  getLocalConfig,
  projectRoot,
} from '../config/environment.js';
import {
  datasetReviews,
  recordCall,
  runById,
  runSummary,
  saveReviewAnalysis,
  copyExtraction,
  type RunRow,
} from '../repositories/analysis.js';
import {
  analyzeReview,
  type ModelClient,
  type ModelCallRecord,
} from './analyze-review.js';
import {
  loadAnalysisResources,
  validationVersion,
} from './analysis-resources.js';
import { createTextModelRuntime } from './model-runtime.js';
import { buildReviewContext, duplicateGroups } from './review-context.js';
import { embedAcceptedQuadruples } from './embed-quadruples.js';
import { analyticsProgramHash, computeAnalytics } from './compute-analytics.js';
import { requestEmbeddings } from './embedding-client.js';
import {
  generatePendingNarratives,
  narrativeProgress,
} from './generate-narratives.js';
import { narrativeResources } from './narrative-evidence.js';

import { resolveProductTitle, runProductTitles } from './product-titles.js';
import { jevModel, jevVersion, requestJev } from './jev-decisions.js';

export class RunError extends Error {
  constructor(
    public code: string,
    public status: number,
  ) {
    super(code);
  }
}
const toolInput = z.strictObject({ run_id: z.string().min(1) });
type RunConfig = {
  validation_version?: string;
  decision_model?: string;
  decision_protocol?: string;
  extraction_variant?: ExtractionVariant;
  review_ids: string[];
  simulated: boolean;
  resources_hash: string;
  orchestration_hash: string;
  model: string;
  max_comment_calls: number;
  max_coordinator_calls: number;
  concurrency: number;
  batch_size: number;
  source_run_id?: string;
  embedding_template: EmbeddingTemplate;
  analytics_parameters: AnalyticsParameters;
};
export type RunClient = Awaited<ReturnType<typeof createTextModelRuntime>>;

export class RunManager {
  private active?: {
    runId: string;
    controller: AbortController;
    promise: Promise<void>;
  };
  constructor(
    private db: Database.Database,
    private options: {
      clientFactory?: () => Promise<RunClient>;
      simulated?: boolean;
      timeoutMs?: number;
      embeddingRequest?: typeof requestEmbeddings;
    } = {},
    private readonly onCompleted?: (runId: string) => void,
  ) {
    db.prepare(
      "UPDATE stage_batches SET status='interrupted', updated_at=? WHERE status='running'",
    ).run(new Date().toISOString());
    db.prepare(
      "UPDATE runs SET status='interrupted', error_code='PROCESS_RESTARTED', updated_at=? WHERE status IN ('queued','running')",
    ).run(new Date().toISOString());
  }
  private fingerprint(
    datasetId: string,
    scope: RunRow['scope'],
    resources = loadAnalysisResources(),
    variant: ExtractionVariant = 'validated',
  ) {
    const orchestration = readFileSync(
      join(
        projectRoot,
        scope === 'analysis'
          ? 'prompts/orchestrate-analysis-v1.md'
          : scope === 'clustering'
            ? 'prompts/orchestrate-clustering-v1.md'
            : 'prompts/orchestrate-v1.md',
      ),
      'utf8',
    );
    const decisionModel =
      variant === 'validated' && !this.options.simulated ? jevModel : undefined;
    const config = {
      scope,
      ...(decisionModel
        ? { decision_model: decisionModel, decision_protocol: jevVersion }
        : {}),
      analytics_program_hash:
        scope !== 'extraction' ? analyticsProgramHash() : null,
      embedding_config:
        scope !== 'extraction'
          ? ['BASE_URL', 'MODEL', 'API_KEY', 'DIMENSION', 'BATCH_SIZE'].map(
              (key) => process.env[`EMBEDDING_${key}`] ?? '',
            )
          : null,
      dataset_hash: (
        this.db
          .prepare('SELECT source_hash FROM datasets WHERE dataset_id=?')
          .get(datasetId) as { source_hash: string }
      ).source_hash,
      contract_hash: createHash('sha256')
        .update(
          JSON.stringify([
            z.toJSONSchema(classificationCandidateSchema),
            z.toJSONSchema(
              variant === 'validated'
                ? productExtractionInputSchema
                : extractionCandidateSchema,
            ),
          ]),
        )
        .digest('hex'),
      resources_hash: resources.hash,
      orchestration_hash: createHash('sha256')
        .update(orchestration)
        .digest('hex'),
      // Secret participates only in the local hash and is never returned or persisted as plaintext here.
      model_config: [
        'LLM_BASE_URL',
        'LLM_MODEL',
        'LLM_API_KEY',
        'LLM_CONTEXT_WINDOW',
        'LLM_MAX_OUTPUT_TOKENS',
      ].map((key) => process.env[key] ?? ''),
      ...(process.env.LLM_THINKING_FORMAT
        ? { thinking_format: process.env.LLM_THINKING_FORMAT }
        : {}),
      simulated: this.options.simulated ?? false,
      protocol: 'extraction-run-v1',
      ...(variant !== 'validated'
        ? { extraction_variant: variant, experiment_protocol: 'ab-v1' }
        : {}),
      max_comment_calls: decisionModel ? 5 : 4,
      max_coordinator_calls: 40,
      concurrency: 3,
      batch_policy: 'min12-ceil-selected-over30',
      ...(scope === 'analysis'
        ? {
            narrative_resources_hash: narrativeResources().hash,
            full_analysis_batch_policy: 'min12-ceil-selected-over12',
          }
        : {}),
    };
    return {
      hash: createHash('sha256').update(JSON.stringify(config)).digest('hex'),
      orchestration,
      resources,
      config,
    };
  }
  create(input: {
    dataset_id: string;
    review_ids?: string[];
    idempotency_key: string;
    scope?: 'extraction' | 'clustering' | 'analysis';
    source_run_id?: string;
    embedding_template?: EmbeddingTemplate;
    analytics_parameters?: AnalyticsParameters;
    extraction_variant?: ExtractionVariant;
  }) {
    const scope = input.scope ?? 'analysis';
    const variant = extractionVariantSchema.parse(
      input.extraction_variant ?? 'validated',
    );
    if (
      variant !== 'validated' &&
      (scope !== 'extraction' || input.source_run_id)
    )
      throw new RunError('EXPERIMENT_REQUIRES_EXTRACTION', 400);
    const parameters = analyticsParametersSchema.parse(
      input.analytics_parameters ?? {},
    );
    const template = input.embedding_template ?? 'atos-v1';
    const source = input.source_run_id
      ? runById(this.db, input.source_run_id)
      : undefined;
    if (
      source &&
      (JSON.parse(source.config_json) as RunConfig).extraction_variant &&
      (JSON.parse(source.config_json) as RunConfig).extraction_variant !==
        'validated'
    )
      throw new RunError('EXPERIMENT_SOURCE_NOT_REUSABLE', 409);
    if (
      input.source_run_id &&
      (!source ||
        source.dataset_id !== input.dataset_id ||
        !['completed', 'completed_with_issues'].includes(source.status) ||
        scope === 'extraction')
    )
      throw new RunError('INVALID_EXTRACTION_SOURCE', 409);
    const reviews = datasetReviews(this.db, input.dataset_id);
    if (!reviews.length) throw new RunError('DATASET_NOT_FOUND', 404);
    const selected =
      input.review_ids ??
      (source
        ? (JSON.parse(source.config_json) as RunConfig).review_ids
        : reviews.map((review) => review.review_id));
    if (
      !selected.length ||
      new Set(selected).size !== selected.length ||
      selected.some((id) => !reviews.some((review) => review.review_id === id))
    )
      throw new RunError('INVALID_REVIEW_SELECTION', 400);
    if (
      source &&
      selected.some(
        (id) =>
          !(JSON.parse(source.config_json) as RunConfig).review_ids.includes(
            id,
          ),
      )
    )
      throw new RunError('SOURCE_EXTRACTION_INCOMPLETE', 409);
    const requestHash = createHash('sha256')
      .update(
        JSON.stringify({
          dataset_id: input.dataset_id,
          review_ids: [...selected].sort(),
          scope,
          source_run_id: input.source_run_id ?? null,
          embedding_template: template,
          analytics_parameters: parameters,
          ...(variant !== 'validated' ? { extraction_variant: variant } : {}),
        }),
      )
      .digest('hex');
    const existing = this.db
      .prepare('SELECT * FROM runs WHERE idempotency_key = ?')
      .get(input.idempotency_key) as RunRow | undefined;
    if (existing) {
      if (existing.request_hash !== requestHash)
        throw new RunError('IDEMPOTENCY_CONFLICT', 409);
      return { run: runSummary(this.db, existing), reused: true };
    }
    if (this.active) throw new RunError('RUN_ALREADY_ACTIVE', 409);
    if (
      !this.options.clientFactory &&
      getCapabilities().llm.status !== 'unverified'
    )
      throw new RunError('LLM_CONFIGURATION_INVALID', 422);
    if (
      scope !== 'extraction' &&
      !this.options.embeddingRequest &&
      getCapabilities().embedding.status !== 'unverified'
    )
      throw new RunError('EMBEDDING_CONFIGURATION_INVALID', 422);
    const version = this.fingerprint(
      input.dataset_id,
      scope,
      undefined,
      variant,
    );
    if (
      !source &&
      version.config.decision_model &&
      !process.env.TYPESAFE_API_KEY?.trim()
    )
      throw new RunError('JEV_NOT_CONFIGURED', 422);
    const runId = randomUUID();
    const now = new Date().toISOString();
    const sourceConfig: RunConfig | undefined =
      source && JSON.parse(source.config_json);
    const config: RunConfig = {
      validation_version: sourceConfig
        ? sourceConfig.validation_version
        : validationVersion,
      decision_model: sourceConfig
        ? sourceConfig.decision_model
        : version.config.decision_model,
      decision_protocol: sourceConfig
        ? sourceConfig.decision_protocol
        : version.config.decision_protocol,
      extraction_variant: variant,
      review_ids: selected,
      simulated:
        (this.options.simulated ?? false) ||
        (source
          ? Boolean((JSON.parse(source.config_json) as RunConfig).simulated)
          : false),
      resources_hash: version.resources.hash,
      orchestration_hash: version.config.orchestration_hash,
      model: process.env.LLM_MODEL ?? 'simulated',
      max_comment_calls: version.config.max_comment_calls,
      max_coordinator_calls: 40,
      concurrency: 3,
      batch_size: Math.max(
        12,
        Math.ceil(selected.length / (scope === 'analysis' ? 12 : 30)),
      ),
      source_run_id: input.source_run_id,
      embedding_template: template,
      analytics_parameters: parameters,
    };
    this.db.transaction(() => {
      this.db
        .prepare(
          "INSERT INTO runs (run_id,dataset_id,scope,status,config_hash,config_json,idempotency_key,request_hash,created_at,updated_at) VALUES (?,?,?,'queued',?,?,?,?,?,?)",
        )
        .run(
          runId,
          input.dataset_id,
          scope,
          version.hash,
          JSON.stringify(config),
          input.idempotency_key,
          requestHash,
          now,
          now,
        );
      if (source) copyExtraction(this.db, source.run_id, runId, selected);
    })();
    this.event(runId, 'queue', 'run_created', {
      selected_count: selected.length,
      max_comment_calls: config.max_comment_calls,
      max_coordinator_calls: 40,
    });
    this.launch(runId);
    return {
      run: runSummary(this.db, runById(this.db, runId)!),
      reused: false,
    };
  }
  resume(runId: string) {
    const run = runById(this.db, runId);
    if (!run) throw new RunError('RUN_NOT_FOUND', 404);
    if (!['cancelled', 'interrupted', 'failed'].includes(run.status))
      throw new RunError('RUN_NOT_RESUMABLE', 409);
    if (this.active) throw new RunError('RUN_ALREADY_ACTIVE', 409);
    if (
      run.config_hash !==
      this.fingerprint(
        run.dataset_id,
        run.scope,
        undefined,
        (JSON.parse(run.config_json) as RunConfig).extraction_variant ??
          'validated',
      ).hash
    )
      throw new RunError('CHECKPOINT_CONFIG_CHANGED', 409);
    // The limit is per persisted business run, including resumed coordinator requests.
    const calls = this.coordinatorCallCount(runId);
    if (calls >= 40 && !this.canFinishSavedNarratives(run))
      throw new RunError('COORDINATOR_BUDGET_EXHAUSTED', 409);
    this.setStatus(runId, 'queued', null);
    this.event(runId, 'queue', 'run_resumed', {});
    this.launch(runId);
    return runSummary(this.db, runById(this.db, runId)!);
  }
  cancel(runId: string) {
    const run = runById(this.db, runId);
    if (!run) throw new RunError('RUN_NOT_FOUND', 404);
    if (!['queued', 'running'].includes(run.status))
      throw new RunError('RUN_NOT_ACTIVE', 409);
    this.setStatus(runId, 'cancelled', 'RUN_CANCELLED');
    this.event(runId, 'queue', 'run_cancelled', {});
    if (this.active?.runId === runId) this.active.controller.abort();
    return runSummary(this.db, runById(this.db, runId)!);
  }
  async idle() {
    await this.active?.promise;
  }
  async close() {
    this.active?.controller.abort();
    await this.active?.promise;
  }
  private launch(runId: string) {
    const controller = new AbortController();
    const promise = Promise.resolve()
      .then(() => this.execute(runId, controller.signal))
      .finally(() => {
        if (this.active?.runId === runId) this.active = undefined;
      });
    this.active = { runId, controller, promise };
  }
  private setStatus(
    runId: string,
    status: RunRow['status'],
    error: string | null,
  ) {
    this.db
      .prepare(
        'UPDATE runs SET status=?, error_code=?, updated_at=? WHERE run_id=?',
      )
      .run(status, error, new Date().toISOString(), runId);
  }
  private event(runId: string, stage: string, type: string, payload: unknown) {
    this.db
      .prepare(
        'INSERT INTO run_events (run_id,stage,type,created_at,payload_json) VALUES (?,?,?,?,?)',
      )
      .run(
        runId,
        stage,
        type,
        new Date().toISOString(),
        JSON.stringify(payload),
      );
  }
  private coordinatorCallCount(runId: string) {
    return (
      this.db
        .prepare(
          "SELECT COUNT(*) AS count FROM run_events WHERE run_id=? AND type='coordinator_request'",
        )
        .get(runId) as { count: number }
    ).count;
  }
  private canFinishSavedNarratives(run: RunRow) {
    if (run.scope !== 'analysis' || !run.settled) return false;
    // A successful narrative tool call already verified the upstream stages.
    const checkpoint = this.db
      .prepare(
        `
      SELECT 1 FROM run_events WHERE run_id=? AND type='tool_finished'
        AND json_extract(payload_json,'$.tool_name')='generate_narratives'
        AND json_extract(payload_json,'$.is_error')=0 LIMIT 1
    `,
      )
      .get(run.run_id);
    if (!checkpoint) return false;
    const summary = runSummary(this.db, run);
    return (
      Boolean(summary.analytics_id) &&
      summary.selected_count === summary.processed_count
    );
  }
  private finishRun(runId: string) {
    const summary = runSummary(this.db, runById(this.db, runId)!);
    this.setStatus(
      runId,
      summary.failed_count ||
        summary.needs_review_count ||
        summary.narrative_issue_count
        ? 'completed_with_issues'
        : 'completed',
      null,
    );
    this.event(runId, 'complete', 'run_finished', {
      processed_count: summary.processed_count,
    });
    this.onCompleted?.(runId);
  }
  private async execute(runId: string, signal: AbortSignal) {
    let session:
      Awaited<ReturnType<typeof createReviewSession>>['session'] | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = runById(this.db, runId)!;
    const config = JSON.parse(run.config_json) as RunConfig;
    const timeoutMs =
      this.options.timeoutMs ??
      Number(process.env.MODEL_REQUEST_TIMEOUT_MS || 90_000);
    let terminalError: string | null = null;
    try {
      if (signal.aborted) throw new Error('RUN_CANCELLED');
      this.setStatus(runId, 'running', null);
      const version = this.fingerprint(
        run.dataset_id,
        run.scope,
        undefined,
        config.extraction_variant ?? 'validated',
      );
      const client = await (
        this.options.clientFactory ?? createTextModelRuntime
      )();
      const generateNarratives = () =>
        generatePendingNarratives(this.db, runId, {
          client,
          signal,
          timeoutMs,
          onUnit: (result) =>
            this.event(runId, 'narrative', 'narrative_checkpoint', {
              narrative_id: result.narrative_id,
              scope: result.scope,
              status: result.status,
            }),
        });
      const finishFromCheckpoints = async () => {
        this.event(runId, 'narrative', 'narrative_recovery_started', {});
        const progress = await generateNarratives();
        if (signal.aborted) throw new Error('RUN_CANCELLED');
        if (progress.remaining_count) throw new Error('NARRATIVES_REQUIRED');
        this.finishRun(runId);
      };
      if (
        this.coordinatorCallCount(runId) >= 40 &&
        this.canFinishSavedNarratives(run)
      ) {
        await finishFromCheckpoints();
        return;
      }
      this.db.prepare('UPDATE runs SET settled=0 WHERE run_id=?').run(runId);
      const reviews = datasetReviews(this.db, run.dataset_id);
      const map = new Map(reviews.map((review) => [review.review_id, review]));
      let inspected = false;
      let preprocessed = false;
      let validated = false;
      let extracting = false;
      let groups = new Map<string, string>();
      let embedded:
        Awaited<ReturnType<typeof embedAcceptedQuadruples>> | undefined;
      let analytics: Awaited<ReturnType<typeof computeAnalytics>> | undefined;
      let projected = false;
      let narrating = false;
      let narrativesValidated = false;
      const processed = new Set(
        (
          this.db
            .prepare('SELECT review_id FROM review_analyses WHERE run_id=?')
            .all(runId) as { review_id: string }[]
        ).map((row) => row.review_id),
      );
      const pending = () =>
        config.review_ids.filter((id) => !processed.has(id));
      const productTitles = runProductTitles(this.db, runId);
      if (
        (config.extraction_variant ?? 'validated') === 'validated' &&
        pending().length
      ) {
        const dataset = this.db
          .prepare('SELECT source FROM datasets WHERE dataset_id=?')
          .get(run.dataset_id) as { source: string };
        const titles = new Set<string>();
        for (const id of pending()) {
          const context = buildReviewContext(map.get(id)!, map);
          for (const review of [context.focus, ...context.ancestors]) {
            const spec = review.metadata.purchase_spec;
            if (typeof spec === 'string' && spec.trim()) titles.add(spec);
            if (
              (dataset.source === 'jd' || review.metadata.page_sku || spec) &&
              review.target_hint
            )
              titles.add(review.target_hint);
          }
        }
        for (const title of titles) {
          if (productTitles.has(title)) continue;
          const fields = await resolveProductTitle(
            this.db,
            runId,
            title,
            client,
            version.resources.prompts['product-title-v1']!,
            signal,
            timeoutMs,
            config.simulated,
          );
          productTitles.set(title, fields);
          this.event(runId, 'preprocess', 'product_title_ready', {
            title,
            model: fields.model,
            parser_model: client.model.id,
          });
        }
      }
      const tool = (
        name: string,
        label: string,
        perform: () => Promise<unknown>,
      ): ToolDefinition => ({
        name,
        label,
        description: `${label}. Use only the associated run_id. Returns persisted counts and artifact references, never review bodies.`,
        parameters: z.toJSONSchema(toolInput) as ToolDefinition['parameters'],
        execute: async (_id, raw, toolSignal) => {
          if (toolInput.parse(raw).run_id !== runId)
            throw new Error('RUN_ID_MISMATCH');
          if (signal.aborted || toolSignal?.aborted)
            throw new Error('RUN_CANCELLED');
          if (terminalError) throw new Error(terminalError);
          let output: unknown;
          try {
            output = await perform();
          } catch (error) {
            if (
              [
                'embed_quadruples',
                'cluster_topics',
                'project_embeddings',
                'generate_narratives',
              ].includes(name) &&
              !(error instanceof Error && /_REQUIRED$/.test(error.message))
            ) {
              terminalError =
                error instanceof Error && /^[A-Z_0-9]+$/.test(error.message)
                  ? error.message
                  : 'ANALYTICS_STAGE_FAILED';
              throw new Error(terminalError);
            }
            throw error;
          }
          return {
            content: [{ type: 'text', text: JSON.stringify(output) }],
            details: { run_id: runId },
          };
        },
      });
      const tools = [
        tool('inspect_dataset', '检查数据集', async () => {
          inspected = true;
          return {
            ...runSummary(this.db, runById(this.db, runId)!),
            remaining_count: pending().length,
          };
        }),
        tool('preprocess_reviews', '预处理评论', async () => {
          if (!inspected) throw new Error('INSPECT_REQUIRED');
          groups = duplicateGroups(reviews);
          preprocessed = true;
          return {
            run_id: runId,
            selected_count: config.review_ids.length,
            duplicate_review_count: groups.size,
            remaining_count: pending().length,
          };
        }),
        tool('extract_atos', '分类及提取观点', async () => {
          if (!preprocessed) throw new Error('PREPROCESS_REQUIRED');
          if (extracting) throw new Error('BATCH_ALREADY_ACTIVE');
          extracting = true;
          const batch = pending().slice(0, config.batch_size);
          const batchId = randomUUID();
          const now = new Date().toISOString();
          this.db
            .prepare(
              "INSERT INTO stage_batches (batch_id,run_id,stage,config_hash,review_ids_json,status,created_at,updated_at) VALUES (?,?,'extract',?,?,'running',?,?)",
            )
            .run(
              batchId,
              runId,
              run.config_hash,
              JSON.stringify(batch),
              now,
              now,
            );
          this.event(runId, 'extract', 'batch_started', {
            batch_id: batchId,
            review_count: batch.length,
          });
          try {
            for (let offset = 0; offset < batch.length; offset += 3) {
              if (signal.aborted || terminalError) break;
              await Promise.all(
                batch.slice(offset, offset + 3).map(async (id) => {
                  const focus = map.get(id)!;
                  const result = await this.processReview(
                    runId,
                    focus,
                    map,
                    groups.get(id),
                    client,
                    version.resources,
                    productTitles,
                    signal,
                    timeoutMs,
                  );
                  if (signal.aborted) return;
                  saveReviewAnalysis(this.db, runId, result);
                  processed.add(id);
                  this.event(runId, 'extract', 'review_checkpoint', {
                    review_id: id,
                    status: result.status,
                    reasons: result.reasons,
                    processed_count: processed.size,
                    selected_count: config.review_ids.length,
                  });
                  if (
                    result.reasons.some((reason) =>
                      /^MODEL_HTTP_(401|403)$/.test(reason),
                    )
                  )
                    terminalError = 'MODEL_AUTH_REJECTED';
                }),
              );
            }
          } finally {
            extracting = false;
            const batchStatus = batch.every((id) => processed.has(id))
              ? 'completed'
              : signal.aborted
                ? 'interrupted'
                : 'failed';
            this.db
              .prepare(
                'UPDATE stage_batches SET status=?,updated_at=? WHERE batch_id=?',
              )
              .run(batchStatus, new Date().toISOString(), batchId);
            this.event(runId, 'extract', 'batch_checkpoint', {
              batch_id: batchId,
              status: batchStatus,
              completed_count: batch.filter((id) => processed.has(id)).length,
            });
          }
          if (terminalError) throw new Error(terminalError);
          return {
            ...runSummary(this.db, runById(this.db, runId)!),
            batch_id: batchId,
            remaining_count: pending().length,
          };
        }),
        tool('validate_atos', '核对提取检查点', async () => {
          if (!preprocessed || extracting || pending().length)
            throw new Error('EXTRACTION_INCOMPLETE');
          validated = true;
          this.event(runId, 'validate', 'checkpoints_validated', {
            processed_count: processed.size,
          });
          return runSummary(this.db, runById(this.db, runId)!);
        }),
      ];
      if (run.scope !== 'extraction')
        tools.push(
          tool('embed_quadruples', '向量化通过校验的观点', async () => {
            if (!validated) throw new Error('VALIDATION_REQUIRED');
            embedded = await embedAcceptedQuadruples(this.db, runId, {
              template: config.embedding_template,
              signal,
              request: this.options.embeddingRequest,
              onBatch: (batch) =>
                this.event(runId, 'embed', 'embedding_checkpoint', batch),
            });
            return {
              run_id: runId,
              embedding_batch_count: embedded.manifests.length,
              quadruple_count: embedded.input.quadruple_ids.length,
              dimension: embedded.input.dimension,
            };
          }),
          tool('cluster_topics', '高维聚类并计算展示投影', async () => {
            if (!embedded) throw new Error('EMBEDDINGS_REQUIRED');
            analytics = await computeAnalytics(
              this.db,
              embedded.input,
              config.analytics_parameters,
              signal,
            );
            this.event(runId, 'cluster', 'analytics_checkpoint', {
              analytics_id: analytics.analytics_id,
              ...analytics.result.metrics,
            });
            return {
              run_id: runId,
              analytics_id: analytics.analytics_id,
              clustering_status: analytics.result.clustering_status,
              ...analytics.result.metrics,
              warnings: analytics.result.warnings,
            };
          }),
          tool('project_embeddings', '登记PCA展示产物', async () => {
            if (!analytics) throw new Error('CLUSTER_ANALYSIS_REQUIRED');
            projected = true;
            return {
              run_id: runId,
              analytics_id: analytics.analytics_id,
              point_count: analytics.result.points.length,
              projection: analytics.result.projection,
            };
          }),
        );
      if (run.scope === 'analysis')
        tools.push(
          tool('generate_narratives', '整理洞察与本人证据画像', async () => {
            if (!projected || !analytics)
              throw new Error('PROJECTION_REQUIRED');
            if (narrating) throw new Error('NARRATIVE_BATCH_REQUIRED');
            narrating = true;
            try {
              return await generateNarratives();
            } finally {
              narrating = false;
            }
          }),
          tool('validate_narratives', '核对画像与洞察检查点', async () => {
            if (!projected || narrating) throw new Error('PROJECTION_REQUIRED');
            const progress = narrativeProgress(this.db, runId);
            if (progress.remaining_count)
              throw new Error('NARRATIVES_REQUIRED');
            narrativesValidated = true;
            return progress;
          }),
        );
      const manager = run.session_file
        ? SessionManager.open(
            run.session_file,
            join(getLocalConfig().dataDir, 'sessions'),
          )
        : SessionManager.create(
            projectRoot,
            join(getLocalConfig().dataDir, 'sessions'),
          );
      manager.appendCustomEntry('reviewlens_run', {
        run_id: runId,
        scope: run.scope,
        simulated: config.simulated,
        config_hash: run.config_hash,
      });
      const sessionFile = manager.getSessionFile();
      if (sessionFile)
        this.db
          .prepare('UPDATE runs SET session_file=? WHERE run_id=?')
          .run(sessionFile, runId);
      ({ session } = await createReviewSession({
        cwd: projectRoot,
        agentDir: join(getLocalConfig().dataDir, 'pi'),
        runId,
        modelRuntime: client.runtime,
        model: client.model,
        sessionManager: manager,
        businessTools: tools,
      }));
      const currentSession = session;
      let inFlightCall: { id: string; started: number } | undefined;
      const originalStream = session.agent.streamFunction;
      session.agent.streamFunction = async (model, context, streamOptions) => {
        const count = this.coordinatorCallCount(runId);
        if (signal.aborted) throw new Error('RUN_CANCELLED');
        if (terminalError) throw new Error(terminalError);
        if (count >= 40) {
          terminalError = 'COORDINATOR_BUDGET_EXHAUSTED';
          throw new Error(terminalError);
        }
        inFlightCall = { id: randomUUID(), started: Date.now() };
        this.event(runId, 'coordinate', 'coordinator_request', {
          request_index: count + 1,
          model: model.id,
        });
        timer = setTimeout(() => {
          terminalError = 'COORDINATOR_TIMEOUT';
          void currentSession.abort();
        }, timeoutMs);
        return originalStream(model, context, {
          ...streamOptions,
          maxRetries: 0,
          timeoutMs,
        });
      };
      session.subscribe((event) => {
        if (
          event.type === 'message_end' &&
          event.message.role === 'assistant'
        ) {
          if (timer) clearTimeout(timer);
          const message = event.message;
          this.event(runId, 'coordinate', 'coordinator_response', {
            stop_reason: message.stopReason,
            elapsed_ms: inFlightCall ? Date.now() - inFlightCall.started : null,
            usage: { input: message.usage.input, output: message.usage.output },
            estimated_cost: null,
          });
          if (message.stopReason === 'error')
            terminalError ??= 'COORDINATOR_REQUEST_FAILED';
        }
        if (event.type === 'tool_execution_start')
          this.event(runId, 'coordinate', 'tool_started', {
            tool_name: event.toolName,
          });
        if (event.type === 'tool_execution_end')
          this.event(runId, 'coordinate', 'tool_finished', {
            tool_name: event.toolName,
            is_error: event.isError,
          });
        if (event.type === 'agent_settled')
          this.db
            .prepare('UPDATE runs SET settled=1 WHERE run_id=?')
            .run(runId);
      });
      const abort = () => {
        void currentSession.abort();
      };
      signal.addEventListener('abort', abort, { once: true });
      try {
        if (signal.aborted) throw new Error('RUN_CANCELLED');
        await session.prompt(
          `${version.orchestration}\nrun_id=${JSON.stringify(runId)}\nResume using persisted checkpoints. Selected count=${config.review_ids.length}. Remaining=${pending().length}. Maximum total coordinator requests for this run=40; already used=${this.coordinatorCallCount(runId)}.`,
        );
        await session.waitForIdle();
      } finally {
        signal.removeEventListener('abort', abort);
      }
      const file = manager.getSessionFile();
      if (file)
        this.db
          .prepare('UPDATE runs SET session_file=? WHERE run_id=?')
          .run(file, runId);
      if (signal.aborted) throw new Error('RUN_CANCELLED');
      if (
        terminalError === 'COORDINATOR_BUDGET_EXHAUSTED' &&
        this.canFinishSavedNarratives(runById(this.db, runId)!)
      ) {
        await finishFromCheckpoints();
        return;
      }
      if (terminalError) throw new Error(terminalError);
      if (!validated || pending().length || !runById(this.db, runId)?.settled)
        throw new Error('AGENT_ENDED_BEFORE_ARTIFACTS');
      if (run.scope !== 'extraction' && (!projected || !analytics))
        throw new Error('AGENT_ENDED_BEFORE_ANALYTICS');
      if (run.scope === 'analysis' && !narrativesValidated)
        throw new Error('AGENT_ENDED_BEFORE_NARRATIVES');
      this.finishRun(runId);
    } catch (error) {
      const code = signal.aborted
        ? 'RUN_CANCELLED'
        : error instanceof Error && /^[A-Z_0-9]+$/.test(error.message)
          ? error.message
          : 'RUN_FAILED';
      if (runById(this.db, runId)?.status !== 'cancelled')
        this.setStatus(runId, signal.aborted ? 'interrupted' : 'failed', code);
      this.event(runId, 'complete', 'run_stopped', { error_code: code });
    } finally {
      if (timer) clearTimeout(timer);
      session?.dispose();
    }
  }
  private processReview(
    runId: string,
    focus: Review,
    map: Map<string, Review>,
    duplicateGroupId: string | undefined,
    client: ModelClient,
    resources: ReturnType<typeof loadAnalysisResources>,
    productTitles: ReturnType<typeof runProductTitles>,
    signal: AbortSignal,
    timeoutMs: number,
  ) {
    const previousCalls = (
      this.db
        .prepare(
          'SELECT payload_json FROM model_calls WHERE run_id=? AND review_id=?',
        )
        .all(runId, focus.review_id) as { payload_json: string }[]
    ).map((row) => JSON.parse(row.payload_json) as ModelCallRecord);
    const config = JSON.parse(
      runById(this.db, runId)!.config_json,
    ) as RunConfig;
    return analyzeReview({
      extractionVariant: config.extraction_variant,
      simulated: config.simulated,
      jev: config.decision_model ? requestJev : undefined,
      runId,
      context: { ...buildReviewContext(focus, map), productTitles },
      duplicateGroupId,
      client,
      resources,
      signal,
      timeoutMs,
      previousCalls,
      recordCall: (call: ModelCallRecord) => recordCall(this.db, call),
    });
  }
}
