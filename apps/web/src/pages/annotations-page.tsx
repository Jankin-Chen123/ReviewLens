import { analysisAddress } from '../analysis-address';
import { useEffect, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Pagination,
  Select,
  Space,
  Tag,
  Typography,
} from 'antd';
import { UploadOutlined, DownloadOutlined } from '@ant-design/icons';
import { z } from 'zod';
import {
  evaluationSchema,
  testSetDetailSchema,
  testSetSummarySchema,
  type Evaluation,
  type TestSetDetail,
} from '@reviewlens/contracts';
import { apiRequest } from '../api/client';
import { EvaluationReport, OpinionList } from './evaluation-report';
import { annotationIssueMessage } from './annotation-messages';

const setsSchema = z.object({ items: z.array(testSetSummarySchema) });
const progressNames: Record<string, string> = {
  queued: '排队中',
  running: '分析中',
  failed: '分析失败',
  interrupted: '分析已中断',
  cancelled: '分析已取消',
  completed: '评测完成',
  completed_with_issues: '评测完成，部分结果需核对',
};
const reviewStatuses: Record<string, string> = {
  failed: '处理失败',
  needs_review: '待复核',
  unprocessed: '未处理',
};
const percent = (value: number) => (value * 100).toFixed(1) + '%';

function TestReport({
  report,
}: {
  report: NonNullable<TestSetDetail['report']>;
}) {
  const [page, setPage] = useState(1);
  const { score, differences } = report;
  return (
    <article className="evaluation-report panel-stack" aria-label="评分结果">
      <h2>观点提取结果</h2>
      <div className="score-overview">
        <div className="score-feature">
          <span>综合分 F1</span>
          <strong>{score.meaningful ? percent(score.f1) : '—'}</strong>
          <small>
            {score.meaningful ? '按全部评论的观点合计' : '测试集没有参考观点'}
          </small>
        </div>
        <dl className="score-counts">
          {[
            ['精确率', score.tp + score.fp ? percent(score.precision) : '—'],
            ['召回率', score.meaningful ? percent(score.recall) : '—'],
            ['正确', score.tp],
            ['多提', score.fp],
            ['漏提', score.fn],
          ].map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      </div>
      <p>
        按评论逐条匹配功能、对象、观点和情感，每条标准答案最多匹配一次。只有通过原文校验的产品输出参与匹配。
        {report.matching_rule === 'diaasq-compact-v1' &&
          'DiaASQ 比对时忽略分词空格，差错明细保留原文。'}
      </p>
      <h3>逐条差错（{differences.length}）</h3>
      {!differences.length && <p>本次没有多提、漏提或处理异常的评论。</p>}
      {differences.slice((page - 1) * 10, page * 10).map((row) => (
        <Card key={row.review_id} size="small" title={row.review_id}>
          <p>{row.text}</p>
          {reviewStatuses[row.status] && (
            <Tag>{reviewStatuses[row.status]}</Tag>
          )}
          <OpinionList title="漏提的标准答案" values={row.missed} />
          <OpinionList title="多提的产品观点" values={row.extra} />
        </Card>
      ))}
      <Pagination
        current={page}
        pageSize={10}
        total={differences.length}
        onChange={setPage}
        hideOnSinglePage
        showSizeChanger={false}
      />
    </article>
  );
}

export function AnnotationsPage({
  onImported,
  onRunChange,
}: {
  onImported: () => void;
  onRunChange: (id: string | undefined) => void;
}) {
  const [sets, setSets] = useState<z.infer<typeof setsSchema>['items']>([]);
  const [id, setId] = useState('');
  const [detail, setDetail] = useState<TestSetDetail>();
  const [version, refresh] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState<Evaluation[]>([]);
  const [archive, setArchive] = useState<string>();
  const fileInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    let live = true;
    apiRequest('/api/test-sets', setsSchema)
      .then(({ items }) => {
        if (live) {
          setSets(items);
          setId((value) => value || items[0]?.dataset_id || '');
        }
      })
      .catch((cause: Error) => {
        if (live) setError(cause.message);
      });
    apiRequest(
      '/api/evaluations',
      z.object({ items: z.array(evaluationSchema) }),
    )
      .then(({ items }) => {
        if (live) setHistory(items);
      })
      .catch((cause: Error) => {
        if (live) setError(cause.message);
      });
    return () => {
      live = false;
    };
  }, []);
  useEffect(() => {
    if (!id) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const result = await apiRequest(
          '/api/test-sets/' + encodeURIComponent(id),
          testSetDetailSchema,
        );
        if (!live) return;
        setDetail(result);
        if (result.run && ['running', 'queued'].includes(result.run.status))
          timer = setTimeout(() => void load(), 1500);
      } catch (cause) {
        if (live) setError((cause as Error).message);
      }
    }
    void load();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [id, version]);
  async function upload(file: File) {
    setBusy(true);
    setError('');
    try {
      if (file.size > 10 * 1024 * 1024)
        throw new Error('请选择小于或等于 10 MiB 的 JSON 文件。');
      let input: unknown;
      try {
        input = JSON.parse((await file.text()).replace(/^\uFEFF/, ''));
      } catch {
        throw new Error('无法读取 JSON，请对照文件示例检查格式。');
      }
      const result = await apiRequest(
        '/api/test-sets',
        testSetSummarySchema,
        input,
      );
      setSets((previous) => [
        result,
        ...previous.filter((item) => item.dataset_id !== result.dataset_id),
      ]);
      setId(result.dataset_id);
      refresh((value) => value + 1);
      onImported();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function analyze(restartRunId?: string) {
    setBusy(true);
    setError('');
    try {
      const updated = await apiRequest(
        '/api/test-sets/' + encodeURIComponent(id) + '/analyze',
        testSetDetailSchema,
        { restart_run_id: restartRunId },
      );
      setDetail(updated);
      refresh((value) => value + 1);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const current = detail?.dataset_id === id ? detail : undefined;
  const run = current?.run;
  useEffect(() => {
    onRunChange(run?.run_id);
  }, [run?.run_id, onRunChange]);
  const stopped =
    run && ['cancelled', 'failed', 'interrupted'].includes(run.status);
  const historical = history.find((item) => item.evaluation_id === archive);
  return (
    <div className="panel-stack">
      {error && (
        <Alert
          type="error"
          showIcon
          title={error}
          action={
            <Button
              size="small"
              onClick={() => {
                setError('');
                refresh((v) => v + 1);
              }}
            >
              刷新
            </Button>
          }
        />
      )}
      <section
        className="evaluation-setup panel-stack"
        aria-labelledby="test-set-title"
      >
        <div className="section-toolbar">
          <h2 id="test-set-title">带标准答案的测试集</h2>
          <Space wrap>
            <Button
              icon={<DownloadOutlined />}
              href="/test-set-example.json"
              download="test-set-example.json"
            >
              下载 JSON 示例
            </Button>
            <Button
              type="primary"
              icon={<UploadOutlined />}
              loading={busy}
              onClick={() => fileInput.current?.click()}
            >
              导入测试集
            </Button>
          </Space>
        </div>
        <input
          ref={fileInput}
          aria-label="测试集文件"
          type="file"
          accept=".json,application/json"
          hidden
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (file) void upload(file);
          }}
        />
        <p className="evaluation-description">
          每条评论需附上标准答案。产品会用评论原文和回复上文做完整分析，再将提取结果与答案比对。
        </p>
        {!!sets.length && (
          <Select
            aria-label="选择测试集"
            value={id || undefined}
            disabled={busy}
            onChange={(value) => {
              setId(value);
              setError('');
            }}
            options={sets.map((item) => ({
              value: item.dataset_id,
              label:
                item.name +
                ' · ' +
                item.review_count +
                ' 条评论 · ' +
                item.answer_count +
                ' 条参考观点',
            }))}
          />
        )}
        {current && (
          <Card className="evaluation-run" size="small">
            <Space wrap>
              {current.is_mock && <Tag>模拟评论</Tag>}
              {run?.simulated && <Tag>模拟模型</Tag>}
              {run && (
                <span role="status">
                  {progressNames[run.status]} · 已处理 {run.processed_count} /{' '}
                  {run.selected_count} 条评论
                </span>
              )}
              {run && (
                <Button href={analysisAddress(run.run_id)}>查看本次分析</Button>
              )}
              {(!run || stopped) && (
                <>
                  <Button
                    type="primary"
                    loading={busy}
                    onClick={() => void analyze()}
                  >
                    {stopped ? '继续分析并评分' : '开始分析并评分'}
                  </Button>
                  {stopped && run && (
                    <Button
                      disabled={busy}
                      onClick={() => void analyze(run.run_id)}
                    >
                      从头重新分析
                    </Button>
                  )}
                  <Typography.Text type="secondary">
                    分析会调用模型服务，可能产生费用。
                  </Typography.Text>
                </>
              )}
            </Space>
            {run?.error_code && <p>{annotationIssueMessage(run.error_code)}</p>}
          </Card>
        )}
      </section>
      {current?.report && <TestReport key={id} report={current.report} />}
      {!!history.length && (
        <details className="disclosure">
          <summary>历史评分报告</summary>
          <Select
            aria-label="历史评分报告"
            placeholder="选择历史报告"
            value={archive}
            onChange={setArchive}
            options={history.map((item) => ({
              value: item.evaluation_id,
              label:
                new Date(item.created_at).toLocaleString() +
                ' · ' +
                item.coverage.total_reviews +
                ' 条评论',
            }))}
          />
          {historical && (
            <EvaluationReport
              key={historical.evaluation_id}
              result={historical}
            />
          )}
        </details>
      )}
    </div>
  );
}
