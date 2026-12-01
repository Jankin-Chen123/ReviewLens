import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { z } from 'zod';
import {
  analyticsParametersSchema,
  type AnalyticsParameters,
} from '@reviewlens/contracts';
import { projectRoot } from '../config/environment.js';

const pingResponseSchema = z.object({
  schema_version: z.literal('1.0.0'),
  job_id: z.string(),
  status: z.literal('succeeded'),
  result: z.object({
    text: z.string(),
    utf16_length: z.number().int().nonnegative(),
  }),
  warnings: z.array(z.string()),
});
const analysisResponseSchema = z.object({
  schema_version: z.literal('1.0.0'),
  job_id: z.string(),
  status: z.literal('succeeded'),
  artifact: z.object({
    path: z.string(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  warnings: z.array(z.string()),
});
export function workerEnvironment() {
  const env: NodeJS.ProcessEnv = {
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    OMP_NUM_THREADS: '1',
    OPENBLAS_NUM_THREADS: '1',
    MKL_NUM_THREADS: '1',
  };
  for (const key of [
    'PATH',
    'Path',
    'SystemRoot',
    'SYSTEMROOT',
    'WINDIR',
    'TEMP',
    'TMP',
  ])
    if (process.env[key]) env[key] = process.env[key];
  return env;
}
function defaultExecutable() {
  return (
    process.env.PYTHON_EXECUTABLE ||
    join(
      projectRoot,
      'workers/analytics/.venv',
      process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python',
    )
  );
}
async function runWorker<T>(
  request: Record<string, unknown> & { job_id: string },
  schema: z.ZodType<T>,
  options: {
    executable?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  } = {},
) {
  if (options.signal?.aborted) throw new Error('WORKER_CANCELLED');
  return new Promise<T>((resolve, reject) => {
    const child = spawn(
      options.executable ?? defaultExecutable(),
      ['-m', 'reviewlens_analytics'],
      {
        cwd: projectRoot,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: workerEnvironment(),
      },
    );
    let stdout = '';
    let bytes = 0;
    let settled = false;
    const finish = (code?: string, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      if (code) {
        child.kill();
        reject(new Error(code));
      } else resolve(value!);
    };
    const abort = () => finish('WORKER_CANCELLED');
    const timer = setTimeout(
      () => finish('WORKER_TIMEOUT'),
      options.timeoutMs ?? 90_000,
    );
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) abort();
    child.once('error', () => finish('WORKER_START_FAILED'));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      bytes += Buffer.byteLength(chunk, 'utf8');
      if (bytes > 1024 * 1024) finish('WORKER_OUTPUT_LIMIT');
      else stdout += chunk;
    });
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.once('close', (code) => {
      if (settled) return;
      try {
        const parsed: unknown = JSON.parse(stdout);
        if (code !== 0) {
          const failed = z
            .object({
              status: z.literal('failed'),
              error: z.object({
                code: z.string().regex(/^[A-Z][A-Z_0-9]{1,100}$/),
              }),
            })
            .safeParse(parsed);
          finish(failed.success ? failed.data.error.code : 'WORKER_FAILED');
          return;
        }
        const result = schema.parse(parsed);
        if ((result as { job_id?: string }).job_id !== request.job_id)
          throw new Error('WORKER_PROTOCOL_MISMATCH');
        finish(undefined, result);
      } catch {
        finish('WORKER_INVALID_RESULT');
      }
    });
    child.stdin.end(JSON.stringify(request));
  });
}
export async function pingWorker(
  text: string,
  executable = defaultExecutable(),
) {
  const result = await runWorker(
    {
      schema_version: '1.0.0',
      job_id: 'environment-ping',
      operation: 'ping',
      text,
    },
    pingResponseSchema,
    { executable, timeoutMs: 10_000 },
  );
  if (result.result.text !== text || result.result.utf16_length !== text.length)
    throw new Error('WORKER_PROTOCOL_MISMATCH');
  return result;
}
export async function analyzeWithWorker(options: {
  jobId: string;
  input: { path: string; sha256: string };
  outputDir: string;
  parameters: AnalyticsParameters;
  signal?: AbortSignal;
}) {
  return runWorker(
    {
      schema_version: '1.0.0',
      job_id: options.jobId,
      operation: 'analyze',
      input: options.input,
      output_dir: options.outputDir,
      parameters: analyticsParametersSchema.parse(options.parameters),
    },
    analysisResponseSchema,
    { signal: options.signal },
  );
}

export async function projectSpaceWithWorker(options: {
  jobId: string;
  input: { path: string; sha256: string };
  outputDir: string;
}) {
  return runWorker(
    {
      schema_version: '1.0.0',
      job_id: options.jobId,
      operation: 'project_space',
      input: options.input,
      output_dir: options.outputDir,
    },
    analysisResponseSchema,
  );
}
