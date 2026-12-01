import { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Button,
  Drawer,
  Empty,
  Grid,
  Modal,
  Pagination,
  Segmented,
  Select,
  Space,
  Spin,
} from 'antd';
import { CloseOutlined, ReloadOutlined } from '@ant-design/icons';
import { z } from 'zod';
import {
  analysisDetailSchema,
  opinionSpaceSchema,
  spaceNeighborsSchema,
  type SpacePoint,
} from '@reviewlens/contracts';
import { apiRequest } from '../api/client';
import SpaceCanvas, { pointColor, sentimentNames } from './space-canvas';

const evidenceSchema = z.object({
  text: z.string(),
  highlights: z.array(z.object({ start: z.number(), end: z.number() })),
  context: z.array(z.string()),
});
type Evidence = z.infer<typeof evidenceSchema>;
function Highlight({ evidence }: { evidence: Evidence }) {
  const ranges = evidence.highlights.filter(
    (r) => r.start >= 0 && r.end > r.start && r.end <= evidence.text.length,
  );
  const boundaries = [
    ...new Set([
      0,
      evidence.text.length,
      ...ranges.flatMap((r) => [r.start, r.end]),
    ]),
  ].sort((a, b) => a - b);
  return (
    <p className="review-text space-source">
      {boundaries.slice(0, -1).map((start, index) => {
        const end = boundaries[index + 1]!;
        return ranges.some((r) => start >= r.start && end <= r.end) ? (
          <mark key={start}>{evidence.text.slice(start, end)}</mark>
        ) : (
          <span key={start}>{evidence.text.slice(start, end)}</span>
        );
      })}
    </p>
  );
}

export function OpinionSpace({
  runId,
  analyticsId,
  visibleIds,
  filtersQuery = '',
  onInspect,
  example = false,
}: {
  runId?: string;
  analyticsId?: string;
  visibleIds?: string[];
  filtersQuery?: string;
  onInspect?: (reviewId: string, quadrupleId?: string) => void;
  example?: boolean;
}) {
  const [space, setSpace] = useState<z.infer<typeof opinionSpaceSchema>>();
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<string>();
  const [evidence, setEvidence] = useState<Evidence>();
  const [detailError, setDetailError] = useState('');
  const [neighbors, setNeighbors] = useState<SpacePoint[]>([]);
  const [neighborsReady, setNeighborsReady] = useState(false);
  const [neighborsAvailable, setNeighborsAvailable] = useState(true);
  const [mode, setMode] = useState<'space' | 'plane'>('space');
  const [colorMode, setColorMode] = useState<'sentiment' | 'theme'>(
    'sentiment',
  );
  const [reset, setReset] = useState(0);
  const [unavailable, setUnavailable] = useState(false);
  const [overlap, setOverlap] = useState<SpacePoint[]>([]);
  const [page, setPage] = useState(1);
  const [aspect, setAspect] = useState<string>();
  const [target, setTarget] = useState<string>();
  const [sentiment, setSentiment] = useState<string>();
  const screens = Grid.useBreakpoint();
  const base = example
    ? '/api/examples/opinion-space'
    : '/api/runs/' + encodeURIComponent(runId!) + '/space';
  const sourceQuery = example
    ? ''
    : 'analytics_id=' + encodeURIComponent(analyticsId!);
  useEffect(() => {
    let disposed = false;
    setSpace(undefined);
    setError('');
    setSelected(undefined);
    setPage(1);
    apiRequest(base + '?' + sourceQuery, opinionSpaceSchema)
      .then((data) => {
        if (!disposed) {
          setSpace(data);
          if (!data.available) setMode('plane');
        }
      })
      .catch(() => {
        if (!disposed) setError('无法读取观点空间，请重新打开图表。');
      });
    return () => {
      disposed = true;
    };
  }, [base, sourceQuery]);
  const allPoints = space?.points;
  const points = useMemo(() => {
    const allowed = visibleIds ? new Set(visibleIds) : undefined;
    return (allPoints ?? []).filter(
      (p) =>
        (!allowed || allowed.has(p.quadruple_id)) &&
        (!aspect || p.aspect === aspect) &&
        (!target || p.target === target) &&
        (!sentiment || p.sentiment === sentiment),
    );
  }, [allPoints, visibleIds, aspect, target, sentiment]);
  const focal = points.find((p) => p.quadruple_id === selected);
  const query = useMemo(() => {
    const params = new URLSearchParams(filtersQuery);
    if (sourceQuery) params.set('analytics_id', analyticsId!);
    if (aspect) params.set('aspect', aspect);
    if (target) params.set('target', target);
    if (sentiment) params.set('sentiment', sentiment);
    return params.toString();
  }, [filtersQuery, sourceQuery, analyticsId, aspect, target, sentiment]);
  useEffect(() => {
    setPage(1);
    setOverlap([]);
  }, [query]);
  useEffect(() => {
    if (selected && !focal) setSelected(undefined);
  }, [selected, focal]);
  useEffect(() => {
    setEvidence(undefined);
    setDetailError('');
    setNeighbors([]);
    setNeighborsReady(false);
    if (!focal) return;
    let disposed = false;
    const detail = example
      ? apiRequest(
          base + '/' + encodeURIComponent(focal.quadruple_id) + '/detail',
          evidenceSchema,
        )
      : apiRequest(
          '/api/runs/' +
            encodeURIComponent(runId!) +
            '/reviews/' +
            encodeURIComponent(focal.review_id),
          analysisDetailSchema,
        ).then((data) => {
          const quad = data.quadruples.find(
            (q) => q.quadruple_id === focal.quadruple_id,
          );
          if (!quad) throw new Error('观点已不存在');
          return {
            text: data.focus.text,
            highlights: quad.evidence.flatMap((e) =>
              e.source === 'review_text' &&
              e.review_id === focal.review_id &&
              e.field === 'opinion'
                ? [{ start: e.start, end: e.end }]
                : [],
            ),
            context: data.context.map((review) => review.text),
          };
        });
    void detail
      .then((data) => {
        if (!disposed) setEvidence(data);
      })
      .catch(() => {
        if (!disposed) setDetailError('暂时无法读取原文，请重新选择这条观点。');
      });
    void apiRequest(
      base +
        '/' +
        encodeURIComponent(focal.quadruple_id) +
        '/neighbors?' +
        query,
      spaceNeighborsSchema,
    )
      .then((data) => {
        if (!disposed) {
          setNeighbors(data.items);
          setNeighborsAvailable(data.available);
        }
      })
      .catch(() => {
        if (!disposed) setNeighborsAvailable(false);
      })
      .finally(() => {
        if (!disposed) setNeighborsReady(true);
      });
    return () => {
      disposed = true;
    };
  }, [focal, example, base, runId, query]);
  const legend = useMemo(() => {
    const items = new Map<string, string>();
    for (const p of points)
      items.set(
        colorMode === 'sentiment' ? sentimentNames[p.sentiment] : p.aspect,
        pointColor(p, colorMode),
      );
    return [...items.entries()];
  }, [points, colorMode]);
  function pick(point: SpacePoint) {
    const same = points.filter(
      (p) =>
        Math.abs(p.x - point.x) < 1e-10 &&
        Math.abs(p.y - point.y) < 1e-10 &&
        (mode === 'plane' || Math.abs(p.z - point.z) < 1e-10),
    );
    if (same.length > 1) setOverlap(same);
    else setSelected(point.quadruple_id);
  }
  const details = focal && (
    <div className="space-detail-body">
      <div className="section-toolbar">
        {screens.md && <h3>观点详情</h3>}
        {screens.md && (
          <Button
            type="text"
            icon={<CloseOutlined aria-hidden />}
            aria-label="关闭观点详情"
            onClick={() => setSelected(undefined)}
          />
        )}
      </div>
      <span className={'feeling feeling-' + focal.sentiment}>
        {sentimentNames[focal.sentiment]}
      </span>
      <blockquote>{focal.opinion}</blockquote>
      <p className="opinion-meta">
        {focal.aspect} · {focal.target ?? '对象未指明'}
      </p>
      {evidence ? (
        <>
          <h4>来自这条评论</h4>
          <Highlight evidence={evidence} />
          {example && evidence.context.length > 0 && (
            <details>
              <summary>回复上文</summary>
              {evidence.context.map((text, i) => (
                <p key={i}>{text}</p>
              ))}
            </details>
          )}
        </>
      ) : detailError ? (
        <Alert type="warning" title={detailError} />
      ) : (
        <Spin size="small" />
      )}
      {!example && (
        <Button
          onClick={() => onInspect?.(focal.review_id, focal.quadruple_id)}
        >
          查看完整评论
        </Button>
      )}
      <h4>当前范围内的相似观点</h4>
      {!neighborsReady ? (
        <Spin size="small" />
      ) : neighbors.length ? (
        <div className="space-neighbors">
          {neighbors.map((p) => (
            <button
              type="button"
              key={p.quadruple_id}
              onClick={() => setSelected(p.quadruple_id)}
            >
              <span>{p.opinion}</span>
              <small>
                {p.target ?? '对象未指明'} · {sentimentNames[p.sentiment]}
              </small>
            </button>
          ))}
        </div>
      ) : (
        <p className="opinion-meta">
          {neighborsAvailable
            ? '当前范围没有其他观点。'
            : '暂时无法比较相似观点。'}
        </p>
      )}
    </div>
  );
  return (
    <section
      className="opinion-space"
      aria-label={example ? '示例观点空间' : '观点空间'}
    >
      <div className="section-toolbar">
        <div className="section-heading">
          <h2>{example ? '示例观点空间' : '观点空间'}</h2>
          <p>位置接近表示内容可能相似，点开可看原话。</p>
        </div>
        <Space wrap>
          {example && (
            <span className="example-label">模拟数据</span>
          )}
        </Space>
      </div>
      {error && <Alert type="error" title={error} />}
      {!space && !error && <Spin />}
      {space && (
        <>
          <div className="space-toolbar">
            <Space wrap>
              <Segmented
                aria-label="观点图颜色"
                value={colorMode}
                onChange={(value) =>
                  setColorMode(value as 'sentiment' | 'theme')
                }
                options={[
                  { value: 'sentiment', label: '按情感着色' },
                  { value: 'theme', label: '按主题着色' },
                ]}
              />
              <Button
                disabled={!space.available || unavailable}
                onClick={() => setMode(mode === 'space' ? 'plane' : 'space')}
              >
                {mode === 'space' ? '平面查看' : '三维查看'}
              </Button>
              <Button
                icon={<ReloadOutlined aria-hidden />}
                onClick={() => setReset((v) => v + 1)}
              >
                重置视角
              </Button>
            </Space>
            {example && (
              <Space wrap>
                {(['aspect', 'target', 'sentiment'] as const).map((key) => (
                  <Select
                    key={key}
                    allowClear
                    aria-label={
                      {
                        aspect: '示例功能筛选',
                        target: '示例机型筛选',
                        sentiment: '示例情感筛选',
                      }[key]
                    }
                    placeholder={
                      {
                        aspect: '全部功能',
                        target: '全部机型',
                        sentiment: '全部情感',
                      }[key]
                    }
                    value={{ aspect, target, sentiment }[key]}
                    onChange={
                      {
                        aspect: setAspect,
                        target: setTarget,
                        sentiment: setSentiment,
                      }[key]
                    }
                    options={[...new Set(space.points.map((p) => p[key]))]
                      .filter((v): v is string => v !== null)
                      .map((value) => ({
                        value,
                        label:
                          key === 'sentiment'
                            ? sentimentNames[value as SpacePoint['sentiment']]
                            : value,
                      }))}
                  />
                ))}
              </Space>
            )}
          </div>
          {(unavailable || space.message) && (
            <Alert
              type="info"
              title={
                space.message ??
                '当前设备暂时无法显示三维图，已切换到平面查看。'
              }
            />
          )}
          <div
            className={
              'space-stage ' + (focal && screens.md ? 'has-detail' : '')
            }
          >
            <div className="space-chart-wrap">
              {points.length > 0 ? (
                <SpaceCanvas
                  points={points}
                  allPoints={allPoints!}
                  selected={selected}
                  mode={mode}
                  colorMode={colorMode}
                  reset={reset}
                  onPick={pick}
                  onUnavailable={() => {
                    setUnavailable(true);
                    setMode('plane');
                  }}
                />
              ) : (
                <div className="space-empty">
                  <Empty description="当前范围没有可展示的观点。" />
                </div>
              )}
              <div className="space-legend">
                {legend.map(([name, color]) => (
                  <span key={name}>
                    <i style={{ background: color }} />
                    {name}
                  </span>
                ))}
              </div>
              <p className="space-controls-hint">
                {mode === 'space'
                  ? '拖动旋转 · 滚轮或双指缩放 · 点击查看观点'
                  : '滚轮或双指缩放 · 点击查看观点'}
              </p>
            </div>
            {focal && screens.md && (
              <aside
                className="space-detail"
                role="dialog"
                aria-label="观点详情"
              >
                {details}
              </aside>
            )}
          </div>
          <details className="disclosure space-point-list">
            <summary>全部观点（当前 {points.length} 条）</summary>
            <div className="space-list-grid">
              {points.slice((page - 1) * 12, page * 12).map((p) => (
                <button
                  type="button"
                  className={selected === p.quadruple_id ? 'selected' : ''}
                  key={p.quadruple_id}
                  onClick={() => setSelected(p.quadruple_id)}
                >
                  <i style={{ background: pointColor(p, colorMode) }} />
                  <span>
                    {p.opinion}
                    <small>
                      {p.aspect} · {p.target ?? '对象未指明'}
                    </small>
                  </span>
                </button>
              ))}
            </div>
            <Pagination
              current={page}
              pageSize={12}
              total={points.length}
              hideOnSinglePage
              showSizeChanger={false}
              onChange={setPage}
            />
          </details>
        </>
      )}
      <Modal
        title="这里有多个重合的观点"
        open={overlap.length > 0}
        footer={null}
        onCancel={() => setOverlap([])}
      >
        <div className="space-neighbors">
          {overlap.map((p) => (
            <button
              type="button"
              key={p.quadruple_id}
              onClick={() => {
                setSelected(p.quadruple_id);
                setOverlap([]);
              }}
            >
              {p.opinion}
              <small>
                {p.target ?? '对象未指明'} · {sentimentNames[p.sentiment]}
              </small>
            </button>
          ))}
        </div>
      </Modal>
      <Drawer
        title="观点详情"
        placement="bottom"
        height="78dvh"
        open={!!focal && !screens.md}
        onClose={() => setSelected(undefined)}
      >
        {details}
      </Drawer>
    </section>
  );
}
