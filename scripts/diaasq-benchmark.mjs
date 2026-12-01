import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { matchTestOpinions } from '../apps/api/dist/services/test-opinion-matching.js';
import { extractionCandidateSchema } from '../packages/contracts/dist/index.js';

const sha256 = (content) => createHash('sha256').update(content).digest('hex');
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const writeJson = (path, value) =>
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
const compact = (text) => text?.replace(/\s+/gu, '') || null;
const polarity = new Map([
  ['pos', 'positive'],
  ['neg', 'negative'],
  ['neu', 'neutral'],
]);
const sourceHash =
  'c18a6df946adee8d801c1f01ee293ccfea7366526e1e5e6596689824dc3f88f5';
const seed = 'reviewlens-diaasq-published-reference-v1';
const completed = new Set(['completed', 'completed_with_issues']);

function prepare(sourcePath, candidatePath, outputPath, inputPath) {
  const source = readFileSync(sourcePath, 'utf8');
  assert.equal(
    sha256(source),
    sourceHash,
    'Expected the official Chinese validation file',
  );
  const candidate = readFileSync(candidatePath, 'utf8');
  const candidates = readJson(candidatePath).reviews;
  const byId = new Map(candidates.map((row) => [row.review_id, row]));
  assert.equal(byId.size, candidates.length);
  const reference = new Map();
  const unsupported = new Set();
  const matched = new Set();
  let unassigned = 0;
  for (const dialogue of JSON.parse(source)) {
    const prefix = `diaasq-zh-valid-${dialogue.doc_id}`;
    const reviewId = (index) => `${prefix}-u${index}`;
    if (!byId.has(reviewId(0))) continue;
    const tokens = [];
    for (const [index, text] of dialogue.sentences.entries()) {
      const row = byId.get(reviewId(index));
      assert.equal(
        row?.text,
        text,
        'Candidate text differs from published text',
      );
      const parent = dialogue.replies[index];
      assert.equal(row.reply_to, parent === -1 ? null : reviewId(parent));
      assert.equal(row.user_id, `${prefix}-s${dialogue.speakers[index]}`);
      assert.equal(row.thread_id, prefix);
      matched.add(row.review_id);
      tokens.push(
        ...text
          .trim()
          .split(/\s+/u)
          .map((token) => ({ token, index })),
      );
    }
    assert.deepEqual(
      tokens.map(({ index }) => index),
      dialogue.sentence_ids,
    );
    const term = (start, end, label) => {
      if (start === -1 && end === -1) {
        assert.equal(compact(typeof label === 'string' ? label : ''), null);
        return null;
      }
      assert(
        start >= 0 && end > start && end <= tokens.length,
        'Invalid published span',
      );
      const span = tokens.slice(start, end);
      const text = span.map(({ token }) => token).join('');
      assert.equal(
        text,
        compact(label),
        'Published label differs from token span',
      );
      return text;
    };
    for (const [
      ts,
      te,
      as,
      ae,
      os,
      oe,
      sentiment,
      target,
      aspect,
      opinion,
    ] of dialogue.triplets) {
      if (os === -1) {
        unassigned++;
        continue;
      }
      const id = reviewId(tokens[os].index);
      const label = polarity.get(sentiment);
      if (!label || tokens[oe - 1].index !== tokens[os].index) {
        unsupported.add(id);
        continue;
      }
      const answer = {
        target: term(ts, te, target),
        aspect: term(as, ae, aspect),
        opinion: term(os, oe, opinion),
        sentiment: label,
      };
      const opinions = reference.get(id) ?? [];
      opinions.push(answer);
      reference.set(id, opinions);
    }
  }
  assert.equal(
    matched.size,
    byId.size,
    'Expected complete published dialogues',
  );
  const pool = [...reference.keys()].filter((id) => !unsupported.has(id));
  const ranked = pool.map((id) => ({ id, hash: sha256(`${seed}:${id}`) }));
  ranked.sort((a, b) => a.hash.localeCompare(b.hash));
  const ids = ranked.slice(0, 200).map(({ id }) => id);
  assert.equal(ids.length, 200, 'Insufficient eligible focal utterances');
  const units = ids.map((review_id) => ({
    review_id,
    quadruples: reference.get(review_id),
  }));
  const value = {
    protocol: 'diaasq-zh-focus-published-v1',
    source:
      'https://github.com/unikcc/DiaASQ/blob/master/data/dataset/jsons_zh/valid.json',
    source_sha256: sourceHash,
    input_sha256: sha256(candidate),
    seed,
    candidate_rows: byId.size,
    excluded_unsupported_focal_rows: unsupported.size,
    unassigned_published_quadruples: unassigned,
    eligible_focal_rows: pool.length,
    selected_dialogues: new Set(ids.map((id) => byId.get(id).thread_id)).size,
    units,
  };
  assert(
    !existsSync(outputPath) && !existsSync(inputPath),
    'Use new manifest paths',
  );
  writeJson(outputPath, value);
  writeJson(inputPath, {
    protocol: value.protocol,
    input_sha256: value.input_sha256,
    review_ids: ids,
  });
  console.log(
    JSON.stringify({
      selected: ids.length,
      eligible: pool.length,
      gold: units.reduce((n, u) => n + u.quadruples.length, 0),
      dialogues: value.selected_dialogues,
    }),
  );
}

function score(goldPath, dbPath, runId, outputPath) {
  const gold = readJson(goldPath);
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const run = db
      .prepare(
        'SELECT n.*,d.source_hash FROM runs n JOIN datasets d ON d.dataset_id=n.dataset_id WHERE n.run_id=?',
      )
      .get(runId);
    assert(run && completed.has(run.status), 'Expected a completed run');
    const config = JSON.parse(run.config_json);
    assert.equal(
      config.simulated,
      false,
      'External benchmark requires live predictions',
    );
    assert.equal(
      run.source_hash,
      gold.input_sha256,
      'Run dataset differs from benchmark',
    );
    assert.deepEqual(
      [...config.review_ids].sort(),
      gold.units.map((u) => u.review_id).sort(),
    );
    const variant = config.extraction_variant ?? 'validated';
    const rows = db
      .prepare(
        'SELECT review_id,status,raw_extractions_json FROM review_analyses WHERE run_id=?',
      )
      .all(runId);
    const byId = new Map(rows.map((row) => [row.review_id, row]));
    const accepted = db
      .prepare(
        "SELECT review_id,payload_json FROM quadruples WHERE run_id=? AND status='accepted' ORDER BY quadruple_id",
      )
      .all(runId);
    const output = gold.units.map(({ review_id, quadruples }) => {
      const row = byId.get(review_id);
      const raw = extractionCandidateSchema.safeParse(
        JSON.parse(row?.raw_extractions_json ?? '[]').at(-1)?.output,
      );
      const predicted =
        variant === 'validated'
          ? row?.status === 'accepted'
            ? accepted
                .filter((item) => item.review_id === review_id)
                .map((item) => JSON.parse(item.payload_json))
            : []
          : raw.success
            ? raw.data.quadruples
            : [];
      return {
        review_id,
        status: row?.status ?? 'unprocessed',
        ...matchTestOpinions(quadruples, predicted, 'diaasq-compact-v1'),
      };
    });
    const { tp, fp, fn } = output.reduce(
      (sum, row) => ({
        tp: sum.tp + row.tp,
        fp: sum.fp + row.fp,
        fn: sum.fn + row.fn,
      }),
      { tp: 0, fp: 0, fn: 0 },
    );
    const result = {
      protocol: gold.protocol,
      reference_sha256: sha256(readFileSync(goldPath)),
      scorer_sha256: sha256(readFileSync(new URL(import.meta.url))),
      run_id: runId,
      config_hash: run.config_hash,
      variant,
      run_status: run.status,
      processed: rows.length,
      focal_count: output.length,
      prediction_policy:
        variant === 'validated'
          ? 'accepted_product'
          : 'raw_structured_unvalidated',
      counts: {
        tp,
        fp,
        fn,
        precision: tp / (tp + fp || 1),
        recall: tp / (tp + fn || 1),
        f1: (2 * tp) / (2 * tp + fp + fn || 1),
      },
    };
    writeJson(outputPath, { ...result, per_focus: output });
    console.log(JSON.stringify(result));
  } finally {
    db.close();
  }
}

async function run(inputPath, candidatePath, baseUrl, outputDirectory) {
  const endpoint = new URL(baseUrl);
  assert.equal(endpoint.protocol, 'http:');
  assert.equal(endpoint.hostname, '127.0.0.1', 'Use the local workspace API');
  assert.equal(endpoint.href, `${endpoint.origin}/`);
  const input = readJson(inputPath);
  assert.equal(input.protocol, 'diaasq-zh-focus-published-v1');
  assert.equal(input.review_ids.length, 200);
  assert.equal(new Set(input.review_ids).size, 200);
  const content = readFileSync(candidatePath, 'utf8');
  assert.equal(
    sha256(content),
    input.input_sha256,
    'Candidate input hash mismatch',
  );
  const request = async (path, payload) => {
    const response = await fetch(endpoint.origin + path, {
      signal: AbortSignal.timeout(30_000),
      ...(payload === undefined
        ? {}
        : {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          }),
    });
    const body = await response.json();
    if (!response.ok)
      throw new Error(`${path}: ${response.status} ${body.error?.code}`);
    return body.data;
  };
  await request('/api/health');
  const datasetList = await request('/api/datasets?page_size=200');
  let datasetId = datasetList.items.find(
    (row) => row.source_hash === input.input_sha256,
  )?.dataset_id;
  if (!datasetId) {
    const preview = await request('/api/datasets/preview', {
      format: 'json',
      content,
    });
    const count = JSON.parse(content).reviews.length;
    assert.equal(preview.accepted_count, count);
    assert.equal(preview.rejected_count, 0);
    const imported = await request('/api/datasets', {
      preview_token: preview.preview_token,
      policy: 'strict',
    });
    assert.equal(imported.imported_count, count);
    datasetId = imported.dataset_id;
  }
  for (const variant of ['validated', 'focus_only', 'context_direct']) {
    const path = join(outputDirectory, `run-${variant}.json`);
    const { run } = await request('/api/benchmarks/runs', {
      dataset_id: datasetId,
      review_ids: input.review_ids,
      scope: 'extraction',
      extraction_variant: variant,
      idempotency_key: `${input.protocol}-${sha256(JSON.stringify(input))}-${variant}`,
    });
    if (existsSync(path)) assert.equal(readJson(path).run_id, run.run_id);
    else writeJson(path, { run_id: run.run_id, variant });
    let lastProgress;
    for (;;) {
      const current = await request(`/api/runs/${run.run_id}`);
      const key = `${current.status}:${Math.floor(current.processed_count / 10)}`;
      if (key !== lastProgress) {
        console.log(
          JSON.stringify({
            variant,
            run_id: current.run_id,
            status: current.status,
            processed: current.processed_count,
            accepted: current.accepted_count,
            failed: current.failed_count,
            error: current.error_code,
          }),
        );
        lastProgress = key;
      }
      if (!['queued', 'running'].includes(current.status)) {
        assert(
          completed.has(current.status),
          `${variant} ended with ${current.status} / ${current.error_code}`,
        );
        assert.equal(current.processed_count, input.review_ids.length);
        break;
      }
      await delay(4000);
    }
  }
}

const [command, ...args] = process.argv.slice(2);
if (command === 'prepare' && args.length === 4) prepare(...args);
else if (command === 'run' && args.length === 4) await run(...args);
else if (command === 'score' && args.length === 4) score(...args);
else
  throw new Error(
    'Use prepare <official.json> <test-candidates.json> <reference.json> <input.json>, run <input.json> <test-candidates.json> <local-url> <output-dir>, or score <reference.json> <database> <run-id> <result.json>',
  );
