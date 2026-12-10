import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { AIModelConfig } from '../../../shared/types';
import type { OSDriver } from '../../drivers/osDriver';
import { VoiceAsrEngine } from '../../voice/voiceEngine';

const execFileAsync = promisify(execFile);

export const SUPPORTED_MEDIA_EXTS = new Set([
  '.wav',
  '.mp3',
  '.m4a',
  '.aac',
  '.caf',
  '.aiff',
  '.aif',
  '.flac',
  '.ogg',
  '.mp4',
  '.mov',
  '.m4v',
  '.webm',
  '.mkv'
]);

export interface WavChunkSlice {
  index: number;
  startSec: number;
  endSec: number;
  rms: number;
  wavBuffer: Buffer;
}

export interface TranscriptSegment {
  startSec: number;
  endSec: number;
  text: string;
}

export interface ExtractedActionItem {
  owner: string;
  task: string;
  due?: string;
}

export interface MeetingMinutesResult {
  decisions: string[];
  actionItems: ExtractedActionItem[];
  openQuestions: string[];
  keyHighlights: string[];
  markdown: string;
}

export interface MediaTranscribeArgs {
  filePath: string;
  title?: string;
  chunkSeconds?: number;
  maxMinutes?: number;
  syncTodos?: boolean;
  outputPath?: string;
}

export function formatTimestamp(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hrs > 0 ? `${pad(hrs)}:${pad(mins)}:${pad(rem)}` : `${pad(mins)}:${pad(rem)}`;
}

/**
 * Parse a PCM-16 WAV buffer (skipping arbitrary metadata subchunks like LIST/JUNK/FLLR)
 * and return format metadata + raw PCM payload slice.
 */
export function parsePcm16Wav(wav: Buffer): {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  pcmData: Buffer;
} {
  if (
    wav.length < 44 ||
    wav.toString('ascii', 0, 4) !== 'RIFF' ||
    wav.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    throw new Error('输入不是有效的 RIFF/WAVE 音频文件');
  }

  let offset = 12;
  let sampleRate = 16000;
  let channels = 1;
  let bitsPerSample = 16;
  let audioFormat = 1;
  let pcmData: Buffer | null = null;

  while (offset + 8 <= wav.length) {
    const chunkId = wav.toString('ascii', offset, offset + 4);
    const chunkSize = wav.readUInt32LE(offset + 4);
    const payloadStart = offset + 8;
    const payloadEnd = Math.min(wav.length, payloadStart + chunkSize);

    if (chunkId === 'fmt ' && chunkSize >= 16 && payloadStart + 16 <= wav.length) {
      audioFormat = wav.readUInt16LE(payloadStart);
      channels = wav.readUInt16LE(payloadStart + 2);
      sampleRate = wav.readUInt32LE(payloadStart + 4);
      bitsPerSample = wav.readUInt16LE(payloadStart + 14);
    } else if (chunkId === 'data') {
      pcmData = wav.subarray(payloadStart, payloadEnd);
      break;
    }

    offset = payloadStart + chunkSize + (chunkSize % 2);
  }

  if (audioFormat !== 1 || bitsPerSample !== 16 || !pcmData) {
    throw new Error(`暂仅支持 16-bit PCM WAV 分片（检测到 format=${audioFormat}, bits=${bitsPerSample}）`);
  }

  return { sampleRate, channels, bitsPerSample, pcmData };
}

export function buildPcm16WavBuffer(pcmData: Buffer, sampleRate = 16000, channels = 1): Buffer {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * channels * 2;
  const blockAlign = channels * 2;
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmData.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmData.length, 40);
  return Buffer.concat([header, pcmData]);
}

export function computePcm16Rms(pcmData: Buffer): number {
  const sampleCount = Math.floor(pcmData.length / 2);
  if (sampleCount === 0) return 0;
  let sumSq = 0;
  const step = Math.max(1, Math.floor(sampleCount / 8000));
  let counted = 0;
  for (let i = 0; i < sampleCount; i += step) {
    const v = pcmData.readInt16LE(i * 2) / 32768;
    sumSq += v * v;
    counted++;
  }
  return counted > 0 ? Math.sqrt(sumSq / counted) : 0;
}

/**
 * Slice a PCM-16 WAV buffer into bounded chunks (e.g. 45s each with 1s overlap)
 * and annotate each chunk's RMS energy so silent gaps can be skipped.
 */
export function slicePcm16WavBuffer(
  wav: Buffer,
  opts?: { chunkSeconds?: number; overlapSeconds?: number; maxMinutes?: number }
): { totalSeconds: number; chunks: WavChunkSlice[] } {
  const { sampleRate, channels, pcmData } = parsePcm16Wav(wav);
  const bytesPerSec = sampleRate * channels * 2;
  const maxBytes = Math.min(
    pcmData.length,
    Math.max(1, opts?.maxMinutes ?? 90) * 60 * bytesPerSec
  );
  const totalSeconds = maxBytes / bytesPerSec;
  const chunkSec = Math.max(5, Math.min(120, opts?.chunkSeconds ?? 45));
  const overlapSec = Math.max(0, Math.min(5, opts?.overlapSeconds ?? 1));
  const stepSec = Math.max(1, chunkSec - overlapSec);

  const chunks: WavChunkSlice[] = [];
  let startSec = 0;
  let index = 0;

  while (startSec < totalSeconds) {
    const endSec = Math.min(totalSeconds, startSec + chunkSec);
    const startByte = Math.floor(startSec * sampleRate) * channels * 2;
    const endByte = Math.min(maxBytes, Math.floor(endSec * sampleRate) * channels * 2);
    if (endByte <= startByte) break;
    const slicePcm = pcmData.subarray(startByte, endByte);
    chunks.push({
      index,
      startSec,
      endSec,
      rms: computePcm16Rms(slicePcm),
      wavBuffer: buildPcm16WavBuffer(slicePcm, sampleRate, channels)
    });
    index++;
    if (endSec >= totalSeconds) break;
    startSec += stepSec;
  }

  return { totalSeconds, chunks };
}

/**
 * Normalize an arbitrary audio/video file (.mp3, .m4a, .mp4, .mov, .wav...) into a
 * 16kHz mono 16-bit PCM WAV using macOS built-in `/usr/bin/afconvert` (or `ffmpeg` fallback).
 */
export async function convertMediaToPcm16Wav(inputPath: string): Promise<{
  wavBuffer: Buffer;
  converted: boolean;
}> {
  const ext = path.extname(inputPath).toLowerCase();
  if (ext === '.wav') {
    const raw = fs.readFileSync(inputPath);
    try {
      const parsed = parsePcm16Wav(raw);
      if (parsed.sampleRate === 16000 && parsed.channels === 1 && parsed.bitsPerSample === 16) {
        return { wavBuffer: raw, converted: false };
      }
    } catch {
      // Fall through to converter if compressed/non-16kHz WAV
    }
  }

  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'petpilot-media-'));
  const outWav = path.join(tmpDir, 'normalized.wav');
  try {
    if (process.platform === 'darwin' && fs.existsSync('/usr/bin/afconvert')) {
      try {
        await execFileAsync(
          '/usr/bin/afconvert',
          ['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1', inputPath, outWav],
          { timeout: 120_000 }
        );
        if (fs.existsSync(outWav)) {
          return { wavBuffer: fs.readFileSync(outWav), converted: true };
        }
      } catch {
        // Fallback to ffmpeg if afconvert cannot decode container (e.g. .webm/.mkv)
      }
    }

    const ffmpegBins = ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', 'ffmpeg'];
    for (const bin of ffmpegBins) {
      try {
        await execFileAsync(
          bin,
          ['-y', '-i', inputPath, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', outWav],
          { timeout: 120_000 }
        );
        if (fs.existsSync(outWav)) {
          return { wavBuffer: fs.readFileSync(outWav), converted: true };
        }
      } catch {
        continue;
      }
    }

    throw new Error(
      `无法解码该音视频格式（${ext || '未知'}）。macOS 原生支持 .m4a/.mp3/.wav/.mp4/.mov/.aac；如需解析 .webm/.mkv 请安装 ffmpeg。`
    );
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

const DECISION_RE =
  /(决定|确定|敲定|最终方案|一致同意|结论是|定下来|通过了|采用.+方案|拍板|确认上线)/;
const QUESTION_RE = /(待确认|风险|卡点|疑问|需要核实|还没定|不确定|阻塞|待评估)/;
const ACTION_CUE_RE = /(负责|跟进|完成|提交|整理|发送|安排|对接|落实|修改|输出|准备|同步)/;
const DUE_RE =
  /(今天下午|今天晚上|今晚|今天内|明天上午|明天下午|明天|后天|本周[一二三四五六日天]|下周[一二三四五六日天]|周[一二三四五六日天]前?|本月底|月底前|\d{1,2}月\d{1,2}[日号]前?|\d{1,2}点前)/;
const OWNER_RE =
  /(?:由|请|让|@)([\u4e00-\u9fa5A-Za-z0-9_]{2,6}?)(?:在?(?:今天|明天|后天|本周|下周|周[一二三四五六日天]|本月底|月底|\d{1,2}月\d{1,2}[日号])(?:上午|下午|晚上|内|前)?)?(?:负责|跟进|完成|整理|提交|发送|对接|准备|同步|输出|处理|去|来)|^([\u4e00-\u9fa5A-Za-z]{2,5})(?:负责|跟进|去弄|来整理|去确认)/;

/**
 * Extract structured meeting minutes (decisions, owner/due action items, open questions,
 * key highlights, and formatted timestamped Markdown) 100% locally.
 */
export function extractMeetingMinutes(
  segments: TranscriptSegment[],
  title = '音视频会议纪要'
): MeetingMinutesResult {
  const decisions: string[] = [];
  const actionItems: ExtractedActionItem[] = [];
  const openQuestions: string[] = [];
  const keyHighlights: string[] = [];

  const seenDecision = new Set<string>();
  const seenAction = new Set<string>();
  const seenQuestion = new Set<string>();

  for (const seg of segments) {
    const sentences = seg.text
      .split(/[。！？；\n]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 4);

    for (const s of sentences) {
      if (DECISION_RE.test(s) && !seenDecision.has(s)) {
        seenDecision.add(s);
        decisions.push(s);
      }
      if (QUESTION_RE.test(s) && !seenQuestion.has(s)) {
        seenQuestion.add(s);
        openQuestions.push(s);
      }
      if (ACTION_CUE_RE.test(s)) {
        const ownerMatch = s.match(OWNER_RE);
        const dueMatch = s.match(DUE_RE);
        const owner = (ownerMatch?.[1] || ownerMatch?.[2] || '待指定').trim();
        const due = dueMatch?.[1]?.trim();
        const key = `${owner}|${s.slice(0, 32)}`;
        if (!seenAction.has(key)) {
          seenAction.add(key);
          actionItems.push({ owner, task: s, due });
        }
      }
      if (keyHighlights.length < 6 && s.length >= 12) {
        keyHighlights.push(`[${formatTimestamp(seg.startSec)}] ${s}`);
      }
    }
  }

  const lines: string[] = [
    `# 🎙️ ${title}`,
    '',
    `> 共解析 ${segments.length} 段有效语音内容，已自动提炼核心决议与行动项。`,
    '',
    '## ✅ 核心决议与结论',
    ...(decisions.length > 0 ? decisions.map((d) => `- ${d}`) : ['- （暂未检测到显式拍板结论，详见下方全文逐字稿）']),
    '',
    '## 📌 行动项（Action Items）',
    ...(actionItems.length > 0
      ? actionItems.map(
          (a) => `- [ ] **${a.owner}**${a.due ? `（截止：${a.due}）` : ''}：${a.task}`
        )
      : ['- （未检测到显式分工待办）']),
    ''
  ];

  if (openQuestions.length > 0) {
    lines.push('## ⚠️ 待确认与风险点', ...openQuestions.map((q) => `- ${q}`), '');
  }

  lines.push(
    '## 📝 带时间戳完整逐字稿',
    ...(segments.length > 0
      ? segments.map(
          (seg) => `- **[${formatTimestamp(seg.startSec)} - ${formatTimestamp(seg.endSec)}]** ${seg.text}`
        )
      : ['- （未识别到有效人声内容）']),
    ''
  );

  return {
    decisions,
    actionItems,
    openQuestions,
    keyHighlights,
    markdown: lines.join('\n')
  };
}

export async function executeMediaTranscribeTool(
  args: MediaTranscribeArgs,
  deps: {
    baseDir: string;
    aiConfig: AIModelConfig;
    osDriver?: OSDriver;
    transcribeChunk?: (wavBuffer: Buffer, index: number) => Promise<string>;
    addTodo?: (todo: { title: string; dueAt?: number }) => void;
  }
): Promise<{
  ok: boolean;
  text: string;
  outputPath?: string;
  minutes?: MeetingMinutesResult;
  syncedTodos: number;
}> {
  const rawPath = (args.filePath || '').trim();
  if (!rawPath) {
    return { ok: false, text: '请提供要转写的音视频文件路径（如 ~/Downloads/meeting.m4a）。', syncedTodos: 0 };
  }

  const expanded = rawPath.startsWith('~/')
    ? path.join(os.homedir(), rawPath.slice(2))
    : path.isAbsolute(rawPath)
      ? rawPath
      : path.resolve(deps.baseDir, rawPath);

  if (!fs.existsSync(expanded)) {
    return { ok: false, text: `未找到音视频文件：${expanded}`, syncedTodos: 0 };
  }

  const ext = path.extname(expanded).toLowerCase();
  if (!SUPPORTED_MEDIA_EXTS.has(ext)) {
    return {
      ok: false,
      text: `不支持的音视频格式：${ext}。支持格式：${[...SUPPORTED_MEDIA_EXTS].join(', ')}`,
      syncedTodos: 0
    };
  }

  const { wavBuffer } = await convertMediaToPcm16Wav(expanded);
  const { totalSeconds, chunks } = slicePcm16WavBuffer(wavBuffer, {
    chunkSeconds: args.chunkSeconds ?? 45,
    overlapSeconds: 1,
    maxMinutes: args.maxMinutes ?? 90
  });

  const asr = deps.osDriver ? new VoiceAsrEngine(deps.osDriver) : null;
  const transcribe =
    deps.transcribeChunk ??
    (async (buf: Buffer) => {
      if (!asr) return '';
      const res = await asr.transcribeWavBase64(buf.toString('base64'), deps.aiConfig);
      return res.ok && res.text ? res.text.trim() : '';
    });

  const segments: TranscriptSegment[] = [];
  let skippedSilent = 0;

  for (const chunk of chunks) {
    // Skip near-silent chunks to prevent Whisper/Speech hallucinations and speed up long meetings
    if (chunk.rms < 0.0025) {
      skippedSilent++;
      continue;
    }
    const text = (await transcribe(chunk.wavBuffer, chunk.index)).trim();
    if (text) {
      segments.push({
        startSec: chunk.startSec,
        endSec: chunk.endSec,
        text
      });
    }
  }

  const baseName = path.basename(expanded, ext);
  const title = (args.title || `${baseName} 会议纪要`).trim();
  const minutes = extractMeetingMinutes(segments, title);

  const outPath = args.outputPath
    ? path.isAbsolute(args.outputPath)
      ? args.outputPath
      : path.resolve(deps.baseDir, args.outputPath)
    : path.join(deps.baseDir, `会议纪要_${baseName.replace(/[^\w\u4e00-\u9fa5-]+/g, '_')}.md`);

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, minutes.markdown, 'utf-8');

  let syncedTodos = 0;
  if (args.syncTodos && deps.addTodo) {
    for (const item of minutes.actionItems.slice(0, 12)) {
      const label = `${item.owner !== '待指定' ? `[${item.owner}] ` : ''}${item.task.slice(0, 80)}${item.due ? ` (${item.due})` : ''}`;
      deps.addTodo({ title: label });
      syncedTodos++;
    }
  }

  const summaryHeader = [
    `🎙️ 音视频离线转写与会议纪要已完成（总时长 ${formatTimestamp(totalSeconds)}，共 ${chunks.length} 片，跳过 ${skippedSilent} 片静音，产出 ${segments.length} 段有效文本）。`,
    `📄 纪要文件已保存：${outPath}`,
    syncedTodos > 0 ? `✅ 已自动将 ${syncedTodos} 条行动项同步至 PetPilot 待办列表。` : '',
    '',
    minutes.markdown.slice(0, 4200)
  ]
    .filter(Boolean)
    .join('\n');

  return {
    ok: true,
    text: summaryHeader,
    outputPath: outPath,
    minutes,
    syncedTodos
  };
}
