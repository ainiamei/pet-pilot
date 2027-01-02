import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export type LocalComputeBackend = 'auto' | 'vulkan' | 'cuda' | 'directml' | 'cpu';

export interface WindowsGpuProbeInfo {
  vendor: 'nvidia' | 'amd' | 'intel' | 'unknown';
  name: string;
  vramMb: number;
  hasCuda: boolean;
  hasVulkan: boolean;
  hasDirectMl: boolean;
}

export interface WindowsInferenceProfile {
  backend: 'vulkan' | 'cuda' | 'directml' | 'cpu';
  useGpu: boolean;
  gpuLayers: number;
  ctxSize: number;
  threads: number;
  batchSize: number;
  ubatchSize: number;
  flashAttn: boolean;
  mmap: boolean;
  reason: string;
}

export interface WindowsGpuProbeRawInputs {
  nvidiaSmi?: string;
  wmiGpus?: string;
  hasVulkanDll?: boolean;
  hasDirectMlDll?: boolean;
}

function detectVendor(name: string): WindowsGpuProbeInfo['vendor'] {
  const lower = String(name || '').toLowerCase();
  if (/nvidia|geforce|rtx|gtx|quadro|tesla/.test(lower)) return 'nvidia';
  if (/amd|radeon|rx\s*\d|firepro/.test(lower)) return 'amd';
  if (/intel|arc|iris|uhd|hd graphics/.test(lower)) return 'intel';
  return 'unknown';
}

/**
 * Parses GPU probe outputs (or probes the live Windows host when `raw` is omitted)
 * to determine available CUDA / Vulkan / DirectML acceleration and VRAM capacity.
 */
export function detectWindowsGpuInfo(raw?: WindowsGpuProbeRawInputs): WindowsGpuProbeInfo | null {
  let nvidiaSmi = raw?.nvidiaSmi;
  let wmiGpus = raw?.wmiGpus;
  let hasVulkanDll = raw?.hasVulkanDll;
  let hasDirectMlDll = raw?.hasDirectMlDll;

  if (!raw) {
    if (process.platform !== 'win32') return null;
    const sys32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
    hasVulkanDll = fs.existsSync(path.join(sys32, 'vulkan-1.dll'));
    hasDirectMlDll = fs.existsSync(path.join(sys32, 'DirectML.dll'));
    try {
      nvidiaSmi = execFileSync(
        'nvidia-smi',
        ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'],
        { encoding: 'utf-8', timeout: 2500, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
      );
    } catch {
      nvidiaSmi = '';
    }
    if (!nvidiaSmi?.trim()) {
      try {
        wmiGpus = execFileSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            'Get-CimInstance Win32_VideoController | Select-Object Name,AdapterRAM | ConvertTo-Json -Compress'
          ],
          { encoding: 'utf-8', timeout: 3000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
        );
      } catch {
        wmiGpus = '';
      }
    }
  }

  // 1. Prefer accurate nvidia-smi output (handles >4GB VRAM accurately unlike 32-bit AdapterRAM)
  if (nvidiaSmi && nvidiaSmi.trim()) {
    const firstLine = nvidiaSmi
      .trim()
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    if (firstLine) {
      const parts = firstLine.split(',').map((s) => s.trim());
      const name = parts[0] || 'NVIDIA GPU';
      const vramMb = Math.max(0, Math.round(Number(parts[1] || 0)));
      return {
        vendor: 'nvidia',
        name,
        vramMb,
        hasCuda: vramMb >= 2048,
        hasVulkan: Boolean(hasVulkanDll ?? true),
        hasDirectMl: Boolean(hasDirectMlDll ?? true)
      };
    }
  }

  // 2. Parse WMI Win32_VideoController JSON or line format
  if (wmiGpus && wmiGpus.trim()) {
    try {
      const parsed = JSON.parse(wmiGpus.trim());
      const list = Array.isArray(parsed) ? parsed : [parsed];
      let best: { name: string; vendor: WindowsGpuProbeInfo['vendor']; vramMb: number } | null = null;
      for (const item of list) {
        const name = String(item?.Name || item?.name || '').trim();
        if (!name || /microsoft basic display|virtual|remote desktop/i.test(name)) continue;
        const adapterRamBytes = Number(item?.AdapterRAM || item?.adapterRam || 0);
        const vramMb = Number.isFinite(adapterRamBytes) && adapterRamBytes > 0
          ? Math.round(adapterRamBytes / (1024 * 1024))
          : 0;
        const vendor = detectVendor(name);
        const rank = (vendor === 'nvidia' ? 3000 : vendor === 'amd' ? 2000 : vendor === 'intel' ? 1000 : 0) + vramMb;
        const bestRank = best
          ? (best.vendor === 'nvidia' ? 3000 : best.vendor === 'amd' ? 2000 : best.vendor === 'intel' ? 1000 : 0) + best.vramMb
          : -1;
        if (rank > bestRank) {
          best = { name, vendor, vramMb };
        }
      }
      if (best) {
        return {
          vendor: best.vendor,
          name: best.name,
          vramMb: best.vramMb,
          hasCuda: best.vendor === 'nvidia' && best.vramMb >= 2048,
          hasVulkan: Boolean(hasVulkanDll ?? (best.vendor !== 'unknown')),
          hasDirectMl: Boolean(hasDirectMlDll ?? true)
        };
      }
    } catch {
      // ignore malformed WMI output
    }
  }

  return null;
}

/**
 * Computes optimal Windows local inference parameters (`llama-server.exe` flags)
 * balancing VRAM, system RAM, CPU physical/logical cores, and explicit backend preference.
 */
export function resolveWindowsInferenceProfile(opts: {
  preferredBackend?: LocalComputeBackend;
  gpu?: WindowsGpuProbeInfo | null;
  totalRamGb?: number;
  logicalCores?: number;
  forceCpuFallback?: boolean;
}): WindowsInferenceProfile {
  const pref: LocalComputeBackend = opts.preferredBackend || 'auto';
  const totalRamGb = Math.max(4, opts.totalRamGb ?? Math.round(os.totalmem() / 1024 ** 3));
  const logicalCores = Math.max(2, opts.logicalCores ?? os.availableParallelism());
  // Sweet spot on Windows: avoid oversubscribing hyperthreads so OS UI remains snappy
  const cpuThreads = Math.max(2, Math.min(12, logicalCores >= 8 ? Math.floor(logicalCores * 0.75) : logicalCores - 1));
  const gpu = opts.gpu || null;

  const makeCpuProfile = (reason: string): WindowsInferenceProfile => ({
    backend: 'cpu',
    useGpu: false,
    gpuLayers: 0,
    ctxSize: totalRamGb >= 16 ? 12288 : totalRamGb >= 12 ? 8192 : 4096,
    threads: cpuThreads,
    batchSize: 256,
    ubatchSize: 128,
    flashAttn: false,
    mmap: true,
    reason
  });

  if (opts.forceCpuFallback) {
    return makeCpuProfile('GPU 初始化失败，已自动平滑回退至 CPU 多线程推理');
  }
  if (pref === 'cpu') {
    return makeCpuProfile('用户手动指定 CPU 推理模式');
  }
  if (!gpu || gpu.vramMb < 2048) {
    return makeCpuProfile(
      gpu ? `检测到显卡 ${gpu.name} 显存不足 (${gpu.vramMb} MB < 2 GB)，启用优化 CPU 模式` : '未检测到可用独立/加速显卡，启用优化 CPU 模式'
    );
  }

  // Pick best accelerated backend
  let chosen: 'cuda' | 'vulkan' | 'directml' | null = null;
  if (pref === 'cuda' && gpu.hasCuda) chosen = 'cuda';
  else if (pref === 'vulkan' && gpu.hasVulkan) chosen = 'vulkan';
  else if (pref === 'directml' && gpu.hasDirectMl) chosen = 'directml';
  else if (pref === 'auto') {
    if (gpu.hasCuda) chosen = 'cuda';
    else if (gpu.hasVulkan) chosen = 'vulkan';
    else if (gpu.hasDirectMl) chosen = 'directml';
  }

  if (!chosen) {
    return makeCpuProfile(`指定后端 ${pref} 在当前显卡 (${gpu.name}) 不可用，已回退 CPU 模式`);
  }

  // Offload layers proportionally to VRAM so 4B Q4_K_M (~2.7 GB) never OOMs on 4GB laptops
  const gpuLayers = gpu.vramMb >= 6000 ? 99 : gpu.vramMb >= 3800 ? 28 : 16;
  const ctxSize = gpu.vramMb >= 8000 && totalRamGb >= 16 ? 16384 : gpu.vramMb >= 4000 ? 8192 : 4096;
  const fullOffload = gpuLayers >= 99;

  return {
    backend: chosen,
    useGpu: true,
    gpuLayers,
    ctxSize,
    threads: Math.max(2, Math.min(8, cpuThreads)),
    batchSize: fullOffload ? 512 : 256,
    ubatchSize: fullOffload ? 256 : 128,
    flashAttn: chosen === 'cuda' || (chosen === 'vulkan' && gpu.vramMb >= 4000),
    mmap: true,
    reason: `已启用 ${chosen.toUpperCase()} 硬件加速（${gpu.name} · ${gpu.vramMb} MB VRAM · ${fullOffload ? '全层卸载' : `${gpuLayers} 层混合卸载`}）`
  };
}

/**
 * Formats Windows-specific llama-server flags from a resolved inference profile.
 */
export function buildWindowsLlamaServerFlags(profile: WindowsInferenceProfile, opts: { hasMmproj?: boolean } = {}): string[] {
  const args: string[] = [
    '--n-gpu-layers', String(profile.useGpu ? profile.gpuLayers : 0),
    '--threads', String(profile.threads),
    '--batch-size', String(profile.batchSize),
    '--ubatch-size', String(profile.ubatchSize)
  ];
  if (profile.useGpu && profile.flashAttn) {
    args.push('--flash-attn', 'on');
  }
  if (!profile.useGpu || !opts.hasMmproj) {
    args.push('--no-warmup');
  }
  return args;
}
