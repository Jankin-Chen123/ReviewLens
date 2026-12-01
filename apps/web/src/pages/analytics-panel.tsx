import { lazy, Suspense, useEffect, useState } from 'react';
import { Alert, Button, Select, Space, Spin, Typography } from 'antd';
import { analyticsViewSchema, type AnalyticsView } from '@reviewlens/contracts';
import { apiRequest } from '../api/client';

const OpinionSpace = lazy(() =>
  import('./opinion-space').then((module) => ({
    default: module.OpinionSpace,
  })),
);
const AnalyticsCharts = lazy(() => import('./analytics-charts'));
export function AnalyticsPanel({
  runId,
  analyticsId,
  onInspect,
}: {
  runId: string;
  analyticsId: string;
  onInspect: (id: string, quadrupleId?: string) => void;
}) {
  const [view, setView] = useState<AnalyticsView>();
  const [error, setError] = useState('');
  const [aspect, setAspect] = useState<string>();
  const [target, setTarget] = useState<string>();
  const [sentiment, setSentiment] = useState<string>();
  useEffect(() => {
    let disposed = false;
    const filters = new URLSearchParams();
    for (const [key, value] of Object.entries({
      aspect,
      target,
      sentiment,
    }))
      if (value) filters.set(key, value);
    apiRequest(
      `/api/runs/${encodeURIComponent(runId)}/clusters?${filters}`,
      analyticsViewSchema,
    )
      .then((result) => {
        if (!disposed) {
          setView(result);
          setError('');
        }
      })
      .catch(() => {
        if (!disposed) setError('暂时无法加载图表，请刷新重试。');
      });
    return () => {
      disposed = true;
    };
  }, [runId, analyticsId, aspect, target, sentiment]);
  const filtersQuery = new URLSearchParams(
    Object.entries({
      aspect,
      target,
      sentiment,
    }).filter((item): item is [string, string] => typeof item[1] === 'string'),
  ).toString();
  const reset = () => {
    setAspect(undefined);
    setTarget(undefined);
    setSentiment(undefined);
  };
  const sentimentName = { positive: '正面', negative: '负面', neutral: '中性' };
  return (
    <section className="panel-stack" aria-label="评论主题与情感">
      {error && <Alert type="error" title={error} />}
      {!view && !error && <Spin />}
      {view && (
        <Space orientation="vertical" size="middle" style={{ width: '100%' }}>
          <details className="disclosure chart-filter-box">
            <summary>
              筛选图表
              {(aspect || target || sentiment) && ' · 已启用'}
            </summary>
            <div className="chart-filters">
              <Select
                aria-label="图表功能筛选"
                placeholder="全部功能主题"
                allowClear
                value={aspect}
                onChange={setAspect}
                options={view.facets.aspects.map((value) => ({
                  value,
                  label: value,
                }))}
              />
              <Select
                aria-label="图表机型筛选"
                placeholder="全部机型"
                allowClear
                value={target}
                onChange={setTarget}
                options={[
                  ...view.facets.targets.map((value) => ({
                    value,
                    label: value,
                  })),
                  ...(view.facets.has_unknown_target
                    ? [{ value: '__unknown__', label: '机型未知' }]
                    : []),
                ]}
              />
              <Select
                aria-label="图表情感筛选"
                placeholder="全部情感"
                allowClear
                value={sentiment}
                onChange={setSentiment}
                options={Object.entries(sentimentName).map(
                  ([value, label]) => ({
                    value,
                    label,
                  }),
                )}
              />
              <Button type="text" onClick={reset}>
                清除图表筛选
              </Button>
            </div>
          </details>
          <Typography.Text>
            当前筛选：{view.filtered_counts.opinion_count} 条观点／
            {view.filtered_counts.review_count} 条评论／
            {view.filtered_counts.user_count} 名已知用户
            {view.filtered_counts.unknown_user_review_count > 0 &&
              ` · ${view.filtered_counts.unknown_user_review_count} 条评论未提供作者`}
          </Typography.Text>
          <Suspense fallback={<Spin />}>
            <OpinionSpace
              runId={runId}
              analyticsId={analyticsId}
              visibleIds={view.points.map((point) => point.quadruple_id)}
              filtersQuery={filtersQuery}
              onInspect={onInspect}
            />
          </Suspense>
          <Suspense fallback={<Spin />}>
            <AnalyticsCharts view={view} />
          </Suspense>
        </Space>
      )}
    </section>
  );
}
