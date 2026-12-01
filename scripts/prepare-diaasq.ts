import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { reviewFileSchema } from '../packages/contracts/src/index.js';
import { normalizeReviewText } from '../apps/api/src/services/review-context.js';
import { previewReviews } from '../apps/api/src/services/import-reviews.js';

const upstreamSchema = z
  .array(
    z.object({
      doc_id: z.string().regex(/^[0-9]+$/),
      sentences: z
        .array(z.string().refine((text) => text.trim().length > 0))
        .min(1),
      replies: z.array(z.number().int().min(-1)),
      speakers: z.array(z.number().int().nonnegative()),
    }),
  )
  .min(1);
const sha256 = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex');
const asJson = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
const [inputPath, outputDirectory, ...extra] = process.argv.slice(2);
if (!inputPath || !outputDirectory || extra.length)
  throw new Error(
    'Usage: npm run prepare:diaasq -- <source JSON> <new private directory>',
  );

const source = readFileSync(inputPath);
const input = JSON.parse(source.toString('utf8').replace(/^\uFEFF/, ''));
const dialogues = upstreamSchema.parse(input);
const id = (docId: string, index: number) =>
  `diaasq-zh-valid-${docId}-u${index}`;
const docIds = new Set<string>();
const records = dialogues.flatMap((dialogue) => {
  const { doc_id, replies, speakers, sentences } = dialogue;
  if (docIds.has(doc_id)) throw new Error(`Duplicate doc_id ${doc_id}`);
  docIds.add(doc_id);
  if (
    sentences.length !== replies.length ||
    sentences.length !== speakers.length
  )
    throw new Error(`Unaligned arrays in dialogue ${doc_id}`);
  return sentences.map((text, index) => {
    const parent = replies[index]!;
    if (index === 0 ? parent !== -1 : parent < 0 || parent >= index)
      throw new Error(`Invalid parent index for ${id(doc_id, index)}`);
    return {
      docId: doc_id,
      review: {
        review_id: id(doc_id, index),
        text,
        user_id: `diaasq-zh-valid-${doc_id}-s${speakers[index]}`,
        reply_to: parent === -1 ? null : id(doc_id, parent),
        thread_id: `diaasq-zh-valid-${doc_id}`,
        target_hint: null,
        created_at: null,
        source_url: null,
        metadata: {},
      },
    };
  });
});

// Keep related dialogues together when the same normalized text occurs in both.
const roots = new Map([...docIds].map((docId) => [docId, docId]));
const root = (docId: string) => {
  let result = docId;
  while (roots.get(result) !== result) result = roots.get(result)!;
  return result;
};
const firstDocByText = new Map<string, string>();
for (const { docId, review } of records) {
  const key = normalizeReviewText(review.text);
  const firstDoc = firstDocByText.get(key);
  if (firstDoc) roots.set(root(docId), root(firstDoc));
  else firstDocByText.set(key, docId);
}
const groups = new Map<string, string[]>();
for (const docId of docIds) {
  const group = root(docId);
  const members = groups.get(group) ?? [];
  members.push(docId);
  groups.set(group, members);
}
const seed = 'reviewlens-diaasq-zh-valid-pilot-v1';
const rankedGroups = [...groups.values()]
  .map((members) => ({
    members,
    rank: sha256(`${seed}:${members.sort().join(',')}`),
  }))
  .sort((a, b) => a.rank.localeCompare(b.rank));
const pilotCount = 20;
const pilotDocs = new Set<string>();
let available = 0;
const sizeByDoc = new Map(
  dialogues.map((row) => [row.doc_id, row.sentences.length]),
);
for (const { members } of rankedGroups) {
  for (const docId of members) {
    pilotDocs.add(docId);
    available += sizeByDoc.get(docId)!;
  }
  if (available >= pilotCount) break;
}

const pilot = records.filter(({ docId }) => pilotDocs.has(docId));
const reserve = records.filter(({ docId }) => !pilotDocs.has(docId));
if (pilot.length < pilotCount || !reserve.length)
  throw new Error(
    'The input needs at least 20 pilot utterances and a separate reserve',
  );
const focus = pilot.slice(0, pilotCount).map(({ review }) => review.review_id);
const focusIds = new Set(focus);
const makeImport = (name: string, rows: typeof records) => {
  const content = asJson(
    reviewFileSchema.parse({
      schema_version: '1.0.0',
      dataset: {
        name,
        source: 'diaasq-zh-valid',
        is_mock: false,
        collected_at: null,
      },
      reviews: rows.map(({ review }) => review),
    }),
  );
  const preview = previewReviews(content, 'json');
  if (
    preview.fatal ||
    preview.accepted_count !== rows.length ||
    preview.warnings.length
  )
    throw new Error(`Import preflight rejected or flagged records for ${name}`);
  return content;
};
const files = {
  'development.json': makeImport('DiaASQ 中文验证集 · 开发试标', pilot),
  'development-focus-ids.txt': focus.join('\n') + '\n',
  'test-candidates.json': makeImport(
    'DiaASQ 中文验证集 · 测试候选（待人工筛选）',
    reserve,
  ),
};
const report = {
  source_sha256: sha256(source),
  source_dialogues: dialogues.length,
  source_utterances: records.length,
  split_seed: seed,
  split_method:
    'sha256 ranked groups of whole dialogues connected by normalized duplicate text; pilot focus in source order',
  development_dialogues: [...pilotDocs].sort(),
  development_rows: pilot.length,
  development_focus_count: focus.length,
  development_nonfocus_ids: pilot
    .map(({ review }) => review.review_id)
    .filter((reviewId) => !focusIds.has(reviewId)),
  test_candidate_dialogues: dialogues.length - pilotDocs.size,
  test_candidate_rows: reserve.length,
  test_candidates_human_reviewed: false,
  hashes: Object.fromEntries(
    Object.entries(files).map(([name, content]) => [name, sha256(content)]),
  ),
};
// Refuse an existing destination to avoid replacing a previously shared split.
mkdirSync(outputDirectory);
for (const [name, content] of Object.entries(files))
  writeFileSync(join(outputDirectory, name), content, { flag: 'wx' });
writeFileSync(
  join(outputDirectory, 'preparation-report.json'),
  asJson(report),
  { flag: 'wx' },
);
console.log(asJson(report));
