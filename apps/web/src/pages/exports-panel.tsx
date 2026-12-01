import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Select, Space, Tag } from 'antd';
import {
  exportListSchema,
  exportResponseSchema,
  type ExportFile,
  type ExportSummary,
} from '@reviewlens/contracts';
import { apiRequest } from '../api/client';

const stageNames: Record<string, string> = {
  extraction: '提取',
  embedding: '观点比较',
  clustering: '主题分组',
  projection: '观点分布图',
  narratives: '画像与洞察',
};
const downloadNames: Record<string, string> = {
  'reviews.jsonl': '评论原文（逐行数据）',
  'classifications.jsonl': '评论分类',
  'quadruples.jsonl': '提取的观点',
  'reviews.csv': '评论表格',
  'quadruples.csv': '观点表格',
  'summary.md': '结果摘要',
  'manifest.json': '导出清单',
  'clusters.json': '主题分组',
  'projection.json': '观点分布图',
  'results.json': '完整分析结果',
  'profiles.json': '用户画像',
  'insights.json': '主题洞察',
  'versions.json': '分析设置',
};
export function ExportsPanel({ runId }: { runId: string }) {
  const [items, setItems] = useState<ExportSummary[]>([]);
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  const [downloading, setDownloading] = useState('');
  const [error, setError] = useState('');
  const requestKey = useRef(crypto.randomUUID());
  useEffect(() => {
    let disposed = false;
    apiRequest(
      `/api/runs/${encodeURIComponent(runId)}/exports`,
      exportListSchema,
    )
      .then((result) => {
        if (!disposed) {
          setItems(result.items);
          setSelected(result.items[0]?.export_id ?? '');
        }
      })
      .catch(() => {
        if (!disposed) setError('无法读取导出历史。');
      });
    return () => {
      disposed = true;
    };
  }, [runId]);
  const create = async () => {
    setBusy(true);
    setError('');
    try {
      const result = await apiRequest(
        `/api/runs/${encodeURIComponent(runId)}/exports`,
        exportResponseSchema,
        { idempotency_key: requestKey.current, include_csv: true },
      );
      setItems((previous) =>
        [
          result.export,
          ...previous.filter(
            (item) => item.export_id !== result.export.export_id,
          ),
        ].slice(0, 50),
      );
      setSelected(result.export.export_id);
      requestKey.current = crypto.randomUUID();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '导出失败。');
    } finally {
      setBusy(false);
    }
  };
  const download = async (file: ExportFile) => {
    setDownloading(file.artifact_id);
    setError('');
    try {
      const response = await fetch(
        `/api/artifacts/${encodeURIComponent(file.artifact_id)}`,
      );
      if (!response.ok)
        throw new Error('文件缺失、损坏或路径异常，无法下载；请检查本地存储。');
      const blob = await response.blob();
      if (blob.size !== file.byte_size)
        throw new Error('下载大小与清单不一致。');
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = file.filename;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '下载失败。');
    } finally {
      setDownloading('');
    }
  };
  const current = items.find((item) => item.export_id === selected);
  return (
    <section className="panel-stack" aria-label="结果导出">
      <Space orientation="vertical" size="middle" style={{ width: '100%' }}>
        <div className="section-toolbar">
          <Button
            type={current ? 'default' : 'primary'}
            onClick={() => void create()}
            loading={busy}
          >
            生成脱敏导出
          </Button>
        </div>
        <Alert
          type="warning"
          title="常见联系方式和链接已遮盖。分享前请检查原文中的姓名和地址。"
        />
        {error && <Alert type="error" title={error} />}
        {items.length > 0 && (
          <Select
            aria-label="导出历史"
            style={{ width: '100%', maxWidth: 500 }}
            value={selected}
            onChange={setSelected}
            options={items.map((item, index) => ({
              value: item.export_id,
              label: `${new Date(item.created_at).toLocaleString()} · ${index === 0 ? '最近一份' : `历史 ${index}`} · ${item.files.length}个文件`,
            }))}
          />
        )}
        {current && (
          <>
            <Space wrap>
              {current.missing_stages.length ? (
                current.missing_stages.map((stage) => (
                  <Tag color="orange" key={stage}>
                    未完整：{stageNames[stage] ?? stage}
                  </Tag>
                ))
              ) : (
                <Tag color="green">已包含各阶段结果</Tag>
              )}
            </Space>
            <Button
              type="primary"
              disabled={!!downloading}
              loading={downloading === current.bundle.artifact_id}
              onClick={() => void download(current.bundle)}
            >
              下载完整 ZIP
            </Button>
            <details className="disclosure">
              <summary>单独下载文件</summary>
              <div className="download-list">
                {current.files.map((file) => (
                  <Button
                    key={file.artifact_id}
                    disabled={!!downloading}
                    loading={downloading === file.artifact_id}
                    onClick={() => void download(file)}
                  >
                    {downloadNames[file.filename] ?? '分析数据文件'}
                  </Button>
                ))}
              </div>
            </details>
          </>
        )}
      </Space>
    </section>
  );
}
