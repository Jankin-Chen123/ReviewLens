import { displayDatasetName, type DatasetSelection } from '../dataset-name';
import { analysisAddress } from '../analysis-address';
import { useEffect, useRef, useState } from 'react';
import {
  PlusOutlined,
  DownloadOutlined,
  ReloadOutlined,
  HistoryOutlined,
  RightOutlined,
  LineChartOutlined,
  TeamOutlined,
  CommentOutlined,
  MessageOutlined,
  WarningOutlined,
  BulbOutlined,
  NotificationOutlined,
  StopOutlined,
  DisconnectOutlined,
  CheckOutlined,
  CloseOutlined,
} from '@ant-design/icons';
import {
  Alert,
  Button,
  Card,
  Empty,
  Progress,
  Pagination,
  Drawer,
  Form,
  Grid,
  Select,
  Space,
  Tag,
  Tabs,
  Typography,
  Tooltip,
} from 'antd';
import { z } from 'zod';
import {
  analysisDetailSchema,
  analysisItemSchema,
  quadrupleSchema,
  contentLabelSchema,
  datasetListSchema,
  productModelLabel,
  identifiedModel,
  runSummarySchema,
  type AnalysisDetail,
  type AnalysisItem,
  type RunSummary,
} from '@reviewlens/contracts';
import {
  commentReviewMessage,
  opinionReviewMessage,
} from './analysis-review-messages';
import { apiRequest } from '../api/client';
import { AnalyticsPanel } from './analytics-panel';
import { NarrativesPanel } from './narratives-panel';
import { ExportsPanel } from './exports-panel';

const runList = z.object({ items: z.array(runSummarySchema) });
const itemList = z.object({
  items: z.array(analysisItemSchema),
  total: z.number(),
});
const statuses: Record<string, string> = {
  queued: '排队中',
  running: '处理中',
  completed: '处理完成',
  completed_with_issues: '部分完成',
  failed: '任务失败',
  cancelled: '已取消',
  interrupted: '已中断',
  accepted: '已核对',
  needs_review: '待复核',
  rejected: '已排除',
};
type ContentLabel = z.infer<typeof contentLabelSchema>;
const categories = {
  defect: { name: '问题反馈', icon: WarningOutlined },
  request: { name: '功能请求', icon: BulbOutlined },
  experience: { name: '使用体验', icon: MessageOutlined },
  advertisement: { name: '广告', icon: NotificationOutlined },
  invalid: { name: '无效', icon: StopOutlined },
  irrelevant: { name: '无关', icon: DisconnectOutlined },
} satisfies Record<
  ContentLabel,
  { name: string; icon: typeof MessageOutlined }
>;
function CategoryLabel({ category }: { category: ContentLabel }) {
  const { name, icon: Icon } = categories[category];
  return (
    <span className="review-category">
      <Icon aria-hidden />
      {name}
    </span>
  );
}
const categoryOptions = contentLabelSchema.options.map((value) => ({
  value,
  label: <CategoryLabel category={value} />,
  title: categories[value].name,
  'aria-label': categories[value].name,
}));
const sentimentNames = { positive: '正面', negative: '负面', neutral: '中性' };
const active = (run: RunSummary) => ['queued', 'running'].includes(run.status);
const scopeNames = {
  extraction: '观点提取',
  clustering: '主题图表',
  analysis: '完整分析与画像',
};

export function AnalysisPage({
  datasetRevision,
  requestedDataset,
  requestedRunId,
  visible,
}: {
  datasetRevision: number;
  requestedDataset?: DatasetSelection;
  requestedRunId?: string;
  visible: boolean;
}) {
  const [datasets, setDatasets] = useState<
    z.infer<typeof datasetListSchema>['items']
  >([]);
  const [datasetId, setDatasetId] = useState<string>();
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const selected = requestedRunId ?? runs[0]?.run_id;
  const [items, setItems] = useState<AnalysisItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState<string>();
  const [label, setLabel] = useState<string>();
  const [detail, setDetail] = useState<AnalysisDetail>();
  const product = detail?.product_title_fields;
  const detailProduct = product
    ? (identifiedModel(product) ?? '待确认')
    : productModelLabel(detail?.focus.target_hint ?? null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [runsLoading, setRunsLoading] = useState(true);
  const [taskDialog, setTaskDialog] = useState<'new' | 'continue'>('new');
  const [taskOpen, setTaskOpen] = useState(false);
  const [taskError, setTaskError] = useState('');
  const [exportOpen, setExportOpen] = useState(false);
  const [inlineReview, setInlineReview] = useState<string>();
  const detailRequest = useRef(0);
  const [focusedQuad, setFocusedQuad] = useState<string>();
  const [historyOpen, setHistoryOpen] = useState(false);
  const [reviewing, setReviewing] = useState<{
    id: string;
    action: 'confirm' | 'reject';
  }>();
  const [resultTab, setResultTab] = useState('opinions');
  const [revision, setRevision] = useState(0);
  const [latestEvent, setLatestEvent] = useState('');
  const [startKey, setStartKey] = useState<string>();
  const [derivedKey, setDerivedKey] = useState<string>();
  useEffect(() => {
    if (requestedDataset) {
      setDatasetId(requestedDataset.id);
      setStartKey(undefined);
      setTaskError('');
      setTaskDialog('new');
      setTaskOpen(true);
    }
  }, [requestedDataset]);
  useEffect(() => {
    detailRequest.current++;
    setInlineReview(undefined);
    setExportOpen(false);
    setDerivedKey(undefined);
    setPage(1);
    setItems([]);
    setTotal(0);
    setStatus(undefined);
    setLabel(undefined);
    setDetail(undefined);
    setFocusedQuad(undefined);
    setLatestEvent('');
    setResultTab('opinions');
    setHistoryOpen(false);
    setError('');
  }, [selected]);
  useEffect(() => {
    if (visible && requestedRunId) setTaskOpen(false);
  }, [requestedRunId, visible]);
  const current = runs.find((run) => run.run_id === selected);
  useEffect(() => {
    let disposed = false;
    apiRequest('/api/datasets?page_size=200', datasetListSchema)
      .then((result) => {
        if (disposed) return;
        setDatasets(result.items);
        if (result.items.length === 1)
          setDatasetId((id) => id ?? result.items[0]?.dataset_id);
      })
      .catch(() => {
        if (!disposed) setError('无法读取数据集。');
      });
    return () => {
      disposed = true;
    };
  }, [datasetRevision]);
  useEffect(() => {
    let disposed = false;
    if (!visible && !taskOpen) return;
    async function loadRuns() {
      const result = await apiRequest('/api/runs?page_size=200', runList);
      if (disposed) return;
      if (
        requestedRunId &&
        !result.items.some((run) => run.run_id === requestedRunId)
      ) {
        const requested = await apiRequest(
          '/api/runs/' + encodeURIComponent(requestedRunId),
          runSummarySchema,
        );
        if (!disposed) setRuns([requested, ...result.items]);
      } else setRuns(result.items);
    }
    loadRuns()
      .catch(() => {
        if (!disposed) setError('无法读取任务记录。');
      })
      .finally(() => {
        if (!disposed) setRunsLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [revision, requestedRunId, visible, taskOpen]);
  useEffect(() => {
    if (!selected) return;
    let disposed = false;
    const query = new URLSearchParams({ page: String(page), page_size: '20' });
    if (status) query.set('status', status);
    if (label) query.set('label', label);
    apiRequest(
      `/api/runs/${encodeURIComponent(selected)}/reviews?${query}`,
      itemList,
    )
      .then((result) => {
        if (!disposed) {
          setItems(result.items);
          setTotal(result.total);
          const lastPage = Math.max(1, Math.ceil(result.total / 20));
          if (page > lastPage) setPage(lastPage);
        }
      })
      .catch(() => {
        if (!disposed) setError('无法读取观点结果。');
      });
    return () => {
      disposed = true;
    };
  }, [selected, page, status, label, revision]);
  useEffect(() => {
    if (!selected || !current || !active(current)) return;
    const events = new EventSource(
      `/api/runs/${encodeURIComponent(selected)}/events`,
    );
    events.onmessage = (event) => {
      try {
        const value = JSON.parse(event.data) as {
          type: string;
          payload: {
            tool_name?: string;
            processed_count?: number;
            selected_count?: number;
          };
        };
        const toolNames: Record<string, string> = {
          inspect_dataset: '检查数据集',
          preprocess_reviews: '预处理',
          extract_atos: '分类及提取',
          validate_atos: '核对观点证据',
          embed_quadruples: '比较观点内容',
          cluster_topics: '归纳相似主题',
          project_embeddings: '绘制观点分布图',
          generate_narratives: '整理洞察与画像',
          validate_narratives: '核对画像引用',
        };
        if (value.type === 'tool_started')
          setLatestEvent(
            `正在${toolNames[value.payload.tool_name ?? ''] ?? '处理'}…`,
          );
        if (value.type === 'review_checkpoint')
          setLatestEvent(
            `已保存 ${value.payload.processed_count}／${value.payload.selected_count} 条评论的处理结果`,
          );
        if (
          [
            'review_checkpoint',
            'embedding_checkpoint',
            'analytics_checkpoint',
            'narrative_checkpoint',
            'run_finished',
            'run_stopped',
            'run_cancelled',
          ].includes(value.type)
        )
          setRevision((value) => value + 1);
      } catch {
        setLatestEvent('正在更新任务进度…');
      }
    };
    const timer = setInterval(() => setRevision((value) => value + 1), 5000);
    return () => {
      events.close();
      clearInterval(timer);
    };
  }, [selected, current?.status]);
  async function start(source?: RunSummary) {
    const targetDataset = source?.dataset_id ?? datasetId;
    if (!targetDataset) return;
    setBusy(true);
    setTaskError('');
    const key = (source ? derivedKey : startKey) ?? crypto.randomUUID();
    if (source) setDerivedKey(key);
    else setStartKey(key);
    try {
      const result = await apiRequest(
        '/api/runs',
        z.object({ run: runSummarySchema, reused: z.boolean() }),
        {
          dataset_id: targetDataset,
          scope: 'analysis',
          extraction_variant: 'validated',
          source_run_id: source?.run_id,
          idempotency_key: key,
        },
      );
      setRuns((previous) => [
        result.run,
        ...previous.filter((run) => run.run_id !== result.run.run_id),
      ]);
      window.location.hash = analysisAddress(result.run.run_id);
      setPage(1);
      setItems([]);
      setTotal(0);
      setStatus(undefined);
      setLabel(undefined);
      setLatestEvent('');
      setResultTab('opinions');
      setTaskOpen(false);
      setStartKey(undefined);
      setDerivedKey(undefined);
      setRevision((value) => value + 1);
    } catch (cause) {
      setTaskError(cause instanceof Error ? cause.message : '无法启动任务。');
    } finally {
      setBusy(false);
    }
  }
  async function action(name: 'cancel' | 'resume') {
    if (!selected) return;
    setBusy(true);
    setError('');
    try {
      await apiRequest(
        `/api/runs/${encodeURIComponent(selected)}/${name}`,
        runSummarySchema,
        {},
      );
      if (name === 'resume') setResultTab('opinions');
      setRevision((value) => value + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '任务操作失败。');
    } finally {
      setBusy(false);
    }
  }
  async function showEvidence(
    item: Pick<AnalysisItem, 'review_id'> & { quadruple_id?: string },
    inline = false,
    runId = selected,
  ) {
    if (!runId) return;
    const request = ++detailRequest.current;
    setDetail(undefined);
    if (inline && inlineReview === item.review_id) {
      setInlineReview(undefined);
      return;
    }
    setInlineReview(inline ? item.review_id : undefined);
    setFocusedQuad(item.quadruple_id);
    try {
      const result = await apiRequest(
        `/api/runs/${encodeURIComponent(runId)}/reviews/${encodeURIComponent(item.review_id)}`,
        analysisDetailSchema,
      );
      if (request === detailRequest.current) setDetail(result);
    } catch {
      if (request === detailRequest.current) {
        setInlineReview(undefined);
        setError('无法读取评论原文，请重试。');
      }
    }
  }
  async function reviewOpinion(
    quad: AnalysisItem['quadruples'][number],
    action: 'confirm' | 'reject',
  ) {
    setReviewing({ id: quad.quadruple_id, action });
    setError('');
    try {
      const result = await apiRequest(
        `/api/runs/${encodeURIComponent(quad.run_id)}/quadruples/${encodeURIComponent(quad.quadruple_id)}/${action}`,
        analysisItemSchema
          .pick({ status: true, reasons: true })
          .extend({ quadruple: quadrupleSchema }),
        {},
      );
      function apply<T extends AnalysisItem>(item: T): T {
        if (!item.quadruples.some((q) => q.quadruple_id === quad.quadruple_id))
          return item;
        return {
          ...item,
          status: result.status,
          reasons: result.reasons,
          quadruples: item.quadruples.map((q) =>
            q.quadruple_id === quad.quadruple_id ? result.quadruple : q,
          ),
        };
      }
      setItems((previous) => previous.map(apply));
      setDetail((previous) => previous && apply(previous));
      setRevision((value) => value + 1);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : '未能保存复核结果，请重试。',
      );
    } finally {
      setReviewing(undefined);
    }
  }
  const reviewActions = (quad: AnalysisItem['quadruples'][number]) =>
    quad.status === 'needs_review' && (
      <div className="opinion-review-actions">
        <Tooltip title="确认观点正确，标记为已核对">
          <Button
            size="small"
            type="text"
            className="opinion-review-approve"
            icon={<CheckOutlined />}
            aria-label="确认通过"
            loading={
              reviewing?.id === quad.quadruple_id &&
              reviewing.action === 'confirm'
            }
            disabled={Boolean(reviewing)}
            onClick={() => void reviewOpinion(quad, 'confirm')}
          >
            通过
          </Button>
        </Tooltip>
        <Tooltip title="判定观点有误，标记为已排除">
          <Button
            size="small"
            type="text"
            className="opinion-review-reject"
            icon={<CloseOutlined />}
            aria-label="判定错误"
            loading={
              reviewing?.id === quad.quadruple_id &&
              reviewing.action === 'reject'
            }
            disabled={Boolean(reviewing)}
            onClick={() => void reviewOpinion(quad, 'reject')}
          >
            排除
          </Button>
        </Tooltip>
      </div>
    );
  const running = runs.some(active);
  const rechecked =
    current &&
    runs.find(
      (run) =>
        run.scope === 'extraction' && run.source_run_id === current.run_id,
    );
  const sourceReport =
    current?.scope === 'extraction'
      ? runs.find(
          (run) =>
            run.run_id === current.source_run_id &&
            run.dataset_id === current.dataset_id &&
            run.analytics_id,
        )
      : undefined;
  const report = sourceReport ?? current;
  const exportRun =
    sourceReport && resultTab === 'charts' ? sourceReport : current;
  const derived = taskDialog === 'continue';
  const ready =
    current && ['completed', 'completed_with_issues'].includes(current.status);
  const canContinue =
    ready &&
    current.scope !== 'analysis' &&
    current.extraction_variant === 'validated' &&
    current.accepted_quadruple_count > 0;
  const openTask = (mode: 'new' | 'continue') => {
    setTaskError('');
    setTaskDialog(mode);
    setTaskOpen(true);
  };
  const wideFeed = Grid.useBreakpoint().md;
  const feedItems =
    status === 'needs_review'
      ? items
          .filter((item) => item.status === 'needs_review')
          .map((item) => ({
            ...item,
            quadruples: item.quadruples.filter(
              (quad) => quad.status === 'needs_review',
            ),
          }))
      : items;
  const feedColumns = wideFeed
    ? [
        feedItems.filter((_, index) => index % 2 === 0),
        feedItems.filter((_, index) => index % 2 === 1),
      ]
    : [feedItems];
  const opinions = (
    <div className="panel-stack">
      <div className="feed-filters">
        <Select
          aria-label="按复核状态筛选"
          allowClear
          placeholder="全部状态"
          className="filter-select"
          value={status}
          onChange={(value) => {
            setStatus(value);
            setPage(1);
          }}
          options={['accepted', 'needs_review', 'failed'].map((value) => ({
            value,
            label: statuses[value],
          }))}
        />
        <Select
          aria-label="按分类标签筛选"
          allowClear
          placeholder="全部分类标签"
          className="filter-select"
          value={label}
          onChange={(value) => {
            setLabel(value);
            setPage(1);
          }}
          options={categoryOptions}
        />
        <Button
          type="text"
          onClick={() => {
            setStatus(undefined);
            setLabel(undefined);
            setPage(1);
          }}
        >
          清除筛选
        </Button>
      </div>
      <div className="opinion-feed">
        {feedColumns.map((column, index) => (
          <div className="opinion-column" key={index}>
            {column.map((item) => (
              <article className="review-entry" key={item.review_id}>
                <div className="review-entry-head">
                  <div className="review-entry-label">
                    {item.classification?.labels.length
                      ? item.classification.labels.map((category) => (
                          <CategoryLabel key={category} category={category} />
                        ))
                      : '评论'}
                  </div>
                  <Button
                    type="text"
                    size="small"
                    aria-expanded={inlineReview === item.review_id}
                    onClick={() => void showEvidence(item, true)}
                  >
                    {inlineReview === item.review_id ? '收起原文' : '查看原文'}{' '}
                    <RightOutlined
                      className="review-entry-chevron"
                      aria-hidden
                    />
                  </Button>
                </div>
                {inlineReview === item.review_id && (
                  <section
                    className="inline-source"
                    aria-label="评论原文"
                    aria-busy={!detail}
                  >
                    {detail ? (
                      <>
                        <strong>当前评论</strong>
                        <p>{detail.focus.text}</p>
                        {detail.context.length > 0 && (
                          <details>
                            <summary>这条评论回复的上文</summary>
                            {detail.context.map((review) => (
                              <p key={review.review_id}>{review.text}</p>
                            ))}
                          </details>
                        )}
                      </>
                    ) : (
                      '正在读取原文…'
                    )}
                  </section>
                )}
                {item.quadruples.length ? (
                  <ul className="quote-list">
                    {item.quadruples.map((q) => (
                      <li key={q.quadruple_id}>
                        <span className={'feeling feeling-' + q.sentiment}>
                          {sentimentNames[q.sentiment]}
                        </span>
                        <div className="opinion-text">
                          <blockquote>{q.opinion}</blockquote>
                          <small>
                            {[
                              q.normalized_aspect ?? q.aspect,
                              q.normalized_target ?? q.target,
                              q.human_review || q.status !== 'accepted'
                                ? statuses[q.status]
                                : null,
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </small>
                        </div>
                        {reviewActions(q)}
                        {q.review_reasons.length > 0 && (
                          <p className="review-notice">
                            {opinionReviewMessage(q)}
                          </p>
                        )}
                      </li>
                    ))}
                  </ul>
                ) : status !== 'needs_review' ? (
                  <p className="no-opinion">
                    {item.classification?.normalized_text ||
                      '这条评论暂无可展示的观点。'}
                  </p>
                ) : null}
                {item.status !== 'accepted' &&
                  item.reasons.some(
                    (reason) => reason !== 'ATOS_REQUIRES_REVIEW',
                  ) && (
                    <div className="review-notice">
                      {statuses[item.status]} · {commentReviewMessage(item)}
                    </div>
                  )}
              </article>
            ))}
          </div>
        ))}
      </div>
      {!feedItems.length && (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={
            current && active(current)
              ? '处理完成的评论会出现在这里'
              : status || label
                ? '没有符合筛选条件的评论'
                : '暂无评论结果'
          }
        />
      )}
      <Pagination
        current={page}
        pageSize={20}
        total={total}
        onChange={setPage}
        hideOnSinglePage
        showSizeChanger={false}
      />
    </div>
  );

  return (
    <div className="panel-stack">
      {error && (
        <Alert
          type="error"
          showIcon
          title={error}
          closable
          onClose={() => setError('')}
        />
      )}
      <header className="page-head analysis-heading">
        <div>
          <h1 id="analysis-title">分析任务</h1>
          <p>每条已核对观点都可追溯到评论原文。</p>
        </div>
        <Space wrap>
          {runs.length > 0 && (
            <Button
              icon={<HistoryOutlined aria-hidden />}
              onClick={() => setHistoryOpen(true)}
            >
              历史任务
            </Button>
          )}
          <Button
            type="primary"
            icon={<PlusOutlined aria-hidden />}
            onClick={() => openTask('new')}
          >
            新建分析
          </Button>
        </Space>
      </header>
      {runsLoading && (
        <p className="workspace-loading" role="status">
          正在读取任务…
        </p>
      )}
      {!runsLoading && !runs.length && !error && (
        <Card className="workspace-card">
          <Empty
            className="workspace-empty"
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description="还没有分析任务，选择一批评论开始分析。"
          />
        </Card>
      )}
      <Drawer
        title="历史任务"
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        extra={
          <Button
            icon={<ReloadOutlined aria-hidden />}
            onClick={() => setRevision((value) => value + 1)}
          >
            刷新
          </Button>
        }
      >
        <div className="past-runs">
          {runs.map((run) => (
            <button
              type="button"
              key={run.run_id}
              aria-current={run.run_id === selected || undefined}
              onClick={() => {
                setHistoryOpen(false);
                window.location.hash = analysisAddress(run.run_id);
              }}
            >
              <strong>{displayDatasetName(run.dataset_name)}</strong>
              <span>
                {scopeNames[run.scope]} · {statuses[run.status]} ·{' '}
                {new Date(run.created_at).toLocaleString('zh-CN')}
              </span>
            </button>
          ))}
        </div>
      </Drawer>
      {current && (
        <>
          <section className="analysis-overview" aria-label="任务概况">
            <div className="run-cover">
              <div className="run-cover-heading">
                <div>
                  <span className="run-date">
                    {new Date(current.created_at).toLocaleDateString('zh-CN')} ·{' '}
                    {scopeNames[current.scope]}
                  </span>
                  <h2 title={current.dataset_name}>
                    {displayDatasetName(current.dataset_name)}
                  </h2>
                  <div className="run-state" data-status={current.status}>
                    <span>{statuses[current.status]}</span>
                    {current.is_mock && <span>模拟评论</span>}
                    {current.simulated && <span>模拟回答</span>}
                  </div>
                </div>
                {active(current) && (
                  <div
                    className="run-dial"
                    aria-label={
                      '已处理 ' +
                      current.processed_count +
                      ' / ' +
                      current.selected_count +
                      ' 条评论'
                    }
                  >
                    <Progress
                      type="circle"
                      size={96}
                      strokeWidth={7}
                      percent={
                        current.selected_count
                          ? (current.processed_count / current.selected_count) *
                            100
                          : 0
                      }
                      strokeColor="#b4b4ff"
                      railColor="#ffffff2b"
                      format={() => (
                        <span>
                          {current.processed_count}
                          <small> / {current.selected_count}</small>
                        </span>
                      )}
                    />
                    <span>评论处理进度</span>
                  </div>
                )}
              </div>
              <div className="run-cover-actions">
                {rechecked && (
                  <Button href={analysisAddress(rechecked.run_id)}>
                    查看重新核对的观点
                  </Button>
                )}
                {current.scope === 'extraction' &&
                  current.source_run_id &&
                  !sourceReport && (
                    <Button href={analysisAddress(current.source_run_id)}>
                      查看原分析记录
                    </Button>
                  )}
                {canContinue && (
                  <Button
                    disabled={running || busy}
                    onClick={() => openTask('continue')}
                  >
                    继续完整分析
                  </Button>
                )}
                {active(current) && (
                  <Button
                    loading={busy}
                    danger
                    onClick={() => void action('cancel')}
                  >
                    取消任务
                  </Button>
                )}
                {current.scope === 'analysis' &&
                  ['cancelled', 'interrupted', 'failed'].includes(
                    current.status,
                  ) && (
                    <Button
                      loading={busy}
                      onClick={() => void action('resume')}
                    >
                      继续上次的进度
                    </Button>
                  )}
              </div>
            </div>
            <div className="report-numbers">
              <div className="report-stat">
                <span className="report-stat-icon">
                  <CommentOutlined aria-hidden />
                </span>
                <div>
                  <strong>{current.selected_count}</strong>
                  <span>条评论</span>
                </div>
              </div>
              <div className="report-stat">
                <span className="report-stat-icon report-stat-icon--evidence">
                  <MessageOutlined aria-hidden />
                </span>
                <div>
                  <strong>{current.accepted_quadruple_count}</strong>
                  <span>条已核对观点</span>
                </div>
              </div>
              {(['needs_review', 'failed'] as const).map((state) => {
                const count =
                  state === 'failed'
                    ? current.failed_count
                    : current.needs_review_count;
                return (
                  count > 0 && (
                    <Button
                      size="small"
                      key={state}
                      onClick={() => {
                        setStatus(state);
                        setLabel(undefined);
                        setPage(1);
                        setResultTab('opinions');
                      }}
                    >
                      {count} 条{state === 'failed' ? '处理失败' : '待复核'}
                    </Button>
                  )
                );
              })}
            </div>
          </section>
          {latestEvent && active(current) && (
            <Typography.Text type="secondary" role="status">
              {latestEvent}
            </Typography.Text>
          )}
          {current.error_code && (
            <Alert
              type="warning"
              showIcon
              title={
                current.error_code.includes('402')
                  ? '模型服务余额不足，补充余额后可继续。'
                  : current.error_code.startsWith('PRODUCT_TITLE_')
                    ? current.error_code === 'PRODUCT_TITLE_INVALID_OUTPUT'
                      ? '商品标题拆解失败：模型返回的字段或原文引用无效。可重试本次任务。'
                      : current.error_code === 'PRODUCT_TITLE_INPUT_TOO_LONG'
                        ? '商品标题超出当前模型的输入上限。'
                        : '商品标题拆解调用失败，请检查模型服务后重试。'
                    : current.error_code.startsWith('EMBEDDING_') &&
                        current.processed_count === current.selected_count
                      ? '评论已处理，图表生成失败。可继续上次的进度。'
                      : current.error_code === 'COORDINATOR_BUDGET_EXHAUSTED'
                        ? '本次分析提前结束，可查看已完成的结果。'
                        : '任务已停止。请检查服务状态，再继续上次的进度。'
              }
            />
          )}
          {ready && current.accepted_quadruple_count === 0 && (
            <Alert
              type="info"
              title={
                current.effective_review_count === 0 &&
                current.failed_count === 0
                  ? '本次选取的评论中没有识别到有效体验或需求。'
                  : '尚无通过证据校验的功能观点，请查看复核或失败原因。'
              }
            />
          )}
          <Card className="workspace-card result-card">
            {sourceReport && resultTab === 'charts' && (
              <p className="report-origin">
                原分析 · {sourceReport.accepted_quadruple_count} 条已核对观点 ·{' '}
                {new Date(sourceReport.created_at).toLocaleDateString('zh-CN')}
              </p>
            )}
            <Tabs
              key={current.run_id}
              tabBarExtraContent={
                !active(current) && (
                  <Button
                    type="text"
                    icon={<DownloadOutlined aria-hidden />}
                    onClick={() => setExportOpen(true)}
                  >
                    <span className="analysis-export-label">导出</span>
                  </Button>
                )
              }
              activeKey={resultTab}
              animated={false}
              onChange={setResultTab}
              items={[
                {
                  key: 'opinions',
                  label: '观点与证据',
                  icon: <CommentOutlined aria-hidden />,
                  children: opinions,
                },
                ...(report?.analytics_id || current.scope !== 'extraction'
                  ? [
                      {
                        key: 'charts',
                        label: '图表',
                        icon: <LineChartOutlined aria-hidden />,
                        children: report?.analytics_id ? (
                          <AnalyticsPanel
                            key={report.analytics_id}
                            runId={report.run_id}
                            analyticsId={report.analytics_id}
                            onInspect={(reviewId, quadrupleId) =>
                              void showEvidence(
                                {
                                  review_id: reviewId,
                                  quadruple_id: quadrupleId,
                                },
                                false,
                                report.run_id,
                              )
                            }
                          />
                        ) : (
                          <Empty
                            description={
                              active(current)
                                ? '观点提取和主题分析完成后，这里会显示图表。'
                                : '本次任务尚未生成图表。'
                            }
                          />
                        ),
                      },
                    ]
                  : []),
                ...(current.extraction_variant === 'validated'
                  ? [
                      {
                        key: 'profiles',
                        label: '用户画像',
                        icon: <TeamOutlined aria-hidden />,
                        children: (
                          <NarrativesPanel
                            key={current.run_id}
                            runId={current.run_id}
                            revision={revision}
                            onInspect={(reviewId, quadrupleId) =>
                              void showEvidence({
                                review_id: reviewId,
                                quadruple_id: quadrupleId,
                              })
                            }
                          />
                        ),
                      },
                    ]
                  : []),
              ]}
            />
          </Card>
        </>
      )}
      {exportRun && (
        <Drawer
          title="导出分析结果"
          open={exportOpen}
          onClose={() => setExportOpen(false)}
          destroyOnHidden
        >
          <ExportsPanel key={exportRun.run_id} runId={exportRun.run_id} />
        </Drawer>
      )}
      <Drawer
        title={derived ? '继续完整分析' : '新建分析'}
        open={taskOpen}
        size="default"
        onClose={() => setTaskOpen(false)}
        closable={!busy}
        keyboard={!busy}
        mask={{ closable: !busy }}
        footer={
          <div className="drawer-actions">
            <Button
              type="primary"
              loading={busy}
              disabled={
                runsLoading || running || (derived ? !current : !datasetId)
              }
              onClick={() => void start(derived ? current : undefined)}
            >
              开始分析
            </Button>
          </div>
        }
      >
        <div className="panel-stack">
          {taskError && <Alert type="error" showIcon title={taskError} />}
          {running && (
            <Alert type="info" title="已有任务在运行，结束后可启动新任务。" />
          )}
          <Typography.Text type="secondary">
            分析会调用模型服务，可能产生费用。
          </Typography.Text>
          <Form layout="vertical" className="task-form">
            {derived ? (
              <Form.Item label="来源任务">
                <Typography.Text>
                  {current && displayDatasetName(current.dataset_name)} ·{' '}
                  {current?.selected_count} 条评论
                </Typography.Text>
              </Form.Item>
            ) : !visible && requestedDataset ? (
              <Form.Item label="评论数据">
                <strong>{displayDatasetName(requestedDataset.name)}</strong> ·{' '}
                {requestedDataset.count} 条评论
              </Form.Item>
            ) : (
              <Form.Item label="评论数据">
                <Select
                  aria-label="选择分析数据集"
                  placeholder="选择已导入的数据集"
                  notFoundContent="请先到评论库导入评论"
                  value={datasetId}
                  onChange={(id) => {
                    setDatasetId(id);
                    setStartKey(undefined);
                  }}
                  options={datasets.map((dataset) => ({
                    value: dataset.dataset_id,
                    label: `${displayDatasetName(dataset.name)}（${dataset.is_mock ? '模拟' : '真实'}，${dataset.review_count}条）`,
                  }))}
                />
              </Form.Item>
            )}
          </Form>
        </div>
      </Drawer>

      <Drawer
        title="观点证据与原文"
        size="large"
        open={Boolean(detail) && !inlineReview}
        onClose={() => setDetail(undefined)}
      >
        {detail && !inlineReview && (
          <Space orientation="vertical" size="large" style={{ width: '100%' }}>
            <section>
              <Typography.Title level={5}>当前评论</Typography.Title>
              {detailProduct && (
                <Typography.Text strong>
                  商品机型 · {detailProduct}
                </Typography.Text>
              )}
              {product && (
                <details className="disclosure">
                  <summary>查看商品标题拆解</summary>
                  <p>原始标题 · {detail.focus.target_hint}</p>
                  {Object.entries({
                    品牌: product.brand,
                    型号: product.model,
                    芯片: product.chipset,
                    运行内存: product.ram,
                    存储容量: product.storage,
                    颜色: product.color,
                    操作系统: product.operating_system,
                    卖点: product.selling_points.join('、'),
                  }).map(([label, value]) => (
                    <p key={label}>
                      {label} · {value || '未确定'}
                    </p>
                  ))}
                </details>
              )}
              <Typography.Paragraph
                style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
              >
                {detail.focus.text}
              </Typography.Paragraph>

              {detail.reasons.length > 0 && (
                <details className="disclosure">
                  <summary>为什么是{statuses[detail.status]}？</summary>
                  <p>{commentReviewMessage(detail)}</p>
                </details>
              )}
            </section>
            {detail.context.length > 0 && (
              <section>
                <Typography.Title level={5}>
                  这条评论回复的上文
                </Typography.Title>
                {detail.context.map((review) => (
                  <Card
                    size="small"
                    key={review.review_id}
                    title={
                      review.user_id && review.user_id === detail.focus.user_id
                        ? '同一作者的上文'
                        : '回复上文'
                    }
                  >
                    <Typography.Paragraph
                      style={{
                        whiteSpace: 'pre-wrap',
                        overflowWrap: 'anywhere',
                      }}
                    >
                      {review.text}
                    </Typography.Paragraph>
                  </Card>
                ))}
              </section>
            )}
            {[...detail.quadruples]
              .sort(
                (a, b) =>
                  Number(b.quadruple_id === focusedQuad) -
                  Number(a.quadruple_id === focusedQuad),
              )
              .map((quad) => (
                <Card
                  size="small"
                  key={quad.quadruple_id}
                  title={`“${quad.opinion}” · ${sentimentNames[quad.sentiment]}`}
                  extra={reviewActions(quad)}
                  className={
                    quad.quadruple_id === focusedQuad
                      ? 'focused-evidence'
                      : undefined
                  }
                >
                  <p>
                    <Space wrap>
                      <span>
                        功能 ·{' '}
                        {quad.normalized_aspect ?? quad.aspect ?? '未指明'}
                      </span>
                      <span>
                        评价对象 ·{' '}
                        {quad.normalized_target ?? quad.target ?? '未指明'}
                      </span>
                    </Space>
                  </p>
                  <Tag>{statuses[quad.status]}</Tag>
                  {quad.review_reasons.length > 0 && (
                    <Alert
                      type="warning"
                      title={opinionReviewMessage(
                        quad,
                        detail.focus.target_hint,
                      )}
                    />
                  )}
                  {quad.evidence.length > 0 && (
                    <details className="disclosure">
                      <summary>查看引用</summary>
                      {quad.evidence
                        .filter(
                          (e, i, all) =>
                            all.findIndex(
                              (other) =>
                                e.review_id === other.review_id &&
                                e.source === other.source &&
                                ((e.source === 'review_metadata' &&
                                  other.source === 'review_metadata' &&
                                  other.path === e.path) ||
                                  (e.source === 'review_text' &&
                                    other.source === 'review_text' &&
                                    other.start === e.start &&
                                    other.end === e.end)),
                            ) === i,
                        )
                        .map((e, i) => (
                          <p className="source-quote" key={i}>
                            <strong>
                              {e.source === 'review_metadata'
                                ? e.path === 'metadata.purchase_spec'
                                  ? '购买规格'
                                  : '商品信息'
                                : e.review_id === detail.focus.review_id
                                  ? '当前评论'
                                  : '回复上文'}
                            </strong>
                            {e.source === 'review_text' ? e.quote : e.value}
                          </p>
                        ))}
                    </details>
                  )}
                </Card>
              ))}
          </Space>
        )}
      </Drawer>
    </div>
  );
}
