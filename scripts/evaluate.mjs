import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { createEvaluationSchema } from '@reviewlens/contracts';
import { getLocalConfig } from '../apps/api/dist/config/environment.js';
import { openDatabase } from '../apps/api/dist/repositories/database.js';
import {
  evaluateRun,
  replayEvaluation,
} from '../apps/api/dist/services/evaluate.js';
import { AnnotationError } from '../apps/api/dist/services/annotations.js';

const args = process.argv.slice(2);
if (args.length !== 2 || args[0] !== '--manifest') {
  process.stderr.write(
    '用法：npm run evaluate -- --manifest <本机评测清单.json>\n清单：{freeze_id,run_id,idempotency_key} 或 {evaluation_id}（离线复算）\n',
  );
  process.exitCode = 1;
} else {
  const db = openDatabase(join(getLocalConfig().dataDir, 'reviewlens.sqlite'));
  try {
    const input = JSON.parse(
      readFileSync(resolve(args[1]), 'utf8').replace(/^\uFEFF/, ''),
    );
    const replay = z
      .strictObject({ evaluation_id: z.string().min(1) })
      .safeParse(input);
    if (replay.success)
      process.stdout.write(
        JSON.stringify(
          replayEvaluation(db, replay.data.evaluation_id),
          null,
          2,
        ) + '\n',
      );
    else {
      const result = evaluateRun(db, createEvaluationSchema.parse(input));
      const evaluation = result.evaluation;
      process.stdout.write(
        JSON.stringify(
          {
            evaluation_id: evaluation.evaluation_id,
            reused: result.reused,
            formal_eligible: evaluation.formal_eligible,
            eligibility_reasons: evaluation.eligibility_reasons,
            is_mock: evaluation.is_mock,
            simulated: evaluation.simulated,
            extraction_variant: evaluation.extraction_variant,
            prediction_policy: evaluation.prediction_policy,
            scorer_version: evaluation.scorer_version,
            strict: evaluation.strict,
            normalized: evaluation.normalized,
            coverage: evaluation.coverage,
          },
          null,
          2,
        ) + '\n',
      );
    }
  } catch (error) {
    process.stderr.write(
      (error instanceof AnnotationError
        ? error.code
        : 'INVALID_OR_UNAVAILABLE_EVALUATION_MANIFEST') + '\n',
    );
    process.exitCode = 1;
  } finally {
    db.close();
  }
}
