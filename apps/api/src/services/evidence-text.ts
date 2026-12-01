import {
  identifiedModel,
  productModelLabel,
  type ProductTitle,
} from '@reviewlens/contracts';
import type { ResolvedEvidence } from '@reviewlens/contracts';

export function alignedText(text: string, raw: string, strict = false) {
  if (text.includes(raw)) return raw;
  if (strict) return null;
  // The containing citation is already located. Repeated mentions inside it
  // still establish the source spelling of the field.
  const span = locateQuote(text, raw, true, false);
  if (
    typeof span === 'object' &&
    isBoundary(text, span.start) &&
    isBoundary(text, span.end)
  )
    return text.slice(span.start, span.end);
  return null;
}

export function groundedValue(
  items: ResolvedEvidence[],
  raw: string | null,
  mode: 'model' | 'annotation' | 'baseline' = 'model',
  titles?: ReadonlyMap<string, ProductTitle>,
) {
  if (!raw) return null;
  for (const item of items) {
    if (item.source === 'review_metadata') {
      if (
        ((mode !== 'model' || !titles?.has(item.value)) &&
          item.value === raw) ||
        (mode === 'model' && modelMatchesHint(raw, item.value, titles))
      )
        return raw;
    } else {
      const value =
        alignedText(item.quote, raw, mode === 'annotation') ??
        (mode === 'model' && item.field === 'target'
          ? spacedModelInQuote(raw, item.quote)
          : null);
      if (value !== null) return value;
    }
  }
  return null;
}

export function isBoundary(text: string, index: number) {
  return !(
    index > 0 &&
    index < text.length &&
    /[\uD800-\uDBFF]/.test(text[index - 1]!) &&
    /[\uDC00-\uDFFF]/.test(text[index]!)
  );
}

// Tokenized Chinese corpora insert spaces around Han characters. Preserve
// line breaks and boundaries between Latin words.
const hanSpacing = /(?<=\p{Script=Han})[ \t]+|[ \t]+(?=\p{Script=Han})/gu;
export const withoutHanSpacing = (text: string) => text.replace(hanSpacing, '');

export function modelMatchesHint(
  raw: string,
  hint: string,
  titles?: ReadonlyMap<string, ProductTitle>,
) {
  const product = titles?.get(hint);
  const model = product ? identifiedModel(product) : productModelLabel(hint);
  const key = (value: string) =>
    value.normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
  return model !== null && key(raw) === key(model);
}

export function spacedModelInQuote(raw: string, quote: string) {
  if (!/^(?=.*\d)[a-z\d ]+$/iu.test(raw)) return null;
  const tokens = raw.match(/[a-z]+|\d+/giu)!;
  const match = new RegExp(
    '(?<![a-z0-9])' + tokens.join('[ \\t]*') + '(?![a-z0-9])',
    'iu',
  ).exec(quote);
  return match?.[0] ?? null;
}

function quoteIndex(text: string, quote: string, unique: boolean) {
  const start = text.indexOf(quote);
  if (start < 0) return 'missing';
  return unique && text.indexOf(quote, start + 1) >= 0 ? 'ambiguous' : start;
}

export function locateQuote(
  text: string,
  quote: string,
  allowHanSpacing: boolean,
  unique = true,
) {
  const exact = quoteIndex(text, quote, unique);
  if (typeof exact === 'number')
    return { start: exact, end: exact + quote.length };
  if (exact === 'ambiguous' || !allowHanSpacing) return exact;
  const comparable = (value: string) =>
    withoutHanSpacing(value).replace(/[，！？；：]/gu, (ch) =>
      String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
    );
  const value = comparable(quote);
  const start = quoteIndex(comparable(text), value, unique);
  if (typeof start !== 'number') return start;
  const offsets: number[] = [];
  let cursor = 0;
  for (const removed of text.matchAll(hanSpacing)) {
    while (cursor < removed.index) offsets.push(cursor++);
    cursor += removed[0].length;
  }
  while (cursor < text.length) offsets.push(cursor++);
  return {
    start: offsets[start]!,
    end: offsets[start + value.length - 1]! + 1,
  };
}
