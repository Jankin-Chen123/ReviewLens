import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  datasetMetadataSchema,
  reviewSchema,
  schemaVersion,
  type DatasetMetadata,
  type ImportPreview,
  type ImportIssue,
  type Review,
} from '@reviewlens/contracts';

export const maxImportBytes = 10 * 1024 * 1024;
export const maxImportRecords = 2000;
type Row = { value: unknown; line: number | null; record_index: number };

// Canonical equality includes metadata, identity and timestamps, not only text.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object')
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

export function previewReviews(
  content: string,
  format: 'json' | 'jsonl',
  metadata?: DatasetMetadata,
): ImportPreview {
  const preview: ImportPreview = {
    source_hash: createHash('sha256').update(content, 'utf8').digest('hex'),
    dataset: null,
    total_records: 0,
    accepted_count: 0,
    rejected_count: 0,
    duplicate_count: 0,
    errors: [],
    warnings: [],
    fatal: false,
    reviews: [],
    source_rows: [],
  };
  const issue = (
    code: string,
    message: string,
    row?: Row,
    reviewId: string | null = null,
  ): ImportIssue => ({
    code,
    message,
    line: row?.line ?? null,
    record_index: row?.record_index ?? null,
    review_id: reviewId,
  });
  const fail = (code: string, message: string) => {
    preview.errors.push(issue(code, message));
    preview.fatal = true;
    return preview;
  };
  if (Buffer.byteLength(content, 'utf8') > maxImportBytes)
    return fail('FILE_TOO_LARGE', '文件超过 10 MiB');
  const text = content.replace(/^\uFEFF/, '');
  const rows: Row[] = [];
  if (format === 'json') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return fail('INVALID_JSON', 'JSON 文件解析失败');
    }
    const envelope = z
      .strictObject({
        schema_version: z.literal(schemaVersion),
        dataset: datasetMetadataSchema,
        reviews: z.array(z.unknown()),
      })
      .safeParse(parsed);
    if (!envelope.success)
      return fail(
        'INVALID_ENVELOPE',
        '需要版本 1.0.0、dataset 元信息及 reviews 数组',
      );
    preview.dataset = envelope.data.dataset;
    envelope.data.reviews.forEach((value, index) =>
      rows.push({ value, line: null, record_index: index + 1 }),
    );
  } else {
    const dataset = datasetMetadataSchema.safeParse(metadata);
    if (!dataset.success)
      return fail('MISSING_DATASET_METADATA', 'JSONL 需要填写数据集信息');
    preview.dataset = dataset.data;
    text.split(/\r?\n/).forEach((line, index) => {
      if (!line.trim()) return;
      rows.push({
        value: line,
        line: index + 1,
        record_index: rows.length + 1,
      });
    });
  }
  preview.total_records = rows.length;
  if (!rows.length) return fail('EMPTY_DATASET', '文件没有评论记录');
  if (rows.length > maxImportRecords)
    return fail('TOO_MANY_REVIEWS', '文件超过 2,000 条评论');
  const parsedRows: { review: Review; row: Row; signature: string }[] = [];
  for (const row of rows) {
    let value = row.value;
    if (format === 'jsonl') {
      try {
        value = JSON.parse(row.value as string);
      } catch {
        preview.errors.push(
          issue('INVALID_JSONL_LINE', '这一行不是有效 JSON', row),
        );
        continue;
      }
    }
    const signature = canonical(value);
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const record = { ...value } as Record<string, unknown>;
      const id =
        typeof record.review_id === 'string' && record.review_id.length
          ? record.review_id
          : null;
      if (
        typeof record.created_at === 'string' &&
        !z.iso.datetime({ offset: true }).safeParse(record.created_at).success
      ) {
        const sourceMetadata = record.metadata;
        if (
          sourceMetadata !== undefined &&
          (!sourceMetadata ||
            typeof sourceMetadata !== 'object' ||
            Array.isArray(sourceMetadata))
        ) {
          preview.errors.push(
            issue('INVALID_REVIEW', 'metadata 必须是对象', row),
          );
          continue;
        }
        const preserved = { ...(sourceMetadata as Record<string, unknown>) };
        if (
          'source_timestamp' in preserved &&
          preserved.source_timestamp !== record.created_at
        ) {
          preview.errors.push(
            issue(
              'TIMESTAMP_CONFLICT',
              '原始时间与 metadata.source_timestamp 冲突',
              row,
            ),
          );
          continue;
        }
        preserved.source_timestamp = record.created_at;
        record.metadata = preserved;
        record.created_at = null;
        preview.warnings.push(
          issue(
            'UNPARSEABLE_TIMESTAMP',
            '评论时间无法解析，已保留原始时间',
            row,
            id,
          ),
        );
      }
      if (typeof record.source_url === 'string') {
        try {
          const url = new URL(record.source_url);
          if (
            !['http:', 'https:'].includes(url.protocol) ||
            url.username ||
            url.password
          )
            throw new Error();
          if (url.search || url.hash) {
            url.search = '';
            url.hash = '';
            preview.warnings.push(
              issue(
                'SOURCE_URL_SANITIZED',
                '已移除来源链接的查询参数和片段',
                row,
                id,
              ),
            );
          }
          record.source_url = url.toString();
        } catch {
          preview.errors.push(
            issue(
              'INVALID_SOURCE_URL',
              '来源链接需要不含账号密码的 HTTP(S) 地址',
              row,
            ),
          );
          continue;
        }
      }
      value = record;
    }
    const result = reviewSchema.safeParse(value);
    if (!result.success) {
      preview.errors.push(
        issue(
          'INVALID_REVIEW',
          '评论字段不符合契约，请检查 ID、文本和可空字段类型',
          row,
        ),
      );
      continue;
    }
    parsedRows.push({ review: result.data, row, signature });
  }
  const groups = new Map<string, typeof parsedRows>();
  for (const item of parsedRows) {
    const group = groups.get(item.review.review_id) || [];
    group.push(item);
    groups.set(item.review.review_id, group);
  }
  const unique = new Map<string, (typeof parsedRows)[number]>();
  for (const [id, items] of groups) {
    if (new Set(items.map((item) => item.signature)).size > 1) {
      for (const item of items)
        preview.errors.push(
          issue(
            'DUPLICATE_ID_CONFLICT',
            '相同 ID 的内容冲突，相关记录全部拒绝',
            item.row,
            id,
          ),
        );
      continue;
    }
    unique.set(id, items[0]!);
    for (const item of items.slice(1)) {
      preview.duplicate_count++;
      preview.warnings.push(
        issue('DUPLICATE_ID_MERGED', '相同 ID 和完整内容已合并', item.row, id),
      );
    }
  }
  const cycleIds = new Set<string>();
  const done = new Set<string>();
  for (const start of unique.keys()) {
    const path: string[] = [];
    const positions = new Map<string, number>();
    let current: string | null = start;
    while (current && unique.has(current) && !done.has(current)) {
      if (positions.has(current)) {
        path.slice(positions.get(current)!).forEach((id) => cycleIds.add(id));
        break;
      }
      positions.set(current, path.length);
      path.push(current);
      current = unique.get(current)!.review.reply_to;
    }
    path.forEach((id) => done.add(id));
  }
  for (const id of cycleIds) {
    const item = unique.get(id)!;
    preview.errors.push(issue('REPLY_CYCLE', '回复关系形成循环', item.row, id));
    unique.delete(id);
  }
  for (const [id, item] of unique) {
    const parent = item.review.reply_to
      ? unique.get(item.review.reply_to)?.review
      : undefined;
    if (item.review.reply_to && !parent)
      preview.warnings.push(
        issue('CONTEXT_MISSING', '父评论缺失，上下文不完整', item.row, id),
      );
    if (
      parent?.thread_id &&
      item.review.thread_id &&
      parent.thread_id !== item.review.thread_id
    )
      preview.warnings.push(
        issue(
          'CROSS_THREAD_REPLY',
          '回复指向不同线程，请检查来源',
          item.row,
          id,
        ),
      );
    preview.reviews.push(item.review);
    for (const source of groups.get(id)!)
      preview.source_rows.push({
        review_id: id,
        line: source.row.line,
        record_index: source.row.record_index,
      });
  }
  preview.accepted_count = preview.reviews.length;
  preview.rejected_count = preview.errors.filter(
    (entry) => entry.record_index !== null,
  ).length;
  // A duplicated cyclic record has already been accounted for as a merged source row.
  return preview;
}
