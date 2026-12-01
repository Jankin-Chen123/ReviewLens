import { useEffect, useRef } from 'react';
import * as echarts from 'echarts/core';
import { BarChart } from 'echarts/charts';
import {
  GridComponent,
  LegendComponent,
  TooltipComponent,
} from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import type { AnalyticsView } from '@reviewlens/contracts';
import { Card } from 'antd';
import { palette } from '../appearance';

echarts.use([
  BarChart,
  GridComponent,
  LegendComponent,
  TooltipComponent,
  CanvasRenderer,
]);
function Chart({
  option,
  label,
  rowCount,
}: {
  option: echarts.EChartsCoreOption;
  label: string;
  rowCount: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!ref.current) return;
    const chart = echarts.init(ref.current);
    chart.setOption(option);
    const resize = new ResizeObserver(() => chart.resize());
    resize.observe(ref.current);
    return () => {
      resize.disconnect();
      chart.dispose();
    };
  }, [option]);
  return (
    <div className="sentiment-chart-scroll">
      <div
        role="img"
        aria-label={label}
        ref={ref}
        style={{ height: Math.max(180, 84 + rowCount * 30) }}
      />
    </div>
  );
}
export default function AnalyticsCharts({ view }: { view: AnalyticsView }) {
  const bar = (
    rows: Array<{
      aspect?: string;
      target?: string | null;
      positive: number;
      negative: number;
      neutral: number;
    }>,
  ): echarts.EChartsCoreOption => ({
    animation: false,
    textStyle: { color: palette.muted },
    tooltip: {
      trigger: 'axis',
      renderMode: 'richText',
      axisPointer: { type: 'shadow', shadowStyle: { color: '#5145ba0d' } },
    },
    legend: { top: 1, icon: 'roundRect', itemWidth: 11, itemHeight: 8 },
    grid: { left: 96, right: 24, top: 34, bottom: 38 },
    xAxis: {
      type: 'value',
      minInterval: 1,
      name: '观点数',
      nameLocation: 'middle',
      nameGap: 22,
      splitLine: { lineStyle: { color: palette.line, type: 'dashed' } },
    },
    yAxis: {
      type: 'category',
      inverse: true,
      data: rows.map((row) => row.aspect ?? row.target ?? '机型未知'),
      axisLabel: { interval: 0, width: 85, overflow: 'truncate' },
      axisTick: { show: false },
      axisLine: { lineStyle: { color: palette.controlBorder } },
    },
    series: (
      [
        { key: 'positive', name: '正面', color: palette.positive },
        { key: 'negative', name: '负面', color: palette.negative },
        { key: 'neutral', name: '中性', color: palette.neutral },
      ] as const
    ).map((item) => ({
      name: item.name,
      type: 'bar',
      barMaxWidth: 16,
      stack: 'opinions',
      data: rows.map((row) => row[item.key]),
      itemStyle: { color: item.color },
    })),
  });
  return (
    <div className="chart-stack">
      <Card size="small" title="功能与情感">
        <Chart
          option={bar(view.aspect_sentiment)}
          label="按功能分组的情感观点数"
          rowCount={view.aspect_sentiment.length}
        />
      </Card>
      <Card size="small" title="商品机型与情感">
        <Chart
          option={bar(view.target_sentiment)}
          label="按商品机型分组的情感观点数"
          rowCount={view.target_sentiment.length}
        />
      </Card>
    </div>
  );
}
