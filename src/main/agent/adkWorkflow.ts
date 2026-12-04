import { createRequire } from 'node:module';
import path from 'node:path';
import { app } from 'electron';

type Stage = { name: string; execute: () => Promise<void> };

export function workflowStage<T>(name: string, run: () => Promise<T>) {
  let output: { value: T } | undefined;
  return {
    name,
    async execute() { output = { value: await run() }; },
    result(): T {
      if (!output) throw new Error('流程未完成步骤 ' + name);
      return output.value;
    }
  };
}

export async function runAdkWorkflow(name: string, stages: Stage[], signal: AbortSignal) {
  signal.throwIfAborted();
  const requireFromApp = createRequire(path.join(app.getAppPath(), 'package.json'));
  const { FunctionNode, InMemoryRunner, START, Workflow, isNodeErrorEvent }: typeof import('@google/adk') = requireFromApp('@google/adk');
  let completed = 0;
  let failure: { cause: unknown } | undefined;
  const nodes = stages.map((stage) => new FunctionNode(stage.name, async () => {
    try {
      signal.throwIfAborted();
      await stage.execute();
      signal.throwIfAborted();
      completed++;
      return true;
    } catch (cause) {
      failure = { cause };
      throw cause;
    }
  }));

  // ADK sequences application callbacks. Models and tools continue to use PetPilot's runtime.
  const agent = new Workflow({ name, edges: [[START, ...nodes]] });
  const runner = new InMemoryRunner({ appName: 'PetPilot', agent });
  try {
    const userId = 'local';
    const session = await runner.sessionService.createSession({ appName: 'PetPilot', userId });
    for await (const event of runner.runAsync({
      userId, sessionId: session.id, newMessage: { role: 'user', parts: [{ text: name }] }, abortSignal: signal
    })) {
      signal.throwIfAborted();
      if (isNodeErrorEvent(event)) throw failure?.cause ?? new Error('流程步骤执行失败。');
    }
    signal.throwIfAborted();
    if (completed !== stages.length) throw failure?.cause ?? new Error('流程未完成所有步骤。');
  } finally {
    await runner.close();
  }
}
