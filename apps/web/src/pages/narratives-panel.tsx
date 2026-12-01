import { useEffect, useState } from 'react';
import { Alert, Button, Empty, Spin } from 'antd';
import {
  audienceOverviewSchema,
  type AudienceOverview,
} from '@reviewlens/contracts';
import { apiRequest } from '../api/client';

const feedbackTypes = [
  { kind: 'pain', name: '遇到的问题', empty: '未识别到问题反馈。' },
  {
    kind: 'request',
    name: '功能请求',
    empty: '未识别到明确的功能请求。',
  },
  {
    kind: 'satisfaction',
    name: '满意的体验',
    empty: '未识别到满意体验。',
  },
] as const;

type AudienceQuote = AudienceOverview['feedback'][number]['examples'][number];

function QuoteButton({
  quote,
  onInspect,
}: {
  quote: AudienceQuote;
  onInspect: (quote: AudienceQuote) => void;
}) {
  return (
    <button
      type="button"
      className="source-line"
      onClick={() => onInspect(quote)}
    >
      <span className="audience-quote">“{quote.quote}”</span>
      <span className="audience-source-link">
        查看原文 <span aria-hidden="true">›</span>
      </span>
    </button>
  );
}

function MoreQuotes({
  quotes,
  label,
  onInspect,
}: {
  quotes: AudienceQuote[];
  label: string;
  onInspect: (quote: AudienceQuote) => void;
}) {
  if (!quotes.length) return null;
  return (
    <details className="audience-more">
      <summary>
        {label}（{quotes.length}）
      </summary>
      <ul>
        {quotes.map((quote) => (
          <li key={quote.review_id}>
            <QuoteButton quote={quote} onInspect={onInspect} />
          </li>
        ))}
      </ul>
    </details>
  );
}

export function NarrativesPanel({
  runId,
  revision,
  onInspect,
}: {
  runId: string;
  revision: number;
  onInspect: (id: string, quadrupleId?: string) => void;
}) {
  const [data, setData] = useState<AudienceOverview>();
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [choice, setChoice] = useState('');
  useEffect(() => {
    let current = true;
    setError(false);
    apiRequest(
      '/api/runs/' + encodeURIComponent(runId) + '/audience',
      audienceOverviewSchema,
    )
      .then((value) => {
        if (current) setData(value);
      })
      .catch(() => {
        if (current) setError(true);
      });
    return () => {
      current = false;
    };
  }, [runId, revision, retry]);
  if (error)
    return (
      <Alert
        type="error"
        title="暂时无法读取用户画像"
        action={
          <Button size="small" onClick={() => setRetry(retry + 1)}>
            重试
          </Button>
        }
      />
    );
  if (!data) return <Spin aria-label="正在整理画像" />;
  if (!data.review_count)
    return <Empty description="暂时没有可用于画像的已核对观点" />;
  const scene = data.scenes.find((s) => s.name === choice) ?? data.scenes[0];
  const sceneQuote = scene?.examples[0];
  const feedback = scene ? scene.feedback : data.feedback;
  const inspectScene = (quote: AudienceQuote) => onInspect(quote.review_id);
  const inspectFeedback = (quote: AudienceQuote) =>
    onInspect(quote.review_id, quote.quadruple_id);
  return (
    <section className="audience" aria-label="用户画像">
      <div
        className="audience-overview"
        data-has-topics={data.topics.length > 0}
      >
        <section className="audience-scenarios">
          <header className="audience-heading">
            <h2>使用场景</h2>
            <p>来自 {data.review_count} 条有观点的评论</p>
          </header>
          {scene ? (
            <div className="audience-scenes">
              <div
                className="scene-picker"
                role="group"
                aria-label="选择使用场景"
              >
                {data.scenes.map((item) => (
                  <button
                    key={item.name}
                    type="button"
                    aria-pressed={item.name === scene.name}
                    onClick={() => setChoice(item.name)}
                  >
                    <span>{item.name}</span>
                    <span className="scene-count">{item.review_count} 条</span>
                  </button>
                ))}
              </div>
              <article className="scene-detail" aria-live="polite">
                <header className="scene-detail-heading">
                  <h3>{scene.name}</h3>
                  <span className="scene-count">
                    {scene.review_count} 条评论
                  </span>
                </header>
                {scene.topics.length > 0 && (
                  <div className="scene-topics">
                    <p>这个场景还提到</p>
                    <ul>
                      {scene.topics.map((topic) => (
                        <li key={topic.name}>
                          <span>{topic.name}</span>
                          <strong>{topic.review_count} 条</strong>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {sceneQuote && (
                  <div className="scene-evidence">
                    <blockquote className="audience-quote">
                      “{sceneQuote.quote}”
                    </blockquote>
                    <Button
                      type="link"
                      onClick={() => inspectScene(sceneQuote)}
                    >
                      查看这条评论
                    </Button>
                  </div>
                )}
                <MoreQuotes
                  key={scene.name}
                  label="更多场景原话"
                  quotes={scene.examples.slice(1)}
                  onInspect={inspectScene}
                />
              </article>
            </div>
          ) : (
            <p className="audience-empty">
              这些评论还没有反复提到同一种使用场景。
            </p>
          )}
        </section>
        {data.topics.length > 0 && (
          <section className="audience-topics">
            <header className="audience-heading">
              <h2>评论最常提到什么</h2>
              <p>全部 {data.review_count} 条有观点的评论</p>
            </header>
            <ol>
              {data.topics.map((topic) => (
                <li key={topic.name}>
                  <div className="audience-topic-label">
                    <span>{topic.name}</span>
                    <span>
                      <strong>{topic.review_count}</strong> 条
                    </span>
                  </div>
                  <span className="topic-track" aria-hidden="true">
                    <i
                      style={{
                        width: `${(topic.review_count / data.review_count) * 100}%`,
                      }}
                    />
                  </span>
                </li>
              ))}
            </ol>
          </section>
        )}
      </div>
      {(scene || (feedback?.length ?? 0) > 0) && (
        <section>
          <header className="audience-heading">
            <h2>用户怎么说</h2>
            <p aria-live="polite">
              {scene
                ? `${scene.name} · ${scene.review_count} 条场景评论`
                : `全部 ${data.review_count} 条有观点的评论`}
            </p>
            <p>同一条评论可以同时包含多类反馈</p>
          </header>
          {feedback ? (
            <div className="audience-feedback" key={scene?.name}>
              {feedbackTypes.map(({ kind, name, empty }) => {
                const group = feedback.find((item) => item.kind === kind);
                const example = group?.examples[0];
                return (
                  <article key={kind} data-kind={kind} data-empty={!group}>
                    <header>
                      <h3>{name}</h3>
                      <span className="scene-count">
                        {group?.review_count ?? 0} 条评论
                      </span>
                    </header>
                    {group ? (
                      <>
                        {example && (
                          <QuoteButton
                            quote={example}
                            onInspect={inspectFeedback}
                          />
                        )}
                        <MoreQuotes
                          label="更多原话"
                          quotes={group.examples.slice(1)}
                          onInspect={inspectFeedback}
                        />
                      </>
                    ) : (
                      <p className="audience-feedback-empty">{empty}</p>
                    )}
                  </article>
                );
              })}
            </div>
          ) : (
            <Alert type="info" message="当前本地服务尚未提供分场景反馈。" />
          )}
        </section>
      )}
    </section>
  );
}
