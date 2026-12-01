import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import {
  analyticsParametersSchema,
  classificationSchema,
  exportResponseSchema,
  quadrupleSchema,
  reviewSchema,
} from '@reviewlens/contracts';
import { openDatabase } from '../repositories/database.js';
import { saveReviewAnalysis } from '../repositories/analysis.js';
import {
  readArtifact,
  readArtifactBytes,
  sha256,
  writeArtifact,
  writeBlobArtifact,
} from '../repositories/artifacts.js';
import { registerExportRoutes } from '../routes/exports.js';
import { createRunExport } from './export-run.js';
import {
  buildNarrativeUnits,
  narrativeBase,
  sampleNarrativeEvidence,
  validateNarrative,
} from './narrative-evidence.js';
import { embedAcceptedQuadruples } from './embed-quadruples.js';
import { computeAnalytics } from './compute-analytics.js';
import { workerEnvironment } from './analytics-worker.js';
import { csvDocument, exportRedactor } from './export-privacy.js';
import { exportZip } from './export-zip.js';

afterEach(() => vi.unstubAllEnvs());
const input = { idempotency_key: 'offline-export', include_csv: true };
function fixture(processed = true) {
  const directory = mkdtempSync(join(tmpdir(), 'ReviewLens 导出📱 '));
  vi.stubEnv('REVIEWLENS_DATA_DIR', directory);
  vi.stubEnv('LLM_API_KEY', 'sk-simulated-secret-export-012345');
  vi.stubEnv('LLM_BASE_URL', 'https://simulated-private.invalid/v1');
  vi.stubEnv('EMBEDDING_BASE_URL', 'https://simulated-embedding.invalid/v1');
  vi.stubEnv('EMBEDDING_MODEL', 'simulated-embedding');
  vi.stubEnv('EMBEDDING_API_KEY', 'sk-simulated-embedding-export-6789');
  const db = openDatabase(join(directory, 'test.sqlite'));
  const now = new Date().toISOString();
  db.prepare(
    'INSERT INTO datasets(dataset_id,name,source,is_mock,source_hash,import_policy,created_at) VALUES(?,?,?,?,?,?,?)',
  ).run(
    'd',
    'SIMULATED export fixture',
    'mock',
    1,
    sha256('original input'),
    'strict',
    now,
  );
  db.prepare(
    "INSERT INTO runs(run_id,dataset_id,scope,status,config_hash,config_json,idempotency_key,request_hash,created_at,updated_at) VALUES('r','d','analysis',?,'hash',?,'run-key','hash',?,?)",
  ).run(
    processed ? 'completed' : 'cancelled',
    JSON.stringify({
      review_ids: ['original-child'],
      simulated: true,
      model: 'simulated-text',
    }),
    now,
    now,
  );
  const parent = reviewSchema.parse({
    review_id: 'original-parent',
    user_id: 'original-speaker-parent',
    text: '=SUM(1,2)\n"模拟父评论"',
    thread_id: 'original-thread',
  });
  const text =
    '📱电池耐用，邮箱 demo@example.com，电话13812345678；sk-simulated-secret-export-012345';
  const review = reviewSchema.parse({
    review_id: 'original-child',
    user_id: 'original-speaker-child',
    text,
    reply_to: parent.review_id,
    thread_id: parent.thread_id,
    source_url: 'https://source.invalid/user/private',
    metadata: { private: 'DO_NOT_EXPORT_METADATA', gold: 'DO_NOT_EXPORT_GOLD' },
  });
  for (const item of [parent, review])
    db.prepare(
      'INSERT INTO reviews(dataset_id,review_id,payload_json) VALUES(?,?,?)',
    ).run('d', item.review_id, JSON.stringify(item));
  const quad = quadrupleSchema.parse({
    quadruple_id: 'original-quad',
    run_id: 'r',
    review_id: review.review_id,
    aspect: '电池',
    target: null,
    opinion: '电池耐用',
    sentiment: 'positive',
    normalized_aspect: '续航',
    normalized_target: null,
    aspect_resolution: 'explicit',
    target_granularity: 'unknown',
    evidence: [
      {
        field: 'opinion',
        source: 'review_text',
        review_id: review.review_id,
        quote: text,
        start: 0,
        end: text.length,
      },
    ],
    context_review_ids: [parent.review_id],
    status: 'accepted',
    review_reasons: [],
    prompt_version: 'simulated-v1',
    model_call_id: 'DO_NOT_EXPORT_CALL',
  });
  if (processed)
    saveReviewAnalysis(db, 'r', {
      review_id: review.review_id,
      context_review_ids: [parent.review_id],
      classification: classificationSchema.parse({
        run_id: 'r',
        review_id: review.review_id,
        is_effective: true,
        labels: ['experience'],
        reason: 'SIMULATED',
        normalized_text: text,
        duplicate_group_id: null,
        context_review_ids: [parent.review_id],
        warnings: [],
        status: 'accepted',
        prompt_version: 'simulated-v1',
        model_call_id: null,
      }),
      quadruples: [quad],
      raw_extractions: [{ private: 'DO_NOT_EXPORT_AUDIT' }],
      status: 'accepted',
      reasons: [],
      calls: [],
    });
  return {
    db,
    directory,
    review,
    quad,
    close: () => {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
async function complete(f: ReturnType<typeof fixture>) {
  const embedded = await embedAcceptedQuadruples(f.db, 'r', {
    template: 'atos-v1',
    request: async (texts) => ({
      vectors: texts.map(() => [3, 4]),
      dimension: 2,
      reportedModel: 'simulated-embedding',
      reportedVersion: 'simulated-v1',
    }),
  });
  await computeAnalytics(
    f.db,
    embedded.input,
    analyticsParametersSchema.parse({}),
  );
  for (const unit of buildNarrativeUnits(f.db, 'r')) {
    const sampled = sampleNarrativeEvidence(unit);
    const base = narrativeBase(unit, sampled.evidence.length);
    const validated = validateNarrative(
      {
        focus_aspects: ['续航'],
        statements: [
          {
            kind: 'satisfaction',
            fragments: [
              { quadruple_id: f.quad.quadruple_id, quote: f.review.text },
            ],
          },
        ],
      },
      unit,
      sampled.evidence,
    );
    expect(validated.errors).toEqual([]);
    const payload = {
      ...base,
      status: 'accepted',
      title: validated.titleAspects,
      statements: validated.statements,
    };
    f.db
      .prepare(
        'INSERT INTO narrative_units(narrative_id,run_id,unit_key,scope,user_id,review_id,cluster_id,config_hash,input_json,status,payload_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        base.narrative_id,
        'r',
        unit.unitKey,
        unit.scope,
        unit.userId,
        unit.reviewId,
        unit.clusterId,
        'hash',
        JSON.stringify(sampled.input),
        'accepted',
        JSON.stringify(payload),
      );
  }
}
function exportedJson(
  f: ReturnType<typeof fixture>,
  name: string,
  result: ReturnType<typeof createRunExport>,
) {
  return readArtifact(
    f.db,
    result.export.files.find((file) => file.filename === name)!.artifact_id,
  ).data as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
}

it('SIMULATED input: complete export preserves mapped evidence/UTF-16 and truthful skipped clustering; Python independently verifies ZIP, hashes and CSV', async () => {
  const f = fixture();
  try {
    await complete(f);
    const result = createRunExport(f.db, 'r', input);
    expect(result.export.missing_stages).toEqual([]);
    const payload = exportedJson(f, 'results.json', result);
    const child = payload.reviews.find(
      (row: { record_role: string }) => row.record_role === 'selected',
    );
    const parent = payload.reviews.find(
      (row: { record_role: string }) => row.record_role === 'context_only',
    );
    expect(child.reply_to).toBe(parent.review_id);
    expect(child.user_id).not.toBe(parent.user_id);
    expect(child.text.length).toBe(f.review.text.length);
    const quad = payload.quadruples[0];
    expect(quad.evidence[0].quote).toBe(
      child.text.slice(quad.evidence[0].start, quad.evidence[0].end),
    );
    expect(quad.review_id).toBe(child.review_id);
    expect(quad.context_review_ids).toEqual([parent.review_id]);
    expect(payload.projection.points[0].quadruple_id).toBe(quad.quadruple_id);
    expect(payload.profiles[0].user_id).toBe(child.user_id);
    const fragment = payload.profiles[0].statements[0].fragments[0];
    expect(fragment.quote).toBe(child.text.slice(fragment.start, fragment.end));
    expect(payload.insights[0].scope_counts.review_count).toBe(1);
    const manifest = exportedJson(f, 'manifest.json', result);
    expect(manifest).toMatchObject({
      is_mock: true,
      simulated: true,
      estimated_cost: null,
      stages: { clustering: { status: 'skipped' } },
      coverage: { selected_review_count: 1, context_only_review_count: 1 },
    });
    for (const file of result.export.files) {
      const bytes = readArtifactBytes(f.db, file.artifact_id).content;
      expect(sha256(bytes)).toBe(file.sha256);
      const text = bytes.toString('utf8');
      for (const secret of [
        'demo@example.com',
        '13812345678',
        process.env.LLM_API_KEY!,
        process.env.LLM_BASE_URL!,
        'original-child',
        'original-speaker',
        'DO_NOT_EXPORT',
      ])
        expect(text).not.toContain(secret);
    }
    const zipPath = join(f.directory, 'independent.zip');
    writeFileSync(
      zipPath,
      readArtifactBytes(f.db, result.export.bundle.artifact_id).content,
    );
    // Independent library reads every entry, validates CRC, hashes and Unicode CSV.
    const python = `import csv,hashlib,io,json,sys,zipfile\nwith zipfile.ZipFile(sys.argv[1]) as z:\n assert z.testzip() is None\n m=json.loads(z.read('manifest.json'))\n assert set(z.namelist())=={f['filename'] for f in m['files']}|{'manifest.json'}\n for f in m['files']:\n  b=z.read(f['filename']);assert len(b)==f['byte_size'];assert hashlib.sha256(b).hexdigest()==f['sha256']\n rows=list(csv.DictReader(io.StringIO(z.read('reviews.csv').decode('utf-8-sig'),newline='')))\n assert rows[0]['text'].startswith(\"'=SUM(1,2)\\n\\\"\")\n assert rows[1]['text'].startswith('📱电池耐用')\n print(json.dumps({'entries':len(z.namelist()),'csv_rows':len(rows)}))`;
    const checked = JSON.parse(
      execFileSync('python', ['-c', python, zipPath], {
        encoding: 'utf8',
        env: workerEnvironment(),
        windowsHide: true,
      }),
    );
    expect(checked).toEqual({
      entries: result.export.files.length,
      csv_rows: 2,
    });
    expect(createRunExport(f.db, 'r', input)).toEqual({
      ...result,
      reused: true,
    });
    expect(() =>
      createRunExport(f.db, 'r', { ...input, include_csv: false }),
    ).toThrow('EXPORT_IDEMPOTENCY_CONFLICT');
  } finally {
    f.close();
  }
});

it('SIMULATED cancelled input: partial snapshot lists missing stages and omits fabricated outputs', () => {
  const f = fixture(false);
  try {
    const result = createRunExport(f.db, 'r', { ...input, include_csv: false });
    expect(result.export.missing_stages).toEqual([
      'extraction',
      'embedding',
      'clustering',
      'projection',
      'narratives',
    ]);
    expect(result.export.files.map((file) => file.filename)).toEqual([
      'results.json',
      'reviews.jsonl',
      'summary.md',
      'manifest.json',
    ]);
    expect(
      exportedJson(f, 'results.json', result).review_processing[0].status,
    ).toBe('unprocessed');
    expect(
      exportedJson(f, 'manifest.json', result).coverage.processed_review_count,
    ).toBe(0);
    f.db.prepare("UPDATE runs SET status='running' WHERE run_id='r'").run();
    expect(() =>
      createRunExport(f.db, 'r', { ...input, idempotency_key: 'active' }),
    ).toThrow('EXPORT_RUN_ACTIVE');
  } finally {
    f.close();
  }
});

it('SIMULATED storage failure: rolls back all registrations and cleans completed files before retry', () => {
  const f = fixture();
  let writes = 0;
  try {
    expect(() =>
      createRunExport(f.db, 'r', input, {
        write: (...args) => {
          if (++writes === 3) throw new Error('SIMULATED_DISK_FAILURE');
          return writeBlobArtifact(...args);
        },
      }),
    ).toThrow('SIMULATED_DISK_FAILURE');
    for (const table of ['exports', 'export_files', 'artifacts'])
      expect(f.db.prepare(`SELECT COUNT(*) n FROM ${table}`).get()).toEqual({
        n: 0,
      });
    expect(readdirSync(join(f.directory, 'artifacts'))).toEqual([]);
    expect(createRunExport(f.db, 'r', input).reused).toBe(false);
  } finally {
    f.close();
  }
});

it('download boundaries: denies private artifacts/paths and corrupt, missing or junction-escaped files without regeneration', async () => {
  const f = fixture();
  const app = Fastify();
  registerExportRoutes(app, f.db);
  const outside = mkdtempSync(join(tmpdir(), 'ReviewLens external '));
  try {
    const privateFile = writeArtifact(f.db, 'embedding_private', {
      secret: 'LOCAL_ONLY',
    });
    expect(
      (await app.inject(`/api/artifacts/${privateFile.artifact_id}`))
        .statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/runs/r/exports',
          payload: { ...input, path: '../outside' },
        })
      ).statusCode,
    ).toBe(400);
    const response = await app.inject({
      method: 'POST',
      url: '/api/runs/r/exports',
      payload: input,
    });
    expect(response.statusCode).toBe(201);
    const summary = exportResponseSchema.parse(response.json().data).export;
    expect(
      (await app.inject('/api/runs/r/exports')).json().data.items[0].export_id,
    ).toBe(summary.export_id);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/runs/r/exports',
          payload: input,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/runs/r/exports',
          payload: { ...input, include_csv: false },
        })
      ).statusCode,
    ).toBe(409);
    const file = summary.files[0]!;
    const url = `/api/artifacts/${file.artifact_id}`;
    const original = readArtifactBytes(f.db, file.artifact_id);
    const content = original.content;
    const download = await app.inject(url);
    expect(download.rawPayload).toEqual(content);
    expect(download.headers['content-disposition']).toBe(
      'attachment; filename="results.json"',
    );
    expect(download.headers['x-content-type-options']).toBe('nosniff');
    expect((await app.inject(`${url}?path=../../.env`)).statusCode).toBe(400);
    writeFileSync(original.path, Buffer.alloc(content.length, 65));
    expect((await app.inject(url)).statusCode).toBe(409);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/runs/r/exports',
          payload: input,
        })
      ).statusCode,
    ).toBe(409);
    expect(readFileSync(original.path)).toEqual(
      Buffer.alloc(content.length, 65),
    );
    writeFileSync(original.path, content);
    f.db
      .prepare('UPDATE artifacts SET relative_path=? WHERE artifact_id=?')
      .run('../outside.json', file.artifact_id);
    expect((await app.inject(url)).statusCode).toBe(409);
    writeFileSync(join(outside, 'file.json'), content);
    symlinkSync(
      outside,
      join(f.directory, 'escape'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    f.db
      .prepare('UPDATE artifacts SET relative_path=? WHERE artifact_id=?')
      .run('escape/file.json', file.artifact_id);
    expect((await app.inject(url)).statusCode).toBe(409);
    f.db
      .prepare('UPDATE artifacts SET relative_path=? WHERE artifact_id=?')
      .run('artifacts/missing.json', file.artifact_id);
    expect((await app.inject(url)).statusCode).toBe(409);
    expect(
      (await app.inject('/api/runs/r/exports')).json().data.items,
    ).toHaveLength(1);
  } finally {
    await app.close();
    f.close();
    rmSync(outside, { recursive: true, force: true });
  }
});

it('privacy/CSV/ZIP boundaries: UTF-16 masking, formula escaping, round-trip quotes, safe fixed names', () => {
  const review = reviewSchema.parse({
    review_id: 'private-id',
    text: '📱 demo@example.com 13812345678 110101199001011234 https://example.invalid/p',
  });
  const masked = exportRedactor([review])(review.text);
  expect(masked.length).toBe(review.text.length);
  expect(masked.startsWith('📱 ')).toBe(true);
  expect(masked).not.toMatch(/example|13812345678|110101199001011234/);
  const csv = csvDocument(
    ['value'],
    [['=1+1'], [' \t@SUM(A1)'], ['\rcontrol'], ['中文,"引号"\n换行']],
  );
  const python = `import csv,io,json,sys\nr=list(csv.reader(io.StringIO(sys.stdin.buffer.read().decode('utf-8').lstrip('\\ufeff'),newline='')))\nprint(json.dumps(r,ensure_ascii=True))`;
  const rows = JSON.parse(
    execFileSync('python', ['-c', python], {
      input: csv,
      encoding: 'utf8',
      env: workerEnvironment(),
      windowsHide: true,
    }),
  );
  expect(rows).toEqual([
    ['value'],
    ["'=1+1"],
    ["' \t@SUM(A1)"],
    ["'\rcontrol"],
    ['中文,"引号"\n换行'],
  ]);
  expect(() =>
    exportZip([{ name: '../escape.json', content: Buffer.from('x') }]),
  ).toThrow('INVALID_EXPORT_ZIP_NAME');
});

it('invalid stored evidence: accepted mismatch blocks publication; rejected mismatch remains explicitly unaligned', () => {
  const f = fixture();
  try {
    const altered = {
      ...f.quad,
      evidence: f.quad.evidence.map((e) => ({
        ...e,
        quote: 'SIMULATED wrong span',
      })),
    };
    const update = (value: unknown, status: string) =>
      f.db
        .prepare(
          "UPDATE quadruples SET status=?,payload_json=? WHERE quadruple_id='original-quad'",
        )
        .run(status, JSON.stringify(value));
    update(altered, 'accepted');
    expect(() => createRunExport(f.db, 'r', input)).toThrow(
      'EXPORT_EVIDENCE_ALIGNMENT_MISMATCH',
    );
    expect(f.db.prepare('SELECT COUNT(*) n FROM exports').get()).toEqual({
      n: 0,
    });
    const humanReview = {
      confirmed_at: '2026-12-01T08:00:00.000Z',
      decision: 'rejected',
      previous_reasons: ['EVIDENCE_QUOTE_MISSING'],
    };
    update(
      { ...altered, status: 'rejected', human_review: humanReview },
      'rejected',
    );
    const result = createRunExport(f.db, 'r', input);
    expect(
      exportedJson(f, 'results.json', result).quadruples[0].human_review,
    ).toEqual(humanReview);
    expect(
      exportedJson(f, 'results.json', result).quadruples[0].evidence[0]
        .alignment_status,
    ).toBe('source_mismatch');
  } finally {
    f.close();
  }
});
