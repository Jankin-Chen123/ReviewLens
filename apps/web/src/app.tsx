import type { DatasetSelection } from './dataset-name';
import {
  lazy,
  Suspense,
  useEffect,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  BarChartOutlined,
  DownOutlined,
  DatabaseOutlined,
  FormOutlined,
  SettingOutlined,
} from '@ant-design/icons';
import {
  Alert,
  Button,
  ConfigProvider,
  Descriptions,
  Drawer,
  Dropdown,
  Space,
  Spin,
  Tag,
  Typography,
} from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { capabilitiesSchema, type Capabilities } from '@reviewlens/contracts';
import { z } from 'zod';
import { DatasetsPage } from './pages/datasets-page';
import { AnalysisPage } from './pages/analysis-page';
import { AnnotationsPage } from './pages/annotations-page';
import { analysisAddress } from './analysis-address';
import { apiRequest } from './api/client';
import { interfaceFont, palette } from './appearance';

const ExampleSpace = lazy(() =>
  import('./pages/opinion-space').then((module) => ({
    default: module.OpinionSpace,
  })),
);
const serviceLabels = {
  not_configured: '未配置',
  invalid: '配置有误',
  unverified: '待验证',
  available: '可用',
  failed: '失败',
};

const pages = {
  datasets: {
    label: '评论库',
    icon: DatabaseOutlined,
  },
  analysis: {
    label: '分析任务',
    icon: BarChartOutlined,
  },
  annotations: {
    label: '质量评测',
    icon: FormOutlined,
  },
};

type Page = keyof typeof pages;

const reducedMotionQuery = '(prefers-reduced-motion: reduce)';

function subscribeToMotionPreference(callback: () => void) {
  const preference = window.matchMedia(reducedMotionQuery);
  preference.addEventListener('change', callback);
  return () => preference.removeEventListener('change', callback);
}

function prefersReducedMotion() {
  return window.matchMedia(reducedMotionQuery).matches;
}

function pageFromAddress(): Page {
  const section = window.location.hash.slice(1).split('?')[0];
  return section === 'analysis' || section === 'annotations'
    ? section
    : 'datasets';
}

function runFromAddress() {
  return (
    new URLSearchParams(window.location.hash.split('?')[1]).get('run') ||
    undefined
  );
}

export function App() {
  const reduceMotion = useSyncExternalStore(
    subscribeToMotionPreference,
    prefersReducedMotion,
  );
  const [page, setPage] = useState<Page>(pageFromAddress);
  const [visited, setVisited] = useState<Partial<Record<Page, boolean>>>({
    [page]: true,
  });
  const [datasetRevision, setDatasetRevision] = useState(0);
  const [analysisRunId, setAnalysisRunId] = useState(runFromAddress);
  const [evaluationRunId, setEvaluationRunId] = useState<string>();
  const [analysisDataset, setAnalysisDataset] = useState<DatasetSelection>();
  const [exampleOpen, setExampleOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [capabilities, setCapabilities] = useState<Capabilities>();
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    const syncPage = () => {
      const next = pageFromAddress();
      if (next === 'analysis') setAnalysisRunId(runFromAddress());
      setAnalysisDataset(undefined);
      setPage(next);
      setVisited((previous) => ({ ...previous, [next]: true }));
      window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', syncPage);
    return () => window.removeEventListener('hashchange', syncPage);
  }, []);

  function navigate(next: Page) {
    if (next !== page) window.location.hash = next;
  }

  async function checkServices() {
    setChecking(true);
    setError('');
    try {
      const result = await apiRequest(
        '/api/settings/check',
        z.object({ capabilities: capabilitiesSchema }),
        { services: ['llm', 'embedding'] },
      );
      setCapabilities(result.capabilities);
    } catch {
      setError('无法完成模型检查，请查看配置与本地服务状态。');
    } finally {
      setChecking(false);
    }
  }

  useEffect(() => {
    fetch('/api/settings/capabilities')
      .then(async (response) => {
        if (!response.ok) throw new Error('无法读取服务状态');
        const body = await response.json();
        setCapabilities(capabilitiesSchema.parse(body.data));
      })
      .catch(() => setError('无法连接本地服务，请检查服务是否已启动。'));
  }, []);

  return (
    <ConfigProvider
      locale={zhCN}
      wave={{ disabled: true }}
      theme={{
        token: {
          colorPrimary: palette.accent,
          colorLink: palette.accent,
          colorText: palette.ink,
          colorTextSecondary: palette.muted,
          colorTextPlaceholder: '#626d83',
          colorBorder: palette.controlBorder,
          colorBorderSecondary: palette.line,
          colorBgContainer: palette.surface,
          colorBgElevated: palette.surface,
          borderRadius: 10,
          controlHeight: 40,
          motion: !reduceMotion,
          motionDurationFast: '0.12s',
          motionDurationMid: '0.18s',
          motionDurationSlow: '0.24s',
          motionEaseOut: 'cubic-bezier(0.23, 1, 0.32, 1)',
          fontFamily: interfaceFont,
        },
        components: {
          Button: {
            primaryShadow: 'none',
            defaultShadow: 'none',
            fontWeight: 550,
          },
          Table: {
            headerBg: palette.subtle,
            headerColor: palette.muted,
            rowHoverBg: '#f2f2fc',
          },
          Card: { headerHeight: 56 },
          Tabs: { horizontalItemGutter: 6, titleFontSize: 14 },
        },
      }}
    >
      <div className="shell">
        <aside className="workspace-sidebar" aria-label="ReviewLens">
          <div className="brand">
            <img src="/ReviewLens-icon.png" width={36} height={36} alt="" />
            <div>
              <strong>ReviewLens</strong>
              <span>手机评论分析</span>
            </div>
          </div>
          <nav className="workspace-nav" aria-label="工作区">
            {(['datasets', 'analysis'] as const).map((key) => {
              const { icon: Icon, label } = pages[key];
              return (
                <button
                  key={key}
                  type="button"
                  className="workspace-nav-item"
                  aria-current={key === page ? 'page' : undefined}
                  onClick={() => {
                    if (
                      key === 'analysis' &&
                      page === 'annotations' &&
                      evaluationRunId
                    )
                      window.location.hash = analysisAddress(evaluationRunId);
                    else if (
                      key === 'analysis' &&
                      page !== 'analysis' &&
                      analysisRunId
                    )
                      window.location.hash = analysisAddress(analysisRunId);
                    else navigate(key);
                  }}
                >
                  <Icon aria-hidden />
                  <span>{label}</span>
                </button>
              );
            })}
            <Dropdown
              trigger={['click']}
              menu={{
                items: [
                  { key: 'example', label: '体验示例' },
                  { key: 'evaluation', label: '质量评测' },
                  { key: 'service', label: '模型服务' },
                ],
                onClick: ({ key }) => {
                  if (key === 'service') setSettingsOpen(true);
                  else if (key === 'example') setExampleOpen(true);
                  else navigate('annotations');
                },
              }}
            >
              <button
                type="button"
                className="workspace-nav-item"
                aria-haspopup="menu"
                aria-current={page === 'annotations' ? 'page' : undefined}
              >
                <SettingOutlined aria-hidden />
                <span>工具</span>
                <DownOutlined className="nav-caret" aria-hidden />
              </button>
            </Dropdown>
          </nav>
        </aside>
        <div className="workspace">
          <main
            className="workspace-main"
            aria-labelledby={
              page === 'analysis'
                ? 'analysis-title'
                : page === 'datasets'
                  ? 'workspace-title'
                  : 'evaluation-title'
            }
          >
            {page === 'annotations' && (
              <header className="page-head evaluation-heading">
                <div>
                  <h1 id="evaluation-title">{pages[page].label}</h1>
                  <p>通过精确率、召回率和 F1 衡量观点提取结果。</p>
                </div>
              </header>
            )}
            <div hidden={page !== 'datasets'}>
              <DatasetsPage
                visible={page === 'datasets'}
                datasetRevision={datasetRevision}
                onImported={() => setDatasetRevision((value) => value + 1)}
                onAnalyze={(dataset) => {
                  setAnalysisDataset(dataset);
                  setVisited((previous) => ({ ...previous, analysis: true }));
                }}
              />
            </div>
            {visited.analysis && (
              <div hidden={page !== 'analysis'}>
                <AnalysisPage
                  datasetRevision={datasetRevision}
                  visible={page === 'analysis'}
                  requestedRunId={analysisRunId}
                  requestedDataset={analysisDataset}
                />
              </div>
            )}
            {visited.annotations && (
              <div hidden={page !== 'annotations'}>
                <AnnotationsPage
                  onRunChange={setEvaluationRunId}
                  onImported={() => setDatasetRevision((value) => value + 1)}
                />
              </div>
            )}
          </main>
        </div>
      </div>
      <Drawer
        title="体验观点空间"
        size="large"
        open={exampleOpen}
        onClose={() => setExampleOpen(false)}
        destroyOnHidden
      >
        <Suspense fallback={<p>正在打开示例…</p>}>
          <ExampleSpace example />
        </Suspense>
      </Drawer>
      <Drawer
        title="模型服务"
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        size="default"
      >
        <Space orientation="vertical" size="middle" className="content">
          {error && <Alert type="error" showIcon title={error} />}
          {!capabilities && !error && <Spin />}
          {capabilities && (
            <Descriptions column={1} layout="vertical" bordered size="small">
              {(['llm', 'embedding'] as const).map((key) => {
                const service = capabilities[key];
                return (
                  <Descriptions.Item
                    key={key}
                    label={key === 'llm' ? '评论理解服务' : '相似观点分组服务'}
                  >
                    <Tag
                      color={
                        service.status === 'available' ? 'green' : undefined
                      }
                    >
                      {serviceLabels[service.status]}
                    </Tag>
                    {service.checked_at && (
                      <div className="service-check-time">
                        最近检查{' '}
                        {new Date(service.checked_at).toLocaleString('zh-CN', {
                          timeZone: 'Asia/Shanghai',
                        })}
                      </div>
                    )}
                    {service.error_code && (
                      <Typography.Text type="danger">
                        暂时无法连接，请检查服务配置或余额。
                      </Typography.Text>
                    )}
                  </Descriptions.Item>
                );
              })}
            </Descriptions>
          )}

          <Button loading={checking} onClick={() => void checkServices()}>
            检查模型服务（会产生调用）
          </Button>
        </Space>
      </Drawer>
    </ConfigProvider>
  );
}
