export interface DiffusionSampling {
  step: number;
  total: number;
}

// The bundled sd-cli redraws its terminal progress line using carriage returns.
export function trackDiffusionSampling(total: number, emit: (event: DiffusionSampling) => void) {
  let latest = 0;
  return () => {
    let pending = '';
    return (chunk: string) => {
      const lines = (pending + chunk).split(/[\r\n]/);
      pending = (lines.pop() ?? '').slice(-512);
      for (const line of lines) {
        const match = /^\s*\|[=> ]+\|\s*(\d+)\s*\/\s*(\d+)\s+-/.exec(line);
        if (!match) continue;
        const step = Number(match[1]);
        if (Number(match[2]) !== total || step <= latest || step > total) continue;
        latest = step;
        emit({ step, total });
      }
    };
  };
}
