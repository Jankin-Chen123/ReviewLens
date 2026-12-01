import type { Review } from '@reviewlens/contracts';

export function exportRedactor(reviews: Review[]) {
  const identifiers = [
    ...new Set(
      reviews.flatMap((review) => [
        review.review_id,
        review.user_id ?? '',
        review.thread_id ?? '',
      ]),
    ),
  ]
    .filter((value) => value.length >= 4)
    .sort((a, b) => b.length - a.length);
  const secrets = [
    process.env.LLM_API_KEY,
    process.env.EMBEDDING_API_KEY,
    process.env.TYPESAFE_API_KEY,
    process.env.LLM_BASE_URL,
    process.env.EMBEDDING_BASE_URL,
  ].filter((value): value is string => !!value);
  const literal = [...new Set([...secrets, ...identifiers])].sort(
    (a, b) => b.length - a.length,
  );
  const patterns = [
    /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
    /(?<!\d)(?:\+?86[ -]?)?1[3-9]\d{9}(?!\d)/g,
    /(?<!\d)\d{17}[\dXx](?!\d)/g,
    /https?:\/\/[^\s<>"'，。；！？）]+/gi,
  ];
  // One block per UTF-16 code unit preserves every evidence offset.
  return (text: string) => {
    let result = text;
    for (const value of literal)
      result = result.split(value).join('█'.repeat(value.length));
    for (const pattern of patterns)
      result = result.replace(pattern, (value) => '█'.repeat(value.length));
    return result;
  };
}
export function csvCell(value: unknown) {
  let text = value === null || value === undefined ? '' : String(value);
  if (
    /^[\s\u0000-\u001f]*[=+\-@]/u.test(text) ||
    /^[\u0000-\u001f]/u.test(text)
  )
    text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}
export function csvDocument(headers: string[], rows: unknown[][]) {
  return Buffer.from(
    '\ufeff' +
      [headers, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n') +
      '\r\n',
    'utf8',
  );
}
