import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  classificationSchema,
  embeddingManifestSchema,
  exportSummarySchema,
  narrativeResultSchema,
  quadrupleSchema,
  type ExportFile,
  type ExportSummary,
} from '@reviewlens/contracts';
import {
  datasetReviews,
  runById,
  runSummary,
} from '../repositories/analysis.js';
import {
  readArtifactBytes,
  sha256,
  writeBlobArtifact,
} from '../repositories/artifacts.js';
import { projectRoot } from '../config/environment.js';
import { analyticsView } from './analytics-view.js';
import {
  buildNarrativeUnits,
  narrativeBase,
  narrativeCounts,
  sampleNarrativeEvidence,
} from './narrative-evidence.js';
import { csvDocument, exportRedactor } from './export-privacy.js';
import { exportZip, maximumExportBytes } from './export-zip.js';

export class ExportError extends Error {
  constructor(
    public code: string,
    public status: number,
  ) {
    super(code);
  }
}
const privacy = 'pseudonymized_with_contact_redaction' as const;
const mimeTypes = {
  json: 'application/json',
  jsonl: 'application/x-ndjson',
  csv: 'text/csv; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  zip: 'application/zip',
};
function programVersion() {
  const files: string[] = [];
  const walk = (path: string) => {
    for (const item of readdirSync(join(projectRoot, path), {
      withFileTypes: true,
    }).sort((a, b) => a.name.localeCompare(b.name))) {
      const name = `${path}/${item.name}`;
      if (
        item.isDirectory() &&
        !['__pycache__', '.pytest_cache', '.ruff_cache'].includes(item.name)
      )
        walk(name);
      else if (item.isFile() && /\.(ts|tsx|py|md|sql|json)$/.test(item.name))
        files.push(name);
    }
  };
  for (const root of [
    'apps/api/src',
    'apps/web/src',
    'packages/contracts/src',
    'workers/analytics/src',
    'prompts',
    'db/migrations',
  ])
    walk(root);
  files.push('package-lock.json', 'workers/analytics/uv.lock');
  let gitCommit: string | null = null;
  let workingTreeChanges: boolean | null = null;
  try {
    gitCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: projectRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: 2000,
    }).trim();
    workingTreeChanges = !!execFileSync('git', ['status', '--porcelain'], {
      cwd: projectRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: 2000,
    }).trim();
  } catch {
    /* Source hash remains available outside Git. */
  }
  return {
    export_program_hash: sha256(
      JSON.stringify(
        files
          .sort()
          .map((path) => [path, sha256(readFileSync(join(projectRoot, path)))]),
      ),
    ),
    source_file_count: files.length,
    git_commit: gitCommit,
    working_tree_changes: workingTreeChanges,
    scope: 'current_export_program' as const,
  };
}
export function createRunExport(
  db: Database.Database,
  runId: string,
  input: { idempotency_key: string; include_csv: boolean },
  options: { write?: typeof writeBlobArtifact } = {},
) {
  const run = runById(db, runId);
  if (!run) throw new ExportError('RUN_NOT_FOUND', 404);
  const requestHash = sha256(
    JSON.stringify({
      run_id: runId,
      include_csv: input.include_csv,
      privacy,
      version: 'export-v1',
    }),
  );
  const existing = db
    .prepare(
      'SELECT request_hash,payload_json FROM exports WHERE idempotency_key=?',
    )
    .get(input.idempotency_key) as
    { request_hash: string; payload_json: string } | undefined;
  if (existing) {
    if (existing.request_hash !== requestHash)
      throw new ExportError('EXPORT_IDEMPOTENCY_CONFLICT', 409);
    const result = exportSummarySchema.parse(JSON.parse(existing.payload_json));
    for (const file of [...result.files, result.bundle]) {
      const bytes = readArtifactBytes(db, file.artifact_id);
      void bytes;
    }
    return { export: result, reused: true };
  }
  if (['queued', 'running'].includes(run.status))
    throw new ExportError('EXPORT_RUN_ACTIVE', 409);
  const createdPaths: string[] = [];
  const write = options.write ?? writeBlobArtifact;
  try {
    return db.transaction(() => {
      const config = JSON.parse(run.config_json) as {
        review_ids: string[];
        simulated: boolean;
        source_run_id?: string;
        model?: string;
        resources_hash?: string;
        orchestration_hash?: string;
        embedding_template?: string;
        analytics_parameters?: unknown;
      };
      const summary = runSummary(db, run);
      const allReviews = datasetReviews(db, run.dataset_id);
      const byId = new Map(
        allReviews.map((review) => [review.review_id, review]),
      );
      const selected = new Set(config.review_ids);
      const classes = (
        db
          .prepare(
            'SELECT payload_json FROM classifications WHERE run_id=? ORDER BY review_id',
          )
          .all(runId) as { payload_json: string }[]
      ).map((row) => classificationSchema.parse(JSON.parse(row.payload_json)));
      const quads = (
        db
          .prepare(
            'SELECT q.payload_json FROM quadruples q JOIN reviews r ON r.dataset_id=? AND r.review_id=q.review_id WHERE q.run_id=? ORDER BY r.rowid,q.quadruple_id',
          )
          .all(run.dataset_id, runId) as { payload_json: string }[]
      ).map((row) => quadrupleSchema.parse(JSON.parse(row.payload_json)));
      const analyses = db
        .prepare(
          'SELECT review_id,status,reasons_json,context_review_ids_json FROM review_analyses WHERE run_id=?',
        )
        .all(runId) as {
        review_id: string;
        status: string;
        reasons_json: string;
        context_review_ids_json: string;
      }[];
      if (
        classes.some((row) => !selected.has(row.review_id)) ||
        quads.some((row) => !selected.has(row.review_id))
      )
        throw new Error('EXPORT_EVIDENCE_OUTSIDE_SELECTION');
      const included = new Set([
        ...selected,
        ...analyses.flatMap(
          (row) => JSON.parse(row.context_review_ids_json) as string[],
        ),
        ...classes.flatMap((row) => row.context_review_ids),
        ...quads.flatMap((quad) => quad.context_review_ids),
        ...quads.flatMap((quad) =>
          quad.evidence.map((evidence) => evidence.review_id),
        ),
      ]);
      for (const id of included)
        if (!byId.has(id)) throw new Error('EXPORT_SOURCE_REVIEW_MISSING');
      const reviews = allReviews.filter((review) =>
        included.has(review.review_id),
      );
      const redact = exportRedactor(reviews);
      const reviewMap = new Map(
        reviews.map((review, index) => [
          review.review_id,
          `review-${String(index + 1).padStart(4, '0')}`,
        ]),
      );
      const userMap = new Map(
        [
          ...new Set(
            reviews.flatMap((review) =>
              review.user_id === null ? [] : [review.user_id],
            ),
          ),
        ].map((id, index) => [
          id,
          `user-${String(index + 1).padStart(4, '0')}`,
        ]),
      );
      const threadMap = new Map(
        [
          ...new Set(
            reviews.flatMap((review) =>
              review.thread_id === null ? [] : [review.thread_id],
            ),
          ),
        ].map((id, index) => [id, `thread-${index + 1}`]),
      );
      const quadMap = new Map(
        quads.map((quad, index) => [
          quad.quadruple_id,
          `opinion-${String(index + 1).padStart(5, '0')}`,
        ]),
      );
      const reviewId = (id: string) => {
        const value = reviewMap.get(id);
        if (!value) throw new Error('EXPORT_REVIEW_REFERENCE_MISSING');
        return value;
      };
      const userId = (id: string | null) =>
        id === null ? null : (userMap.get(id) ?? null);
      const quadId = (id: string) => {
        const value = quadMap.get(id);
        if (!value) throw new Error('EXPORT_QUADRUPLE_REFERENCE_MISSING');
        return value;
      };
      const specCitations = new Set(
        quads.flatMap((quad) =>
          quad.evidence.flatMap((e) =>
            e.source === 'review_metadata' &&
            e.path === 'metadata.purchase_spec'
              ? [e.review_id]
              : [],
          ),
        ),
      );
      const publishedReviews = reviews.map((review) => ({
        review_id: reviewId(review.review_id),
        user_id: userId(review.user_id),
        text: redact(review.text),
        target_hint:
          review.target_hint === null ? null : redact(review.target_hint),
        created_at: review.created_at,
        source_timestamp:
          typeof review.metadata.source_timestamp === 'string'
            ? redact(review.metadata.source_timestamp)
            : null,
        reply_to:
          review.reply_to && included.has(review.reply_to)
            ? reviewId(review.reply_to)
            : null,
        reply_to_unavailable:
          !!review.reply_to && !included.has(review.reply_to),
        thread_id:
          review.thread_id === null ? null : threadMap.get(review.thread_id)!,
        source_url: null,
        metadata:
          specCitations.has(review.review_id) &&
          typeof review.metadata.purchase_spec === 'string'
            ? { purchase_spec: redact(review.metadata.purchase_spec) }
            : {},
        record_role: selected.has(review.review_id)
          ? 'selected'
          : 'context_only',
      }));
      const texts = new Map(
        reviews.map((review) => [review.review_id, redact(review.text)]),
      );
      const publishedClasses = classes.map((row) => ({
        run_id: runId,
        review_id: reviewId(row.review_id),
        is_effective: row.is_effective,
        labels: row.labels,
        reason: redact(row.reason),
        normalized_text: redact(row.normalized_text),
        context_review_ids: row.context_review_ids.map(reviewId),
        warnings: row.warnings.map(redact),
        status: row.status,
        prompt_version: row.prompt_version,
      }));
      const publishedQuads = quads.map((quad) => ({
        quadruple_id: quadId(quad.quadruple_id),
        run_id: runId,
        review_id: reviewId(quad.review_id),
        aspect: quad.aspect === null ? null : redact(quad.aspect),
        target: quad.target === null ? null : redact(quad.target),
        opinion: redact(quad.opinion),
        sentiment: quad.sentiment,
        normalized_aspect:
          quad.normalized_aspect === null
            ? null
            : redact(quad.normalized_aspect),
        normalized_target:
          quad.normalized_target === null
            ? null
            : redact(quad.normalized_target),
        aspect_resolution: quad.aspect_resolution,
        target_granularity: quad.target_granularity,
        status: quad.status,
        review_reasons: quad.review_reasons.map(redact),
        ...(quad.human_review && {
          human_review: {
            confirmed_at: quad.human_review.confirmed_at,
            decision: quad.human_review.decision ?? 'accepted',
            previous_reasons: quad.human_review.previous_reasons.map(redact),
          },
        }),
        context_review_ids: quad.context_review_ids.map(reviewId),
        prompt_version: quad.prompt_version,
        evidence: quad.evidence.map((evidence) => {
          if (evidence.source === 'review_metadata')
            return {
              ...evidence,
              review_id: reviewId(evidence.review_id),
              value: redact(evidence.value),
            };
          const original = byId.get(evidence.review_id)!.text;
          const aligned =
            original.slice(evidence.start, evidence.end) === evidence.quote;
          if (!aligned && quad.status === 'accepted')
            throw new Error('EXPORT_EVIDENCE_ALIGNMENT_MISMATCH');
          return {
            ...evidence,
            review_id: reviewId(evidence.review_id),
            quote: aligned
              ? texts
                  .get(evidence.review_id)!
                  .slice(evidence.start, evidence.end)
              : redact(evidence.quote),
            alignment_status: aligned ? 'preserved' : 'source_mismatch',
          };
        }),
      }));
      const analytic = analyticsView(db, runId);
      const clusterMap = new Map(
        (analytic?.clusters ?? []).map((cluster, index) => [
          cluster.cluster_id,
          `topic-${index + 1}`,
        ]),
      );
      const publishedAnalytics = analytic
        ? {
            parameters: analytic.result.parameters,
            implementation: analytic.result.implementation,
            analysis_version: analytic.result.analysis_version,
            input_dimension: analytic.result.input_dimension,
            normalization: analytic.result.normalization,
            clustering_space: analytic.result.clustering_space,
            clustering_status: analytic.result.clustering_status,
            clustering_reason: analytic.result.clustering_reason,
            metrics: analytic.result.metrics,
            warnings: analytic.result.warnings,
            counts: analytic.total_counts,
            clusters: analytic.clusters.map((cluster) => ({
              ...cluster,
              cluster_id: clusterMap.get(cluster.cluster_id)!,
            })),
            aspect_sentiment: analytic.aspect_sentiment.map((row) => ({
              ...row,
              aspect: redact(row.aspect),
            })),
            target_sentiment: analytic.target_sentiment.map((row) => ({
              ...row,
              target: row.target === null ? null : redact(row.target),
            })),
          }
        : undefined;
      const publishedProjection = analytic
        ? {
            ...analytic.result.projection,
            points: analytic.points.map((point) => ({
              ...point,
              quadruple_id: quadId(point.quadruple_id),
              review_id: reviewId(point.review_id),
              user_id: userId(point.user_id),
              aspect: redact(point.aspect),
              target: point.target === null ? null : redact(point.target),
              opinion: redact(point.opinion),
              cluster_id:
                point.cluster_id === null
                  ? null
                  : clusterMap.get(point.cluster_id)!,
            })),
          }
        : undefined;
      const units = buildNarrativeUnits(db, runId);
      const unitMap = new Map(units.map((unit) => [unit.unitKey, unit]));
      const narratives = (
        db
          .prepare(
            "SELECT payload_json FROM narrative_units WHERE run_id=? AND status!='pending' ORDER BY scope,unit_key",
          )
          .all(runId) as { payload_json: string }[]
      ).map((row) => narrativeResultSchema.parse(JSON.parse(row.payload_json)));
      const publishedNarratives = narratives.map((record, index) => {
        const unit = unitMap.get(record.unit_key);
        if (
          !unit ||
          record.run_id !== runId ||
          unit.scope !== record.scope ||
          unit.userId !== record.user_id ||
          unit.reviewId !== record.review_id ||
          unit.clusterId !== record.cluster_id
        )
          throw new Error('EXPORT_NARRATIVE_SCOPE_MISMATCH');
        const base = narrativeBase(unit, record.provided_evidence_count);
        const provided = sampleNarrativeEvidence(unit).evidence;
        if (record.provided_evidence_count !== provided.length)
          throw new Error('EXPORT_NARRATIVE_SAMPLE_MISMATCH');
        const evidenceMap = new Map(
          provided.map((item) => [item.quad.quadruple_id, item]),
        );
        const id = `narrative-${index + 1}`;
        return {
          narrative_id: id,
          run_id: runId,
          scope: record.scope,
          user_id: userId(record.user_id),
          review_id:
            record.review_id === null ? null : reviewId(record.review_id),
          cluster_id:
            record.cluster_id === null
              ? null
              : clusterMap.get(record.cluster_id)!,
          status: record.status,
          reasons: record.reasons.map(redact),
          title: redact(record.title),
          review_count: base.review_count,
          time_range: base.time_range,
          unknown_time_review_count: base.unknown_time_review_count,
          evidence_level: base.evidence_level,
          scope_counts: base.scope_counts,
          available_evidence_count: base.available_evidence_count,
          provided_evidence_count: record.provided_evidence_count,
          sampling: base.sampling,
          prompt_version: record.prompt_version,
          created_at: record.created_at,
          statements: record.statements.map((statement, statementIndex) => {
            const supporting = new Map<string, (typeof provided)[number]>();
            const fragments = statement.fragments.map((fragment) => {
              const item = evidenceMap.get(fragment.quadruple_id);
              if (
                !item ||
                item.review.review_id !== fragment.review_id ||
                item.review.user_id !== fragment.user_id ||
                item.review.text.slice(fragment.start, fragment.end) !==
                  fragment.quote
              )
                throw new Error('EXPORT_NARRATIVE_EVIDENCE_MISMATCH');
              supporting.set(fragment.quadruple_id, item);
              return {
                ...fragment,
                quadruple_id: quadId(fragment.quadruple_id),
                review_id: reviewId(fragment.review_id),
                user_id: userId(fragment.user_id),
                quote: texts
                  .get(fragment.review_id)!
                  .slice(fragment.start, fragment.end),
              };
            });
            return {
              statement_id: `${id}-statement-${statementIndex + 1}`,
              kind: statement.kind,
              text: [
                ...new Set(fragments.map((fragment) => fragment.quote)),
              ].join('；'),
              evidence_quadruple_ids: [...supporting.keys()].map(quadId),
              fragments,
              support_counts: narrativeCounts([...supporting.values()]),
            };
          }),
        };
      });
      const batches = (
        db
          .prepare(
            'SELECT manifest_json FROM embedding_batches WHERE run_id=? ORDER BY batch_index',
          )
          .all(runId) as { manifest_json: string }[]
      ).map((row) =>
        embeddingManifestSchema.parse(JSON.parse(row.manifest_json)),
      );
      const covered = new Set(batches.flatMap((batch) => batch.quadruple_ids));
      const accepted = quads.filter((quad) => quad.status === 'accepted');
      const embeddingComplete =
        analytic !== null ||
        (accepted.length > 0 &&
          accepted.every((quad) => covered.has(quad.quadruple_id)));
      const stages = {
        extraction: {
          status:
            summary.processed_count === summary.selected_count
              ? 'completed'
              : summary.processed_count
                ? 'partial'
                : 'missing',
          processed_review_count: summary.processed_count,
          selected_review_count: summary.selected_count,
        },
        embedding: {
          status: embeddingComplete
            ? 'completed'
            : batches.length
              ? 'partial'
              : 'missing',
        },
        clustering: {
          status: analytic ? analytic.result.clustering_status : 'missing',
          reason: analytic?.result.clustering_reason ?? null,
        },
        projection: {
          status: analytic ? 'completed' : 'missing',
          reason: analytic?.result.projection.reason ?? null,
        },
        narratives: {
          status:
            narratives.length === 0
              ? 'missing'
              : narratives.length < units.length
                ? 'partial'
                : summary.narrative_issue_count
                  ? 'completed_with_issues'
                  : 'completed',
          processed_unit_count: narratives.length,
          expected_unit_count: units.length,
        },
      };
      const missingStages = Object.entries(stages)
        .filter(
          ([, stage]) =>
            stage.status === 'missing' || stage.status === 'partial',
        )
        .map(([name]) => name);
      const sourceHash = (
        db
          .prepare('SELECT source_hash FROM datasets WHERE dataset_id=?')
          .get(run.dataset_id) as { source_hash: string }
      ).source_hash;
      const textModels = new Set<string>(config.model ? [config.model] : []);
      const promptVersions = new Set([
        ...classes.map((row) => row.prompt_version),
        ...quads.map((row) => row.prompt_version),
        ...narratives.map((row) => row.prompt_version),
      ]);
      const analysisResourceHashes = new Set<string>();
      for (const callId of new Set([
        ...classes.flatMap((row) =>
          row.model_call_id ? [row.model_call_id] : [],
        ),
        ...quads.map((row) => row.model_call_id),
        ...quads.flatMap((row) =>
          row.judgment_call_id ? [row.judgment_call_id] : [],
        ),
      ])) {
        const call = db
          .prepare(
            "SELECT json_extract(payload_json,'$.model') AS model,json_extract(payload_json,'$.resources_hash') AS resources_hash FROM model_calls WHERE model_call_id=?",
          )
          .get(callId) as { model: string; resources_hash: string } | undefined;
        if (call) {
          textModels.add(call.model);
          if (call.resources_hash)
            analysisResourceHashes.add(call.resources_hash);
        }
      }
      const payload = {
        schema_version: '1.0.0',
        run_id: runId,
        reviews: publishedReviews,
        review_processing: config.review_ids.map((id) => {
          const analysis = analyses.find((row) => row.review_id === id);
          return {
            review_id: reviewId(id),
            status: analysis?.status ?? 'unprocessed',
            reasons: analysis
              ? (JSON.parse(analysis.reasons_json) as string[]).map(redact)
              : ['NOT_PROCESSED'],
          };
        }),
        classifications: publishedClasses,
        quadruples: publishedQuads,
        ...(publishedAnalytics
          ? { clusters: publishedAnalytics, projection: publishedProjection }
          : {}),
        ...(publishedNarratives.length
          ? {
              profiles: publishedNarratives.filter(
                (row) => row.scope === 'user' || row.scope === 'comment',
              ),
              insights: publishedNarratives.filter(
                (row) => row.scope === 'group' || row.scope === 'cluster',
              ),
            }
          : {}),
      };
      const exportId = randomUUID();
      const createdAt = new Date().toISOString();
      const pending: {
        name: string;
        content: Buffer;
        extension: keyof typeof mimeTypes;
      }[] = [];
      const json = (name: string, value: unknown) =>
        pending.push({
          name,
          content: Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf8'),
          extension: 'json',
        });
      const jsonl = (name: string, rows: unknown[]) =>
        pending.push({
          name,
          content: Buffer.from(
            rows.map((row) => JSON.stringify(row)).join('\n') +
              (rows.length ? '\n' : ''),
            'utf8',
          ),
          extension: 'jsonl',
        });
      json('results.json', payload);
      jsonl('reviews.jsonl', publishedReviews);
      if (classes.length) jsonl('classifications.jsonl', publishedClasses);
      if (analyses.length) jsonl('quadruples.jsonl', publishedQuads);
      if (publishedAnalytics) {
        json('clusters.json', publishedAnalytics);
        json('projection.json', publishedProjection);
      }
      if (publishedNarratives.length) {
        json('profiles.json', payload.profiles);
        json('insights.json', payload.insights);
      }
      if (input.include_csv) {
        pending.push({
          name: 'reviews.csv',
          extension: 'csv',
          content: csvDocument(
            ['review_id', 'user_id', 'record_role', 'created_at', 'text'],
            publishedReviews.map((row) => [
              row.review_id,
              row.user_id,
              row.record_role,
              row.created_at,
              row.text,
            ]),
          ),
        });
        if (analyses.length)
          pending.push({
            name: 'quadruples.csv',
            extension: 'csv',
            content: csvDocument(
              [
                'quadruple_id',
                'review_id',
                'aspect',
                'target',
                'opinion',
                'sentiment',
                'status',
              ],
              publishedQuads.map((row) => [
                row.quadruple_id,
                row.review_id,
                row.normalized_aspect,
                row.normalized_target,
                row.opinion,
                row.sentiment,
                row.status,
              ]),
            ),
          });
      }
      pending.push({
        name: 'summary.md',
        extension: 'md',
        content: Buffer.from(
          `# ReviewLens 分析摘要\n\n- 运行：${runId}\n- 输入：${summary.is_mock ? '合成评论' : '真实评论'}；推理：${summary.simulated ? '模拟响应' : '真实模型'}\n- 状态：${run.status}；范围：${run.scope}\n- 处理：${summary.processed_count}／${summary.selected_count} 条选取评论；通过证据校验 ${summary.accepted_quadruple_count}／${summary.quadruple_count} 条观点。\n- 评论复核／失败：${summary.needs_review_count}／${summary.failed_count}；画像或洞察复核／失败：${summary.narrative_issue_count}。\n- 聚类：${analytic ? analytic.result.clustering_status : '未完成'}；普通主题 ${analytic?.result.metrics.cluster_count ?? '未知'} 个。\n- 缺失或未完整的阶段：${missingStages.join('、') || '无'}。\n- 费用：未知。\n\n## 证据洞察\n\n${
            publishedNarratives
              .filter((row) => row.scope === 'group' || row.scope === 'cluster')
              .map(
                (row) =>
                  `### ${row.title.replaceAll(/[\r\n]/g, ' ')}\n\n状态：${row.status}；提供证据 ${row.provided_evidence_count}／${row.available_evidence_count} 条。\n\n${row.statements.map((statement) => `- ${statement.kind}：${statement.text.replaceAll(/[\r\n]/g, ' ')}（观点：${statement.evidence_quadruple_ids.join('、')}）`).join('\n')}`,
              )
              .join('\n\n') || '尚无已保存的群体或主题洞察。'
          }\n\n## 范围与限制\n\n本文件基于该次选取范围；合成输入不是正式评测。引用检查不证明语义正确，二维投影不证明观点相同，引用覆盖不等于问题发生率。\n\n已重编码评论／用户／主题标识并遮盖常见邮箱、手机号码、身份证号、HTTP链接及本机已配置密钥；遮盖保持UTF-16证据位置。自由文本可能仍含姓名、地址等间接标识，分享前需人工检查。原始元数据、来源链接、模型请求／响应、会话、向量原文件和人工标准答案不在此包中。\n`,
          'utf8',
        ),
      });
      if (
        pending.reduce((sum, file) => sum + file.content.length, 0) >
        maximumExportBytes
      )
        throw new ExportError('EXPORT_TOO_LARGE', 413);
      const protect = (content: Buffer) => {
        for (const secret of [
          process.env.LLM_API_KEY,
          process.env.EMBEDDING_API_KEY,
          process.env.TYPESAFE_API_KEY,
          process.env.LLM_BASE_URL,
          process.env.EMBEDDING_BASE_URL,
        ])
          if (secret && content.includes(Buffer.from(secret, 'utf8')))
            throw new ExportError('EXPORT_SENSITIVE_OUTPUT', 409);
      };
      const files: ExportFile[] = [];
      db.prepare(
        'INSERT INTO exports(export_id,run_id,idempotency_key,request_hash,created_at,payload_json) VALUES(?,?,?,?,?,?)',
      ).run(
        exportId,
        runId,
        input.idempotency_key,
        requestHash,
        createdAt,
        '{}',
      );
      const publish = (file: {
        name: string;
        content: Buffer;
        extension: keyof typeof mimeTypes;
      }) => {
        protect(file.content);
        const artifact = write(db, 'export_file', file.content, file.extension);
        createdPaths.push(artifact.path);
        db.prepare(
          'INSERT INTO export_files(export_id,artifact_id,filename,mime_type) VALUES(?,?,?,?)',
        ).run(
          exportId,
          artifact.artifact_id,
          file.name,
          mimeTypes[file.extension],
        );
        return {
          artifact_id: artifact.artifact_id,
          filename: file.name,
          mime_type: mimeTypes[file.extension],
          sha256: artifact.sha256,
          byte_size: artifact.byte_size,
        };
      };
      for (const file of pending) files.push(publish(file));
      const manifest = {
        schema_version: '1.0.0',
        export_version: 'export-v1',
        export_id: exportId,
        created_at: createdAt,
        run_id: runId,
        source_run_id: config.source_run_id ?? null,
        status: run.status,
        scope: run.scope,
        is_mock: summary.is_mock,
        simulated: summary.simulated,
        extraction_variant: summary.extraction_variant,
        prediction_policy:
          'validation_processed_records_with_status; raw baseline audit excluded',
        source_dataset_hash: sourceHash,
        exported_reviews_hash: sha256(
          Buffer.from(JSON.stringify(publishedReviews), 'utf8'),
        ),
        program: programVersion(),
        privacy: {
          mode: privacy,
          offset_unit: 'utf16_code_units',
          offsets_preserved: true,
          source_metadata_included: false,
          source_urls_included: false,
          manual_review_required: true,
        },
        coverage: {
          dataset_review_count: summary.dataset_review_count,
          selected_review_count: summary.selected_count,
          processed_review_count: summary.processed_count,
          context_only_review_count: reviews.length - selected.size,
          accepted_review_count: summary.accepted_count,
          needs_review_count: summary.needs_review_count,
          failed_review_count: summary.failed_count,
          effective_review_count: summary.effective_review_count,
          quadruple_count: summary.quadruple_count,
          accepted_quadruple_count: summary.accepted_quadruple_count,
        },
        stages,
        missing_stages: missingStages,
        models: {
          text: [...textModels].sort(),
          embedding: batches.map((batch) => ({
            model: batch.model,
            reported_model: batch.reported_model,
            reported_version: batch.reported_version,
            dimension: batch.dimension,
            template_version: batch.template_version,
            source_input_hash: batch.input_hash,
            source_vector_hash: batch.file_hash,
            quadruple_ids: batch.quadruple_ids.map(quadId),
          })),
        },
        prompt_versions: [...promptVersions].sort(),
        source_resource_hashes: [...analysisResourceHashes].sort(),
        run_resources_hash: config.resources_hash ?? null,
        orchestration_hash: config.orchestration_hash ?? null,
        analytics_parameters:
          analytic?.result.parameters ?? config.analytics_parameters ?? null,
        analytics_parameters_executed: !!analytic,
        request_counts: {
          extraction: summary.model_call_count,
          narrative: summary.narrative_call_count,
          coordinator: (
            db
              .prepare(
                "SELECT COUNT(*) n FROM run_events WHERE run_id=? AND type='coordinator_request'",
              )
              .get(runId) as { n: number }
          ).n,
        },
        estimated_cost: null,
        files,
        excluded: [
          'model_calls',
          'narrative_calls',
          'pi_sessions',
          'raw_metadata',
          'raw_embedding_vectors',
          'annotations',
          'evaluation_gold_answers',
        ],
        limitations: [
          'Free text may retain names, addresses or indirect identifiers. Review before sharing.',
          'Source hashes describe original local artifacts; redacted files have their own hashes.',
          'Program fingerprint identifies the current exporter; source-run commit was not recorded.',
        ],
      };
      const manifestFile = {
        name: 'manifest.json',
        extension: 'json' as const,
        content: Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8'),
      };
      protect(manifestFile.content);
      files.push(publish(manifestFile));
      pending.push(manifestFile);
      const zip = exportZip(
        pending.map((file) => ({ name: file.name, content: file.content })),
      );
      const bundle = publish({
        name: 'reviewlens-export.zip',
        content: zip,
        extension: 'zip',
      });
      const result: ExportSummary = exportSummarySchema.parse({
        export_id: exportId,
        run_id: runId,
        created_at: createdAt,
        privacy,
        missing_stages: missingStages,
        files,
        bundle,
      });
      db.prepare('UPDATE exports SET payload_json=? WHERE export_id=?').run(
        JSON.stringify(result),
        exportId,
      );
      return { export: result, reused: false };
    })();
  } catch (error) {
    for (const path of createdPaths)
      try {
        // Node 24 on Windows may silently retain emoji paths with rmSync(force).
        unlinkSync(path);
      } catch {
        /* Unregistered files remain private after a filesystem failure. */
      }
    if (error instanceof Error && error.message === 'EXPORT_TOO_LARGE')
      throw new ExportError('EXPORT_TOO_LARGE', 413);
    throw error;
  }
}
