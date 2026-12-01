import type { AudienceOverview } from '@reviewlens/contracts';
import type { NarrativeEvidence } from './narrative-evidence.js';

// Match an activity or purchase in the author's own words. Owning a feature
// or liking its performance alone does not establish a use case.
const scenes = [
  {
    name: '给长辈选手机',
    cue: /(?:买给|送给)(?:家里|我家|我)?(?:父母|爸妈|爸爸|妈妈|老爸|老妈|老人|长辈)|给(?:家里|我家|我)?(?:父母|爸妈|爸爸|妈妈|老爸|老妈|老人|老年人|长辈)(?:买|用|换)/u,
  },
  {
    name: '出门在意续航',
    cue: /(?:出门|外出|半路|在外).{0,14}(?:没电|充电|充电宝|联系不上)|(?:通勤|出差).{0,10}(?:电量|电池|续航)/u,
  },
  {
    name: '用手机玩游戏',
    cue: /(?:打|玩)游戏|高负载游戏|玩(?:原神|王者|吃鸡)/u,
  },
  { name: '看剧和刷视频', cue: /看剧|追剧|刷(?:短)?视频|看(?:快手|抖音)/u },
  {
    name: '随手记录生活',
    cue: /随手(?:一)?拍|(?:旅行|旅游|出游).{0,8}(?:拍照|拍摄)|拍(?:娃|孩子|风景|夜景)/u,
  },
  {
    name: '工作与学习',
    cue: /(?:上课|开会)(?:时|用|记|录)|用.{0,5}(?:记笔记|办公|上网课)|(?:工作|上班)(?:时|需要|常用)/u,
  },
];
type Quote = AudienceOverview['scenes'][number]['examples'][number];
const compact = (text: string) => text.replace(/\s+/gu, '');
function topics(items: NarrativeEvidence[]) {
  const mentions = new Map<string, Set<string>>();
  for (const { quad } of items) {
    const name = quad.normalized_aspect ?? quad.aspect;
    if (!name || name === '整体体验') continue;
    const ids = mentions.get(name) ?? new Set<string>();
    ids.add(quad.review_id);
    mentions.set(name, ids);
  }
  return [...mentions]
    .map(([name, ids]) => ({ name, review_count: ids.size }))
    .sort(
      (a, b) =>
        b.review_count - a.review_count ||
        a.name.localeCompare(b.name, 'zh-CN'),
    );
}
function reference(item: NarrativeEvidence, quote: string): Quote {
  return {
    review_id: item.review.review_id,
    quadruple_id: item.quad.quadruple_id,
    quote,
  };
}
function opinionExcerpt(item: NarrativeEvidence) {
  const { review, quad } = item;
  const support = quad.evidence.find(
    (e) =>
      e.field === 'opinion' &&
      e.source === 'review_text' &&
      e.review_id === review.review_id &&
      e.quote.includes(quad.opinion),
  );
  if (!support || support.source !== 'review_text') return;
  const index = support.start + support.quote.indexOf(quad.opinion);
  const before =
    review.text.slice(0, index).match(/[^，,。！？!?；;\n]*$/u)?.[0] ?? '';
  const after =
    review.text
      .slice(index + quad.opinion.length)
      .match(/^[^，,。！？!?；;\n]*/u)?.[0] ?? '';
  return {
    ref: reference(item, before + quad.opinion + after),
    start: index - before.length,
    end: index + quad.opinion.length + after.length,
  };
}

type AudienceOpinion = {
  item: NarrativeEvidence;
  excerpt: ReturnType<typeof opinionExcerpt>;
};

const requestWords = /希望|建议增加|建议支持|希望能|想要|最好能|要是能|求增加/u;
function feedbackFor(
  opinions: AudienceOpinion[],
): AudienceOverview['feedback'] {
  const feedback: AudienceOverview['feedback'] = [];
  const buckets = {
    request: new Map<string, Quote>(),
    pain: new Map<string, Quote>(),
    satisfaction: new Map<string, Quote>(),
  };
  for (const { item, excerpt } of opinions) {
    if (!excerpt) continue;
    const { ref } = excerpt;
    const kind =
      item.labels.includes('request') && requestWords.test(compact(ref.quote))
        ? 'request'
        : item.quad.sentiment === 'positive'
          ? 'satisfaction'
          : item.quad.sentiment === 'negative'
            ? 'pain'
            : null;
    if (kind && !buckets[kind].has(ref.review_id))
      buckets[kind].set(ref.review_id, ref);
  }
  for (const kind of ['request', 'pain', 'satisfaction'] as const) {
    const bucket = buckets[kind];
    if (bucket.size)
      feedback.push({
        kind,
        review_count: bucket.size,
        examples: [...bucket.values()].slice(0, 3),
      });
  }
  return feedback;
}

function matchesSceneClause(clause: string, cue: RegExp) {
  const value = compact(clause);
  const match = cue.exec(value);
  return (
    match !== null &&
    !/(?:不(?:是|会|用|想|爱|喜欢)?|从不|没有|并非|没|如果|假如|不打算|并未|别|别再|千万别|不适合|适合|建议|推荐|打算)\s*$/u.test(
      value.slice(0, match.index),
    ) &&
    !/^(?:如果|假如|假设)/u.test(value)
  );
}

function sceneSentences(text: string, cue: RegExp) {
  return [...text.matchAll(/[^。！？!?；;\n]+/gu)].filter(([sentence]) =>
    sentence.split(/[，,]/u).some((clause) => matchesSceneClause(clause, cue)),
  );
}

function isInSentence(
  excerpt: AudienceOpinion['excerpt'],
  sentence: RegExpMatchArray & { index: number },
) {
  return (
    excerpt &&
    excerpt.start >= sentence.index &&
    excerpt.end <= sentence.index + sentence[0].length
  );
}

export function audienceOverview(items: NarrativeEvidence[]): AudienceOverview {
  const opinions = items.map((item) => ({
    item,
    excerpt: opinionExcerpt(item),
  }));
  const reviews = new Map<string, AudienceOpinion[]>();
  for (const opinion of opinions) {
    const id = opinion.item.review.review_id;
    const rows = reviews.get(id) ?? [];
    rows.push(opinion);
    reviews.set(id, rows);
  }
  const profiles: AudienceOverview['scenes'] = [];
  for (const { name, cue } of scenes) {
    const members: AudienceOpinion[] = [];
    const examples: Quote[] = [];
    for (const rows of reviews.values()) {
      const sentences = sceneSentences(rows[0]!.item.review.text, cue);
      const firstSentence = sentences[0];
      if (!firstSentence) continue;
      // Use original offsets so repeated text outside the scene cannot match.
      const nearby = rows.filter(({ excerpt }) =>
        sentences.some((sentence) => isInSentence(excerpt, sentence)),
      );
      // Prefer a quote that names the scene when a review has several opinions.
      const mentionsScene = ({ excerpt }: AudienceOpinion) =>
        excerpt !== undefined && matchesSceneClause(excerpt.ref.quote, cue);
      members.push(
        ...nearby.toSorted(
          (a, b) => Number(mentionsScene(b)) - Number(mentionsScene(a)),
        ),
      );
      const firstOpinion = nearby.find(({ excerpt }) =>
        isInSentence(excerpt, firstSentence),
      );
      examples.push(
        reference((firstOpinion ?? rows[0]!).item, firstSentence[0].trim()),
      );
    }
    if (examples.length >= 2)
      profiles.push({
        name,
        review_count: examples.length,
        topics: topics(members.map(({ item }) => item)).slice(0, 3),
        examples: examples.slice(0, 3),
        feedback: feedbackFor(members),
      });
  }
  return {
    review_count: reviews.size,
    topics: topics(items).slice(0, 5),
    scenes: profiles.sort((a, b) => b.review_count - a.review_count),
    feedback: feedbackFor(opinions),
  };
}
