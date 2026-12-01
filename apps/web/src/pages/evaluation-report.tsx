import { Alert, Pagination, Tag } from 'antd';
import {
  CheckCircleOutlined,
  MinusCircleOutlined,
  PlusCircleOutlined,
} from '@ant-design/icons';
import type { Evaluation } from '@reviewlens/contracts';
import { useState } from 'react';
import { z } from 'zod';
import { eligibilityMessage } from './annotation-messages';
import {
  extractionVariantNames,
  predictionPolicyNames,
} from './experiment-names';

const percent = (value: number) => (value * 100).toFixed(1) + '%';
const groupNames: Record<string, string> = {
  context_dependent: '需要结合上文',
  sentence_only: '只看本条即可理解',
  multiple_opinions: '含多个观点',
  single_opinion: '只含一个观点',
  unknown_target: '有观点未指明对象',
};
const statusNames: Record<string, string> = {
  accepted: '已处理',
  failed: '处理失败',
  needs_review: '等待复核',
  unprocessed: '未处理',
};
const opinionSchema = z.object({
  aspect: z.string().nullable(),
  target: z.string().nullable(),
  opinion: z.string(),
  sentiment: z.enum(['positive', 'negative', 'neutral']),
});

export function OpinionList({
  title,
  values,
}: {
  title: string;
  values: unknown[];
}) {
  return (
    <section>
      <h4>
        {title} · {values.length}
      </h4>
      {values.length === 0 ? (
        <p>无</p>
      ) : (
        <ul>
          {values.map((value, index) => {
            const item = opinionSchema.safeParse(value);
            if (!item.success)
              return <li key={index}>此条记录缺少可展示的观点字段</li>;
            const { aspect, target, opinion, sentiment } = item.data;
            return (
              <li key={index}>
                <strong>“{opinion}”</strong>
                <small>
                  {[
                    aspect ?? '功能未指明',
                    target ?? '对象未指明',
                    { positive: '正面', negative: '负面', neutral: '中性' }[
                      sentiment
                    ],
                  ].join(' · ')}
                </small>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function EvaluationReport({ result }: { result: Evaluation }) {
  const [page, setPage] = useState(1);
  const { strict, coverage } = result;
  return (
    <article className="evaluation-report panel-stack" aria-label="评分结果">
      <div className="section-toolbar">
        <h2>观点提取结果</h2>
        <Tag color={result.formal_eligible ? 'blue' : 'orange'}>
          {result.formal_eligible ? '满足正式评测前提' : '仅供试评'}
        </Tag>
      </div>
      <div className="score-overview">
        <div className="score-feature">
          <span>观点提取综合分</span>
          <strong>{strict.meaningful ? percent(strict.f1) : '—'}</strong>
          <small>
            {strict.meaningful
              ? '同时衡量找得准、找得全的程度'
              : '本批没有参考观点，无法评价提取效果'}
          </small>
        </div>
        <dl className="score-counts">
          <div>
            <dt>
              <CheckCircleOutlined aria-hidden /> 正确提取
            </dt>
            <dd>
              {strict.tp}
              <small> 条</small>
            </dd>
          </div>
          <div>
            <dt>
              <PlusCircleOutlined aria-hidden /> 多提取
            </dt>
            <dd>
              {strict.fp}
              <small> 条</small>
            </dd>
          </div>
          <div>
            <dt>
              <MinusCircleOutlined aria-hidden /> 漏提取
            </dt>
            <dd>
              {strict.fn}
              <small> 条</small>
            </dd>
          </div>
        </dl>
      </div>
      <p className="score-caption">
        已处理 {coverage.processed_reviews} / {coverage.total_reviews} 条评论。{' '}
        {result.is_mock && '使用模拟评论。'}
        {result.simulated && '分析回答来自模拟服务。'}
      </p>
      {result.prediction_policy === 'raw_structured_unvalidated' && (
        <Alert
          showIcon
          type="info"
          title="本次对照使用模型的原始回答，观点尚未核对原文。"
        />
      )}
      <section className="section-heading" aria-label="逐条核对">
        <h3>
          需要核对的评论{' '}
          <span className="count-label">{result.errors.length}</span>
        </h3>
        {result.errors.length === 0 ? (
          <p>本次没有多提、漏提或处理异常的评论。</p>
        ) : (
          result.errors.slice((page - 1) * 8, page * 8).map((row, index) => {
            const example = opinionSchema.safeParse(
              row.false_negatives[0] ?? row.false_positives[0],
            );
            return (
              <details className="score-error" key={row.review_id}>
                <summary>
                  <strong>
                    {example.success
                      ? '“' + example.data.opinion + '”'
                      : '需核对的评论 ' + ((page - 1) * 8 + index + 1)}
                  </strong>
                  <span>
                    {statusNames[row.processing_status] ?? '请核对处理状态'} ·
                    多提 {row.strict.fp} · 漏提 {row.strict.fn}
                  </span>
                </summary>
                <div className="score-differences">
                  <OpinionList
                    title="模型多提取的观点"
                    values={row.false_positives}
                  />
                  <OpinionList
                    title="参考答案中漏掉的观点"
                    values={row.false_negatives}
                  />
                </div>
              </details>
            );
          })
        )}
        {result.errors.length > 8 && (
          <Pagination
            current={page}
            pageSize={8}
            total={result.errors.length}
            showSizeChanger={false}
            onChange={setPage}
          />
        )}
      </section>
      <details className="disclosure">
        <summary>评分方法与分组指标</summary>
        <p>
          综合分同时考虑提取的观点有多准确，以及参考答案中的观点找到了多少。
          {result.formal_eligible
            ? '满足已记录的正式评测前提，人工答案质量仍需复核。'
            : result.eligibility_reasons.map(eligibilityMessage).join('、') +
              '。'}
        </p>
        <p>
          {extractionVariantNames[result.extraction_variant]} ·{' '}
          {predictionPolicyNames[result.prediction_policy]}
        </p>
        <p>
          功能、对象、观点原文和情感均匹配才计为正确。每条参考观点最多命中一次，未处理评论也计入评测。
        </p>
        <dl className="report-facts">
          {[
            [
              '提取的观点中，多少是正确的',
              strict.tp + strict.fp ? percent(strict.precision) : '无预测观点',
            ],
            [
              '参考答案中的观点，找到了多少',
              strict.meaningful ? percent(strict.recall) : '无参考观点',
            ],
            [
              '统一功能和机型名称后的综合分',
              result.normalized.meaningful
                ? percent(result.normalized.f1)
                : '无参考观点',
            ],
            ['有效评论识别综合分', percent(result.classification.validity.f1)],
            [
              '六类评论的平均综合分',
              percent(result.classification.macro_label_f1),
            ],
            [
              '参与评分 / 通过证据检查的观点',
              (coverage.scored_prediction_count ??
                coverage.accepted_prediction_count) +
                ' / ' +
                coverage.accepted_prediction_count,
            ],
            [
              '失败 / 待复核 / 未处理评论',
              [
                coverage.failed_reviews,
                coverage.needs_review_reviews,
                coverage.unprocessed_reviews,
              ].join(' / '),
            ],
          ].map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <table className="report-table">
          <thead>
            <tr>
              <th>评论分组</th>
              <th>评论数</th>
              <th>综合得分</th>
            </tr>
          </thead>
          <tbody>
            {result.groups.map((row) => (
              <tr key={row.group}>
                <td>{groupNames[row.group] ?? row.group}</td>
                <td>{row.review_count}</td>
                <td>{row.strict.meaningful ? percent(row.strict.f1) : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </article>
  );
}
