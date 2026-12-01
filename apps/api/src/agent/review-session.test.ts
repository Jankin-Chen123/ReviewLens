import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ModelRuntime, SessionManager } from '@earendil-works/pi-coding-agent';
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
  InMemoryCredentialStore,
  InMemoryModelsStore,
} from '@earendil-works/pi-ai';
import { createReviewSession } from './review-session.js';

it('SIMULATED provider: actual Pi tool loop, restricted resources, persistent restore and cancellation', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ReviewLens Pi 中文 '));
  const faux = fauxProvider({
    provider: 'reviewlens-simulated',
    tokensPerSecond: 100000,
  });
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsStore: new InMemoryModelsStore(),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  runtime.registerNativeProvider(faux.provider);
  const manager = SessionManager.create(directory, join(directory, 'sessions'));
  manager.appendCustomEntry('reviewlens_run', {
    run_id: 'run-test',
    simulated: true,
  });
  const options = {
    cwd: directory,
    agentDir: join(directory, 'agent'),
    runId: 'run-test',
    modelRuntime: runtime,
    model: faux.getModel(),
    sessionManager: manager,
  };
  mkdirSync(join(directory, '.pi/extensions'), { recursive: true });
  writeFileSync(
    join(directory, '.pi/extensions/should-not-load.ts'),
    'throw new Error("untrusted resource loaded")',
  );
  writeFileSync(join(directory, 'AGENTS.md'), 'UNTRUSTED_PROJECT_CONTEXT');
  let session:
    Awaited<ReturnType<typeof createReviewSession>>['session'] | undefined;
  try {
    const created = await createReviewSession(options);
    session = created.session;
    expect(session.getActiveToolNames()).toEqual(['inspect_environment']);
    expect(created.resourceLoader.getAgentsFiles().agentsFiles).toEqual([]);
    expect(created.resourceLoader.getSkills().skills).toEqual([]);
    expect(created.resourceLoader.getExtensions().errors).toEqual([]);
    expect(session.systemPrompt).not.toContain('UNTRUSTED_PROJECT_CONTEXT');
    const events: string[] = [];
    session.subscribe((event) => events.push(event.type));
    let sawToolResult = false;
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall('inspect_environment', { run_id: 'run-test' }),
        { stopReason: 'toolUse' },
      ),
      (context) => {
        sawToolResult = context.messages.some(
          (message) =>
            message.role === 'toolResult' &&
            message.toolName === 'inspect_environment',
        );
        return fauxAssistantMessage('SIMULATED: tool loop verified');
      },
    ]);
    await session.prompt('SIMULATED integration probe for run-test');
    await session.waitForIdle();
    expect(sawToolResult).toBe(true);
    expect(events).toContain('tool_execution_end');
    expect(events.at(-1)).toBe('agent_settled');
    const file = manager.getSessionFile();
    expect(file).toBeTruthy();
    session.dispose();
    const restoredManager = SessionManager.open(
      file!,
      join(directory, 'sessions'),
    );
    const restored = await createReviewSession({
      ...options,
      sessionManager: restoredManager,
    });
    session = restored.session;
    expect(
      session.messages.some((message) => message.role === 'toolResult'),
    ).toBe(true);
    expect(
      restoredManager
        .getEntries()
        .some(
          (entry) =>
            entry.type === 'custom' && entry.customType === 'reviewlens_run',
        ),
    ).toBe(true);
    let started!: () => void;
    const providerStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    faux.setResponses([
      async (_context, streamOptions) => {
        started();
        await new Promise<void>((resolve) => {
          if (streamOptions?.signal?.aborted) resolve();
          else
            streamOptions?.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
        });
        return fauxAssistantMessage('SIMULATED cancellation', {
          stopReason: 'aborted',
        });
      },
    ]);
    const running = session.prompt('SIMULATED cancellation test');
    await providerStarted;
    await session.abort();
    await running;
    await session.waitForIdle();
    expect(session.isStreaming).toBe(false);
    expect(
      session.messages.some(
        (message) =>
          message.role === 'assistant' && message.stopReason === 'aborted',
      ),
    ).toBe(true);
  } finally {
    session?.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});
