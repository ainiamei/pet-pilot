import * as os from 'node:os';
import * as path from 'node:path';

export type HardwareBrainTier = 'compact_4b' | 'balanced_9b' | 'flagship_14b_speculative';

export interface LocalBrainCatalogItem {
  id: 'qwen35_4b' | 'qwen35_9b' | 'qwen3_14b';
  name: string;
  quant: string;
  sizeLabel: string;
  minRamGb: number;
  expectedSpeed: string;
  builtIn?: boolean;
  recommended: boolean;
  speculativeEligible: boolean;
  downloadUrl: string;
  summary: string;
}

export interface HardwareBrainProfile {
  chipLabel: string;
  platform: NodeJS.Platform;
  arch: string;
  isAppleSilicon: boolean;
  cpuCores: number;
  totalMemGb: number;
  tier: HardwareBrainTier;
  tierLabel: string;
  headline: string;
  recommendedModelId: LocalBrainCatalogItem['id'];
  recommendedCtxSize: number;
  speculativeSupported: boolean;
  speculativeActive: boolean;
  catalog: LocalBrainCatalogItem[];
}

export function assessHardwareBrainProfile(opts?: {
  totalMemBytes?: number;
  cpuModel?: string;
  cpuCores?: number;
  platform?: NodeJS.Platform;
  arch?: string;
  currentModelPath?: string;
  bundledModelPath?: string;
  speculativeEnabled?: boolean;
}): HardwareBrainProfile {
  const platform = opts?.platform ?? process.platform;
  const arch = opts?.arch ?? process.arch;
  const cpus = os.cpus();
  const cpuModel = (opts?.cpuModel ?? cpus?.[0]?.model ?? 'Unknown CPU').trim();
  const cpuCores = opts?.cpuCores ?? Math.max(1, cpus?.length || os.availableParallelism());
  const totalMemBytes = opts?.totalMemBytes ?? os.totalmem();
  const totalMemGb = Math.max(1, Math.round(totalMemBytes / 2 ** 30));
  const isAppleSilicon = platform === 'darwin' && (arch === 'arm64' || /apple\s*m\d/i.test(cpuModel));

  const tier: HardwareBrainTier =
    totalMemGb >= 24 && isAppleSilicon
      ? 'flagship_14b_speculative'
      : totalMemGb >= 12
        ? 'balanced_9b'
        : 'compact_4b';

  const recommendedModelId: LocalBrainCatalogItem['id'] =
    tier === 'flagship_14b_speculative'
      ? 'qwen3_14b'
      : tier === 'balanced_9b'
        ? 'qwen35_9b'
        : 'qwen35_4b';

  const recommendedCtxSize = tier === 'compact_4b' ? 8192 : 16384;
  const speculativeSupported = isAppleSilicon && totalMemGb >= 16;

  const hasSeparateCustomModel = Boolean(
    opts?.currentModelPath &&
      (!opts?.bundledModelPath ||
        path.resolve(opts.currentModelPath) !== path.resolve(opts.bundledModelPath))
  );
  const speculativeActive =
    speculativeSupported && opts?.speculativeEnabled !== false && hasSeparateCustomModel;

  const tierMeta: Record<
    HardwareBrainTier,
    { label: string; headline: string }
  > = {
    compact_4b: {
      label: '轻盈节能档 (4B 极速)',
      headline: `检测到 ${totalMemGb}GB 内存，内置 Qwen3.5-4B + Flash-Attn 是当前机器的最佳流畅平衡点。`
    },
    balanced_9b: {
      label: '均衡升舱档 (可升级 9B)',
      headline: `检测到 ${totalMemGb}GB 内存，可无缝升舱至 Qwen3.5-9B，复杂规划与代码能力跃升一档。`
    },
    flagship_14b_speculative: {
      label: '旗舰满血档 (14B + 4B 推测解码)',
      headline: `检测到 ${cpuModel} (${totalMemGb}GB 统一内存)，推荐升舱 Qwen3-14B 并自动复用内置 4B 启用推测解码加速！`
    }
  };

  const catalog: LocalBrainCatalogItem[] = [
    {
      id: 'qwen35_4b',
      name: 'Qwen3.5-4B (内置多模态)',
      quant: 'Q4_K_M + mmproj',
      sizeLabel: '2.5 GB',
      minRamGb: 8,
      expectedSpeed: isAppleSilicon ? '55–85 tok/s' : '15–30 tok/s',
      builtIn: true,
      recommended: recommendedModelId === 'qwen35_4b',
      speculativeEligible: false,
      downloadUrl: 'https://hf-mirror.com/Qwen',
      summary: '开箱即用、2.6s 冷启动、原生看屏视觉理解；在大模型升舱后可自动变身推测解码草稿引擎。'
    },
    {
      id: 'qwen35_9b',
      name: 'Qwen3.5-9B / Qwen3-8B',
      quant: 'Q4_K_M GGUF',
      sizeLabel: '5.4 GB',
      minRamGb: 16,
      expectedSpeed: isAppleSilicon ? '32–52 tok/s' : '10–18 tok/s',
      recommended: recommendedModelId === 'qwen35_9b',
      speculativeEligible: isAppleSilicon && totalMemGb >= 16,
      downloadUrl: 'https://hf-mirror.com/models?search=Qwen3+8B+GGUF',
      summary: '16GB Mac 甜点升舱方案：工具调用稳定性、长文总结与多专家 DAG 协同大幅跃升。'
    },
    {
      id: 'qwen3_14b',
      name: 'Qwen3-14B (旗舰端侧大脑)',
      quant: 'Q4_K_M GGUF',
      sizeLabel: '8.8 GB',
      minRamGb: 24,
      expectedSpeed: isAppleSilicon ? '28–45 tok/s (推测解码加速)' : '6–12 tok/s',
      recommended: recommendedModelId === 'qwen3_14b',
      speculativeEligible: isAppleSilicon && totalMemGb >= 24,
      downloadUrl: 'https://hf-mirror.com/models?search=Qwen3+14B+GGUF',
      summary: '24GB/32GB+ Apple Silicon 旗舰离线大脑：配合内置 4B 草稿模型推测解码，兼得 14B 智商与接近 4B 响应速度。'
    }
  ];

  return {
    chipLabel: cpuModel,
    platform,
    arch,
    isAppleSilicon,
    cpuCores,
    totalMemGb,
    tier,
    tierLabel: tierMeta[tier].label,
    headline: tierMeta[tier].headline,
    recommendedModelId,
    recommendedCtxSize,
    speculativeSupported,
    speculativeActive,
    catalog
  };
}
