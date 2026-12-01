import { useEffect, useRef, useState } from 'react';
import * as echarts from 'echarts/core';
import { ScatterChart } from 'echarts/charts';
import { GridComponent, TooltipComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import type { SpacePoint } from '@reviewlens/contracts';
import { palette } from '../appearance';

echarts.use([ScatterChart, GridComponent, TooltipComponent, CanvasRenderer]);
const themeColors = new Map([
  ['拍照', '#347d9b'],
  ['夜景拍摄', '#553c85'],
  ['视频拍摄', '#409fc2'],
  ['续航', '#31825a'],
  ['充电', '#c87c23'],
  ['散热', '#aa503b'],
  ['屏幕显示', '#9270bd'],
  ['性能', '#ce526a'],
  ['系统功能', '#475aad'],
  ['消息通知', '#964987'],
  ['音频', '#91652d'],
  ['震动', '#a68935'],
  ['重量手感', '#a4674d'],
  ['导航定位', '#237c78'],
  ['信号与网络', '#679ba0'],
  ['外观与设计', '#ca74a3'],
  ['整体体验', '#81883e'],
]);
export const sentimentColors = {
  positive: palette.positive,
  negative: palette.negative,
  neutral: palette.neutral,
};
export const sentimentNames = {
  positive: '正面',
  negative: '负面',
  neutral: '中性',
};
export function pointColor(point: SpacePoint, mode: 'sentiment' | 'theme') {
  if (mode === 'sentiment') return sentimentColors[point.sentiment];
  const color = themeColors.get(point.aspect);
  if (color) return color;
  // Demo data and older runs can have labels outside the current taxonomy.
  let hash = 0;
  for (const char of point.aspect)
    hash = (Math.imul(hash, 31) + char.codePointAt(0)!) >>> 0;
  return `hsl(${hash % 360}, 48%, 44%)`;
}
type Camera = {
  alpha: number;
  beta: number;
  distance: number;
  center: number[];
};
const initialCamera: Camera = {
  alpha: 22,
  beta: 35,
  distance: 200,
  center: [0, 0, 0],
};

export default function SpaceCanvas({
  points,
  allPoints,
  selected,
  mode,
  colorMode,
  reset,
  onPick,
  onUnavailable,
}: {
  points: SpacePoint[];
  allPoints: SpacePoint[];
  selected?: string;
  mode: 'space' | 'plane';
  colorMode: 'sentiment' | 'theme';
  reset: number;
  onPick: (point: SpacePoint) => void;
  onUnavailable: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const chart = useRef<echarts.ECharts | undefined>(undefined);
  const camera = useRef<Camera>({ ...initialCamera });
  const pick = useRef(onPick);
  pick.current = onPick;
  const fallback = useRef(onUnavailable);
  fallback.current = onUnavailable;
  const [ready, setReady] = useState(0);
  const pointer = useRef<{ x: number; y: number; moved: boolean } | undefined>(
    undefined,
  );
  const resetValue = useRef(reset);
  const focusValue = useRef<string | undefined>(undefined);

  useEffect(() => {
    let disposed = false;
    let observer: ResizeObserver | undefined;
    const node = host.current!;
    const lost = () => fallback.current();
    node.addEventListener('webglcontextlost', lost, true);
    async function start() {
      try {
        if (mode === 'space') {
          const canvas = document.createElement('canvas');
          const context =
            canvas.getContext('webgl2') || canvas.getContext('webgl');
          if (!context) {
            fallback.current();
            return;
          }
          context.getExtension('WEBGL_lose_context')?.loseContext();
          const [scatter, grid] = await Promise.all([
            import('echarts-gl/lib/chart/scatter3D/install'),
            import('echarts-gl/lib/component/grid3D/install'),
          ]);
          echarts.use([scatter.install, grid.install]);
        }
        if (disposed) return;
        const instance = echarts.init(node, undefined, {
          renderer: 'canvas',
          devicePixelRatio: Math.min(window.devicePixelRatio, 2),
        });
        chart.current = instance;
        instance.on('grid3dcamerachanged', (event: unknown) => {
          const value = event as Camera;
          camera.current = {
            alpha: value.alpha,
            beta: value.beta,
            distance: value.distance,
            center: [...value.center],
          };
        });
        instance.on('click', (event) => {
          if (pointer.current?.moved) return;
          const value = event.data as { point?: SpacePoint } | undefined;
          if (value?.point) pick.current(value.point);
        });
        observer = new ResizeObserver(() => instance.resize());
        observer.observe(node);
        setReady((value) => value + 1);
      } catch {
        if (!disposed) fallback.current();
      }
    }
    void start();
    return () => {
      disposed = true;
      observer?.disconnect();
      node.removeEventListener('webglcontextlost', lost, true);
      chart.current?.dispose();
      chart.current = undefined;
    };
  }, [mode]);

  useEffect(() => {
    const instance = chart.current;
    if (!instance) return;
    const resetting = resetValue.current !== reset;
    if (resetting) {
      camera.current = { ...initialCamera };
      focusValue.current = selected;
      resetValue.current = reset;
    }
    const extent = (axis: 'x' | 'y' | 'z') => {
      let maximum = 0;
      for (const point of allPoints)
        maximum = Math.max(maximum, Math.abs(point[axis]));
      return Math.max(maximum * 1.12, 0.05);
    };
    // Equal axis scales preserve the geometry of the stored display coordinates.
    const radius = Math.max(extent('x'), extent('y'), extent('z'));
    const axis = {
      type: 'value',
      min: -radius,
      max: radius,
      name: '',
      axisLabel: { show: false },
      axisTick: { show: false },
      axisLine: { lineStyle: { color: palette.controlBorder } },
      splitLine: { lineStyle: { color: palette.line } },
    };
    const data = points.map((point) => ({
      point,
      name: point.opinion,
      value:
        mode === 'space' ? [point.x, point.y, point.z] : [point.x, point.y],
      symbolSize: point.quadruple_id === selected ? 19 : 10,
      itemStyle: {
        color: pointColor(point, colorMode),
        opacity: point.quadruple_id === selected ? 1 : 0.85,
        borderColor:
          point.quadruple_id === selected ? palette.ink : palette.surface,
        borderWidth: point.quadruple_id === selected ? 2 : 0.5,
      },
    }));
    try {
      const option = {
        animation: false,
        backgroundColor: palette.chart,
        tooltip: {
          renderMode: 'richText',
          confine: true,
          formatter: (event: unknown) => {
            const p = (event as { data: { point: SpacePoint } }).data.point;
            return (
              p.aspect + ' · ' + (p.target ?? '对象未指明') + '\n' + p.opinion
            );
          },
        },
        ...(mode === 'space'
          ? {
              xAxis3D: axis,
              yAxis3D: axis,
              zAxis3D: axis,
              grid3D: {
                id: 'opinion-space',
                boxWidth: 100,
                boxHeight: 100,
                boxDepth: 100,
                environment: palette.chart,
                viewControl: {
                  ...camera.current,
                  autoRotate: false,
                  rotateSensitivity: 1,
                  zoomSensitivity: 1,
                  panSensitivity: 1,
                  animation: false,
                  minDistance: 60,
                  maxDistance: 450,
                },
                postEffect: { enable: false },
                temporalSuperSampling: { enable: false },
                light: { main: { intensity: 0 }, ambient: { intensity: 1 } },
              },
            }
          : {
              grid: { left: 24, right: 24, top: 18, bottom: 24 },
              xAxis: axis,
              yAxis: axis,
              dataZoom: [
                {
                  type: 'inside',
                  xAxisIndex: 0,
                  ...(resetting ? { start: 0, end: 100 } : {}),
                },
                {
                  type: 'inside',
                  yAxisIndex: 0,
                  ...(resetting ? { start: 0, end: 100 } : {}),
                },
              ],
            }),
        series: [
          {
            id: 'opinions',
            type: mode === 'space' ? 'scatter3D' : 'scatter',
            data,
            animation: false,
            emphasis: { label: { show: false }, itemStyle: { opacity: 1 } },
            label: { show: false },
          },
        ],
      };
      instance.setOption(option as echarts.EChartsCoreOption, {
        replaceMerge: ['series'],
      });
      if (mode === 'space' && selected && focusValue.current !== selected) {
        const point = points.find((p) => p.quadruple_id === selected);
        const model = (
          instance as unknown as {
            getModel: () => {
              getComponent: (type: string) => {
                coordinateSystem?: {
                  dataToPoint: (value: number[]) => number[];
                };
              };
            };
          }
        )
          .getModel()
          .getComponent('grid3D');
        const center =
          point &&
          model.coordinateSystem?.dataToPoint([point.x, point.y, point.z]);
        if (center) {
          camera.current = { ...camera.current, center: [...center] };
          instance.setOption({
            grid3D: { viewControl: { ...camera.current, animation: false } },
          } as echarts.EChartsCoreOption);
        }
      }
      focusValue.current = selected;
    } catch {
      fallback.current();
    }
  }, [points, allPoints, selected, mode, colorMode, reset, ready]);

  return (
    <div
      ref={host}
      className="space-canvas"
      role="img"
      aria-label={
        mode === 'space'
          ? '可拖动旋转的三维观点图，完整观点见下方列表'
          : '平面观点图，完整观点见下方列表'
      }
      data-mode={mode}
      onPointerDown={(event) => {
        pointer.current = { x: event.clientX, y: event.clientY, moved: false };
      }}
      onPointerMove={(event) => {
        const value = pointer.current;
        if (
          value &&
          event.buttons &&
          Math.hypot(event.clientX - value.x, event.clientY - value.y) > 6
        )
          value.moved = true;
      }}
      onPointerCancel={() => {
        if (pointer.current) pointer.current.moved = true;
      }}
    />
  );
}
