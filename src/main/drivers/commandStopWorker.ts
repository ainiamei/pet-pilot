import { parentPort, workerData } from 'node:worker_threads';
import { escalateGroup } from './processGroup';

// This worker receives no command, user input, workspace paths or API keys.
const data: unknown = workerData;
if (
  data &&
  typeof data === 'object' &&
  'pid' in data &&
  typeof data.pid === 'number' &&
  'started' in data &&
  typeof data.started === 'bigint'
) {
  parentPort?.postMessage('armed');
  void escalateGroup(data.pid, data.started);
}
