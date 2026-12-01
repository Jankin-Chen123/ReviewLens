import { displayDatasetName, type DatasetSelection } from '../dataset-name';
import { analysisAddress } from '../analysis-address';
import { useEffect, useRef, useState } from 'react';
import {
  ArrowRightOutlined,
  InboxOutlined,
  FolderOpenOutlined,
  UploadOutlined,
  ShoppingOutlined,
} from '@ant-design/icons';
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Drawer,
  Empty,
  Spin,
  Pagination,
  Form,
  Input,
  InputNumber,
  Radio,
  Select,
  Space,
  Table,
  Tag,
  Typography,
} from 'antd';
import { z } from 'zod';
import {
  datasetListSchema,
  jdCategoryLabels,
  jdQuotasSchema,
  previewResponseSchema,
  reviewListSchema,
} from '@reviewlens/contracts';
import type { ImportIssue, JdCategory, Review } from '@reviewlens/contracts';
import { apiRequest } from '../api/client';
import { normalizeContentExtractJson } from '../api/content-extract';

const jdPreviewSchema = previewResponseSchema.extend({
  collection_note: z.string(),
});
type Preview = z.infer<typeof previewResponseSchema>;
type DatasetList = z.infer<typeof datasetListSchema>;
type ReviewList = z.infer<typeof reviewListSchema>;
const importResponse = z.object({ dataset_id: z.string() });
const reviewColumns = [
  {
    title: '原文',
    dataIndex: 'text',
    render: (value: string, review: Review) => (
      <div className="review-text">
        {value || '（空文本）'}
        {review.created_at ||
        typeof review.metadata.jd_review_category === 'string' ||
        review.metadata.purchase_spec ||
        review.metadata.source_timestamp ? (
          <details className="source-ref">
            <summary>来源信息</summary>
            {typeof review.metadata.jd_review_category === 'string' &&
              Object.hasOwn(
                jdCategoryLabels,
                review.metadata.jd_review_category,
              ) && (
                <div>
                  京东分类 ·{' '}
                  {
                    jdCategoryLabels[
                      review.metadata.jd_review_category as JdCategory
                    ]
                  }
                </div>
              )}
            {review.created_at && (
              <div>
                {new Date(review.created_at).toLocaleDateString('zh-CN')}
              </div>
            )}
            {review.metadata.purchase_spec &&
            typeof review.metadata.purchase_spec === 'string' ? (
              <div>购买规格 · {review.metadata.purchase_spec}</div>
            ) : null}
            {typeof review.metadata.source_timestamp === 'string' && (
              <div>来源日期 · {review.metadata.source_timestamp}</div>
            )}
          </details>
        ) : null}
      </div>
    ),
  },
  {
    title: '商品标题 / 机型提示',
    dataIndex: 'target_hint',
    ellipsis: true,
    width: 140,
    render: (value: string | null) => value ?? '—',
  },
];

function IssueList({ title, items }: { title: string; items: ImportIssue[] }) {
  if (!items.length) return null;
  return (
    <Card size="small" title={`${title}（${items.length}）`}>
      <Table
        rowKey={(_, index) => String(index)}
        size="small"
        scroll={{ x: 420 }}
        dataSource={items}
        pagination={{ pageSize: 5, hideOnSinglePage: true }}
        columns={[
          {
            title: '位置',
            render: (_, item: ImportIssue) =>
              item.line
                ? `第 ${item.line} 行`
                : item.record_index
                  ? `第 ${item.record_index} 条`
                  : '文件',
          },
          { title: '原因', dataIndex: 'message' },
        ]}
      />
    </Card>
  );
}

export function DatasetsPage({
  visible,
  datasetRevision,
  onImported,
  onAnalyze,
}: {
  visible: boolean;
  datasetRevision: number;
  onImported: () => void;
  onAnalyze: (dataset: DatasetSelection) => void;
}) {
  const [datasets, setDatasets] = useState<DatasetList>();
  const [datasetPage, setDatasetPage] = useState(1);
  const [listLoading, setListLoading] = useState(true);
  const [importOpen, setImportOpen] = useState(false);
  const [imported, setImported] = useState<{
    id: string;
    count: number;
    name: string;
    note?: string;
  }>();
  const [preview, setPreview] = useState<Preview>();
  const [selected, setSelected] = useState<{ id: string; name: string }>();
  const [reviewPage, setReviewPage] = useState(1);
  const [reviews, setReviews] = useState<ReviewList>();
  const [reviewLoading, setReviewLoading] = useState(false);
  const [listError, setListError] = useState('');
  const [reviewError, setReviewError] = useState('');
  const [importError, setImportError] = useState('');
  const [busy, setBusy] = useState(false);
  const [source, setSource] = useState<'file' | 'jd'>('file');
  const [product, setProduct] = useState('');
  const [limit, setLimit] = useState<number | null>(40);
  const [byCategory, setByCategory] = useState(false);
  const [quotas, setQuotas] = useState<Record<JdCategory, number | null>>({
    positive: 20,
    neutral: 10,
    negative: 10,
  });
  const totalRequested = Object.values(quotas).reduce<number>(
    (sum, value) => sum + (value ?? 0),
    0,
  );
  const validCount = byCategory
    ? jdQuotasSchema.safeParse(quotas).success
    : limit !== null && Number.isInteger(limit) && limit >= 1 && limit <= 200;

  const [file, setFile] = useState<File>();
  const [format, setFormat] = useState<'json' | 'jsonl'>('json');
  const [name, setName] = useState('');
  const [isMock, setIsMock] = useState(false);
  const [skipInvalid, setSkipInvalid] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!visible) return;
    let disposed = false;
    setListLoading(true);
    setListError('');
    apiRequest(`/api/datasets?page=${datasetPage}`, datasetListSchema)
      .then((result) => {
        if (!disposed) setDatasets(result);
      })
      .catch((cause: Error) => {
        if (!disposed) setListError(cause.message);
      })
      .finally(() => {
        if (!disposed) setListLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [datasetPage, datasetRevision, visible]);
  useEffect(() => {
    if (!selected) return;
    let disposed = false;
    setReviewLoading(true);
    setReviewError('');
    apiRequest(
      `/api/datasets/${encodeURIComponent(selected.id)}/reviews?page=${reviewPage}`,
      reviewListSchema,
    )
      .then((result) => {
        if (!disposed) setReviews(result);
      })
      .catch((cause: Error) => {
        if (!disposed) setReviewError(cause.message);
      })
      .finally(() => {
        if (!disposed) setReviewLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [selected, reviewPage]);
  async function inspect() {
    if (!file) return;
    setBusy(true);
    setImportError('');
    setPreview(undefined);
    setSkipInvalid(false);
    try {
      if (file.size > 10 * 1024 * 1024) throw new Error('文件超过 10 MiB');
      const content = new TextDecoder('utf-8', {
        fatal: true,
        ignoreBOM: true,
      }).decode(await file.arrayBuffer());
      setPreview(
        await apiRequest('/api/datasets/preview', previewResponseSchema, {
          format,
          content:
            format === 'json'
              ? await normalizeContentExtractJson(content)
              : content,
          ...(format === 'jsonl'
            ? {
                dataset: {
                  name,
                  source: isMock ? 'mock' : 'manual_import',
                  is_mock: isMock,
                  collected_at: null,
                },
              }
            : {}),
        }),
      );
    } catch (cause) {
      setImportError(cause instanceof Error ? cause.message : '无法检查文件');
    } finally {
      setBusy(false);
    }
  }
  function openImport(next: 'file' | 'jd') {
    setSource(next);
    setPreview(undefined);
    setImportError('');

    setSkipInvalid(false);
    setImportOpen(true);
  }
  async function collect() {
    setBusy(true);
    setImportError('');

    setPreview(undefined);
    setSkipInvalid(false);
    try {
      const result = await apiRequest(
        '/api/datasets/collect/jd',
        jdPreviewSchema,
        byCategory ? { product, quotas } : { product, limit },
      );
      if (
        result.fatal ||
        result.errors.length ||
        !result.preview_token ||
        !result.accepted_count
      ) {
        throw new Error(result.errors[0]?.message || '本次没有可保存的评论。');
      }
      setPreview(result);
      await saveDataset(result, 'strict', result.collection_note);
    } catch (cause) {
      setImportError(cause instanceof Error ? cause.message : '京东采集失败');
    } finally {
      setBusy(false);
    }
  }
  async function saveDataset(
    preview: Preview,
    policy: 'strict' | 'skip_invalid',
    note?: string,
  ) {
    const result = await apiRequest('/api/datasets', importResponse, {
      preview_token: preview.preview_token,
      policy,
    });
    setImported({
      id: result.dataset_id,
      name: preview.dataset?.name ?? '已导入的评论',
      count: preview.accepted_count,
      note,
    });
    setImportOpen(false);
    setPreview(undefined);
    setFile(undefined);
    if (fileInput.current) fileInput.current.value = '';
    setName('');
    setIsMock(false);
    setDatasetPage(1);
    onImported();
  }
  async function confirmImport() {
    if (!preview?.preview_token) return;
    setBusy(true);
    setImportError('');
    try {
      await saveDataset(preview, skipInvalid ? 'skip_invalid' : 'strict');
    } catch (cause) {
      setImportError(cause instanceof Error ? cause.message : '导入失败');
    } finally {
      setBusy(false);
    }
  }
  return (
    <Space orientation="vertical" size="middle" className="content">
      {listError && <Alert type="error" showIcon title={listError} />}
      {imported && (
        <Alert
          className="import-complete"
          type="success"
          showIcon
          title={
            imported.note
              ? `已采集并保存 ${imported.count} 条评论`
              : `已导入 ${imported.count} 条评论`
          }
          description={imported.note}
          closable
          onClose={() => setImported(undefined)}
          action={
            <Button type="link" onClick={() => onAnalyze(imported)}>
              去分析 <ArrowRightOutlined aria-hidden />
            </Button>
          }
        />
      )}
      <header className="page-head library-heading">
        <div>
          <h1 id="workspace-title">评论库</h1>
          <p>导入文件或采集京东评价，选取一批评论开始分析。</p>
        </div>
        <Space wrap>
          <Button
            icon={<UploadOutlined aria-hidden />}
            onClick={() => openImport('file')}
          >
            导入评论
          </Button>
          <Button
            type="primary"
            icon={<ShoppingOutlined aria-hidden />}
            onClick={() => openImport('jd')}
          >
            采集京东评论
          </Button>
        </Space>
      </header>
      <div className="section-toolbar library-section-heading">
        <h2>
          数据集{' '}
          {datasets && <span className="count-label">{datasets.total}</span>}
        </h2>
      </div>
      <Card className="workspace-card library-board">
        {!listLoading && !listError && datasets?.total === 0 ? (
          <div className="workspace-empty">
            <span className="empty-icon">
              <InboxOutlined aria-hidden />
            </span>
            <h2>还没有数据集</h2>
            <p>导入 JSON 或 JSONL 文件，开始整理评论。</p>
          </div>
        ) : (
          <Spin spinning={listLoading}>
            <div className="library-grid">
              {datasets?.items.map((item) => (
                <article className="library-item" key={item.dataset_id}>
                  <div className="library-icon">
                    <FolderOpenOutlined aria-hidden />
                  </div>
                  <div className="library-card-name">
                    <h3 title={item.name}>{displayDatasetName(item.name)}</h3>
                    <p>
                      <strong>{item.review_count}</strong> 条评论
                      {item.is_mock && ' · 模拟评论'}
                    </p>
                  </div>
                  <div className="library-actions">
                    <Button
                      type="text"
                      size="small"
                      onClick={() => {
                        setReviews(undefined);
                        setReviewPage(1);
                        setSelected({ id: item.dataset_id, name: item.name });
                      }}
                    >
                      查看评论
                    </Button>
                    {item.latest_run_id ? (
                      <Button
                        type="link"
                        size="small"
                        href={analysisAddress(item.latest_run_id)}
                      >
                        查看分析 <ArrowRightOutlined aria-hidden />
                      </Button>
                    ) : (
                      <Button
                        type="link"
                        size="small"
                        onClick={() =>
                          onAnalyze({
                            id: item.dataset_id,
                            name: item.name,
                            count: item.review_count,
                          })
                        }
                      >
                        分析 <ArrowRightOutlined aria-hidden />
                      </Button>
                    )}
                  </div>
                </article>
              ))}
            </div>
            <Pagination
              current={datasetPage}
              total={datasets?.total ?? 0}
              pageSize={50}
              onChange={setDatasetPage}
              hideOnSinglePage
              showSizeChanger={false}
            />
          </Spin>
        )}
      </Card>
      <Drawer
        size="large"
        title={source === 'jd' ? '采集京东评论' : '导入评论'}
        open={importOpen}
        onClose={() => setImportOpen(false)}
        closable={!busy}
        keyboard={!busy}
        mask={{ closable: !busy }}
        footer={
          <div className="import-footer">
            {preview && preview.errors.length > 0 && !preview.fatal && (
              <Checkbox
                checked={skipInvalid}
                disabled={busy}
                onChange={(event) => setSkipInvalid(event.target.checked)}
              >
                已查看拒绝原因，明确跳过错误记录
              </Checkbox>
            )}
            <div className="drawer-actions">
              <Button disabled={busy} onClick={() => setImportOpen(false)}>
                关闭
              </Button>
              <Button
                type={preview ? 'default' : 'primary'}
                loading={busy && !preview}
                disabled={
                  busy ||
                  (source === 'jd'
                    ? !product.trim() || !validCount
                    : !file || (format === 'jsonl' && !name.trim()))
                }
                onClick={() => void (source === 'jd' ? collect() : inspect())}
              >
                {source === 'jd' ? '开始采集' : '检查文件'}
              </Button>
              {preview && (
                <Button
                  type="primary"
                  loading={busy}
                  disabled={
                    preview.fatal ||
                    !preview.accepted_count ||
                    (!!preview.errors.length && !skipInvalid)
                  }
                  onClick={() => void confirmImport()}
                >
                  确认导入 {preview.accepted_count} 条
                </Button>
              )}
            </div>
          </div>
        }
      >
        <div className="panel-stack">
          {importError && <Alert type="error" showIcon title={importError} />}
          <Form layout="vertical" className="task-form">
            {source === 'jd' ? (
              <>
                <Form.Item label="京东手机商品链接或编号" htmlFor="jd-product">
                  <Input
                    id="jd-product"
                    value={product}
                    placeholder="https://item.jd.com/100256502833.html"
                    disabled={busy}
                    onChange={(e) => {
                      setProduct(e.target.value);
                      setPreview(undefined);
                    }}
                  />
                </Form.Item>
                <Form.Item label="采集方式">
                  <Radio.Group
                    aria-label="采集方式"
                    value={byCategory}
                    disabled={busy}
                    onChange={(event) => {
                      setByCategory(event.target.value);
                      setPreview(undefined);
                    }}
                  >
                    <Radio.Button value={false}>按总数</Radio.Button>
                    <Radio.Button value={true}>按好中差评</Radio.Button>
                  </Radio.Group>
                </Form.Item>
                {byCategory ? (
                  <>
                    <Space wrap align="start">
                      {(Object.keys(jdCategoryLabels) as JdCategory[]).map(
                        (key) => (
                          <Form.Item
                            key={key}
                            label={jdCategoryLabels[key]}
                            htmlFor={'jd-' + key}
                          >
                            <InputNumber
                              id={'jd-' + key}
                              min={0}
                              max={200}
                              precision={0}
                              disabled={busy}
                              value={quotas[key]}
                              onChange={(value) => {
                                setQuotas((previous) => ({
                                  ...previous,
                                  [key]: value,
                                }));
                                setPreview(undefined);
                              }}
                            />
                          </Form.Item>
                        ),
                      )}
                    </Space>
                    <div>
                      <Typography.Text
                        type={validCount ? 'secondary' : 'danger'}
                        aria-live="polite"
                      >
                        合计 {totalRequested} 条。填 0 跳过该类，合计须为 1 至
                        200 条。
                      </Typography.Text>
                    </div>
                  </>
                ) : (
                  <Form.Item label="最多采集条数" htmlFor="jd-limit">
                    <InputNumber
                      id="jd-limit"
                      min={1}
                      max={200}
                      precision={0}
                      value={limit}
                      disabled={busy}
                      onChange={(value) => {
                        setLimit(value);
                        setPreview(undefined);
                      }}
                    />
                  </Form.Item>
                )}
                <Typography.Text type="secondary">
                  如需登录或验证，请在京东窗口完成。
                </Typography.Text>
                {busy && !preview && (
                  <Alert
                    type="info"
                    showIcon
                    title="正在读取京东评价，请保持采集窗口打开。"
                  />
                )}
              </>
            ) : (
              <>
                <Form.Item
                  label="选择评论文件"
                  htmlFor="review-import-file"
                  extra="支持 ReviewLens JSON、JSONL 和 ContentExtract 导出的京东 JSON，最多 2,000 条、10 MiB。"
                >
                  <input
                    id="review-import-file"
                    ref={fileInput}
                    aria-label="选择评论文件"
                    type="file"
                    accept=".json,.jsonl"
                    disabled={busy}
                    onChange={(event) => {
                      const next = event.target.files?.[0];
                      setFile(next);
                      if (next)
                        setFormat(
                          next.name.toLowerCase().endsWith('.jsonl')
                            ? 'jsonl'
                            : 'json',
                        );
                      setPreview(undefined);
                    }}
                  />
                </Form.Item>
                <details className="disclosure">
                  <summary>调整自动识别的文件格式</summary>
                  <Form.Item label="文件格式">
                    <Select
                      aria-label="文件格式"
                      disabled={busy}
                      value={format}
                      onChange={(value) => {
                        setFormat(value);
                        setPreview(undefined);
                      }}
                      options={[
                        { value: 'json', label: 'JSON（含数据集信息）' },
                        { value: 'jsonl', label: 'JSONL（每行一条评论）' },
                      ]}
                    />
                  </Form.Item>
                </details>
                {format === 'jsonl' && (
                  <>
                    <Form.Item label="数据集名称">
                      <Input
                        aria-label="数据集名称"
                        disabled={busy}
                        value={name}
                        onChange={(event) => {
                          setName(event.target.value);
                          setPreview(undefined);
                        }}
                      />
                    </Form.Item>
                    <Checkbox
                      disabled={busy}
                      checked={isMock}
                      onChange={(event) => {
                        setIsMock(event.target.checked);
                        setPreview(undefined);
                      }}
                    >
                      这是模拟数据
                    </Checkbox>
                  </>
                )}
              </>
            )}
          </Form>
          {preview && (
            <div className="panel-stack import-preview">
              <div className="section-heading">
                <h2>{source === 'jd' ? '采集结果' : '文件检查结果'}</h2>

                {preview.dataset && (
                  <Space wrap>
                    {preview.dataset.name}
                    <Tag color={preview.dataset.is_mock ? 'orange' : undefined}>
                      {preview.dataset.is_mock ? '模拟数据' : '真实数据导入'}
                    </Tag>
                  </Space>
                )}
              </div>
              <dl className="metric-grid">
                <div>
                  <dt>读取</dt>
                  <dd>{preview.total_records}</dd>
                </div>
                <div>
                  <dt>可导入</dt>
                  <dd>{preview.accepted_count}</dd>
                </div>
                <div>
                  <dt>拒绝</dt>
                  <dd>{preview.rejected_count}</dd>
                </div>
                <div>
                  <dt>合并重复</dt>
                  <dd>{preview.duplicate_count}</dd>
                </div>
              </dl>
              {preview.fatal && (
                <Alert type="error" title="文件无法导入，请修复后重新预检。" />
              )}
              <IssueList title="拒绝原因" items={preview.errors} />
              <IssueList title="导入提醒" items={preview.warnings} />
              {preview.reviews.length > 0 && (
                <Table<Review>
                  rowKey="review_id"
                  dataSource={preview.reviews}
                  columns={reviewColumns}

                  size="small"
                  pagination={{ pageSize: 5, hideOnSinglePage: true }}
                />
              )}
              <Typography.Text type="secondary">
                最多预览前 50 条，预检结果 15 分钟内有效。
              </Typography.Text>
            </div>
          )}
        </div>
      </Drawer>
      <Drawer
        size="large"
        title="评论原文"
        open={Boolean(selected)}
        onClose={() => setSelected(undefined)}
      >
        <div className="panel-stack">
          <Typography.Text strong>{selected?.name}</Typography.Text>
          {reviewError && <Alert type="error" showIcon title={reviewError} />}
          <Table
            rowKey="review_id"
            loading={reviewLoading}
            dataSource={reviews?.items}
            columns={[
              ...reviewColumns,
              {
                title: '提醒',
                dataIndex: 'import_warnings',
                render: (warnings: ImportIssue[]) =>
                  warnings.map((warning) => warning.message).join('；'),
              },
            ]}

            locale={{
              emptyText: (
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description="暂无评论"
                />
              ),
            }}
            pagination={{
              current: reviewPage,
              pageSize: 50,
              total: reviews?.total ?? 0,
              showSizeChanger: false,
              hideOnSinglePage: true,
              onChange: setReviewPage,
            }}
          />
        </div>
      </Drawer>
    </Space>
  );
}
