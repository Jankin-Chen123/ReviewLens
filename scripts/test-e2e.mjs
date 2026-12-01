import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const id = randomUUID().slice(0, 8);
const directory = resolve(root, 'output/playwright', `e2e-${Date.now()}-${id}`);
mkdirSync(directory, { recursive: true });
// Explicit whitelist: no .env, model credentials, NODE_OPTIONS or npm-injected flags.
const environment = Object.fromEntries(
  Object.entries(process.env).filter(([key]) =>
    /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|TEMP|TMP|USERPROFILE|HOME|LOCALAPPDATA|APPDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|UV_CACHE_DIR|UV_PYTHON_INSTALL_DIR|PYTHON_EXECUTABLE)$/i.test(
      key,
    ),
  ),
);
environment.REVIEWLENS_DATA_DIR = join(directory, 'data');
environment.UV_OFFLINE = '1';
const child = fork(join(root, 'tests/e2e/server.mjs'), [], {
  cwd: root,
  env: environment,
  execArgv: [],
  stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
});
let serverLog = '';
child.stdout.on('data', (value) => {
  serverLog += value;
});
child.stderr.on('data', (value) => {
  serverLog += value;
});
const session = `reviewlens-e2e-${id}`;
const cli = join(root, 'node_modules/@playwright/cli/playwright-cli.js');
const configFile = join(directory, 'browser.json');
const command = async (...args) => {
  const { stdout, stderr } = await exec(
    process.execPath,
    [
      cli,
      `-s=${session}`,
      ...(args[0] === 'open' ? [`--config=${configFile}`] : []),
      ...args,
    ],
    {
      cwd: root,
      env: environment,
      windowsHide: true,
      timeout: 120000,
      maxBuffer: 4 * 1024 * 1024,
    },
  ).catch((error) => {
    throw new Error(
      `${error.message}\n${error.stdout ?? ''}\n${error.stderr ?? ''}`,
    );
  });
  if (/^### Error/m.test(stdout)) throw new Error(stdout + stderr);
  return stdout;
};
let browserStarted = false;
try {
  const ready = await Promise.race([
    once(child, 'message', { signal: AbortSignal.timeout(20000) }).then(
      ([value]) => value,
    ),
    once(child, 'exit').then(([code]) => {
      throw new Error(`E2E server exited ${code}: ${serverLog}`);
    }),
  ]);
  assert.equal(ready.ready, true);
  const channel = process.env.REVIEWLENS_E2E_CHANNEL ?? 'chrome';
  assert.ok(
    ['chrome', 'msedge', 'chromium'].includes(channel),
    'E2E channel must be chrome, msedge or chromium',
  );
  writeFileSync(
    configFile,
    JSON.stringify(
      {
        browser: {
          browserName: 'chromium',
          isolated: true,
          launchOptions: {
            headless: true,
            ...(channel === 'chromium' ? {} : { channel }),
          },
          contextOptions: {
            viewport: { width: 1440, height: 1000 },
            serviceWorkers: 'block',
          },
        },
        network: { allowedOrigins: [ready.baseUrl] },
        outputDir: directory,
        outputMode: 'file',
        timeouts: { action: 10000, navigation: 30000 },
      },
      null,
      2,
    ),
  );
  console.log(`Offline E2E: ${ready.baseUrl}; artifacts: ${directory}`);
  await command('open', ready.baseUrl);
  browserStarted = true;
  await command('snapshot');
  const template = readFileSync(join(root, 'tests/e2e/workflow.cjs'), 'utf8')
    .replace(/^module\.exports\s*=\s*/, '')
    .trim()
    .replace(/;$/, '');
  const answeredFixture = JSON.parse(
    readFileSync(join(root, 'tests/e2e/reviews.json'), 'utf8'),
  );
  answeredFixture.dataset.name = 'E2E 带答案的测试集';
  answeredFixture.reviews = answeredFixture.reviews.slice(0, 2);
  answeredFixture.reviews[0].answer = [
    {
      aspect: '拍照',
      target: '小米15',
      opinion: '清晰',
      sentiment: 'positive',
    },
    {
      aspect: '拍照',
      target: '小米15',
      opinion: 'GOLD_ONLY_E2E',
      sentiment: 'positive',
    },
  ];
  answeredFixture.reviews[1].answer = [];
  writeFileSync(
    join(directory, 'answered.json'),
    JSON.stringify(answeredFixture),
  );
  const workflow = join(directory, 'workflow.cjs');
  writeFileSync(
    workflow,
    `async (page) => (${template})(page, ${JSON.stringify({
      fixturePath: join(root, 'tests/e2e/reviews.json'),
      directory,
    })})`,
  );
  const stdout = await command('run-code', '--filename', workflow);
  writeFileSync(join(directory, 'browser-output.txt'), stdout);
  const found = stdout.match(
    /^### Result\r?\n([\s\S]*?)(?=^### |$(?![\s\S]))/m,
  );
  assert.ok(found, `Browser workflow returned no result: ${stdout}`);
  const report = JSON.parse(found[1].trim());
  assert.equal(report.passed, true);
  const bytes = readFileSync(join(directory, 'download.zip'));
  assert.equal(
    createHash('sha256').update(bytes).digest('hex'),
    report.bundle.sha256,
  );
  assert.equal(bytes.length, report.bundle.byte_size);
  const verified = await exec(
    'uv',
    [
      'run',
      '--offline',
      '--project',
      'workers/analytics',
      '--frozen',
      'python',
      'tests/e2e/verify-export.py',
      join(directory, 'download.zip'),
      join(directory, 'manifest.json'),
    ],
    {
      cwd: root,
      env: environment,
      windowsHide: true,
      timeout: 30000,
    },
  );
  report.zip_verification = JSON.parse(verified.stdout.trim());
  const stats = once(child, 'message', { signal: AbortSignal.timeout(5000) });
  child.send('stats');
  report.simulated_calls = (await stats)[0].stats;
  assert.equal(report.simulated_calls.classify, 5);
  assert.equal(report.simulated_calls.extract, 5);
  assert.ok(
    report.simulated_calls.embedding >= 1 &&
      report.simulated_calls.embedding <= 2,
  );
  assert.equal(report.simulated_calls.narrative, 7);
  writeFileSync(
    join(directory, 'report.json'),
    JSON.stringify(report, null, 2) + '\n',
  );
  console.log(
    JSON.stringify(
      {
        passed: true,
        checks: report.checks,
        simulated_calls: report.simulated_calls,
        artifacts: directory,
      },
      null,
      2,
    ),
  );
} catch (error) {
  writeFileSync(
    join(directory, 'failure.txt'),
    `${error.stack ?? error}\n${serverLog}`,
  );
  process.stderr.write(
    `E2E failed: ${error.message}\nArtifacts: ${directory}\n`,
  );
  process.exitCode = 1;
} finally {
  if (browserStarted) {
    try {
      await command('close');
    } catch (error) {
      process.stderr.write(`Browser cleanup failed: ${error.message}\n`);
      process.exitCode = 1;
    }
  }
  if (child.exitCode === null && child.connected) {
    const closed = once(child, 'exit');
    child.send('close');
    try {
      await Promise.race([
        closed,
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error('E2E shutdown timeout')),
            10000,
          ).unref(),
        ),
      ]);
    } catch {
      child.kill();
      process.exitCode = 1;
    }
  }
}
