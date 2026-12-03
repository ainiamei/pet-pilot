import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { BrowserWindow } from 'electron';
import { AIModelConfig } from '../../shared/types';
import { OSDriver } from '../drivers/osDriver';

const execFileAsync = promisify(execFile);

function validateOggDuration(bytes: Buffer) {
  let position = 0;
  const streams = new Map<number, bigint>();
  while (position + 27 <= bytes.length && bytes.toString('ascii', position, position + 4) === 'OggS') {
    const time = bytes.readBigUInt64LE(position + 6);
    if (time !== 0xffffffffffffffffn && time > 8_640_000n) throw new Error('语音超过三分钟。');
    const serial = bytes.readUInt32LE(position + 14);
    if (time !== 0xffffffffffffffffn && time > (streams.get(serial) ?? 0n)) streams.set(serial, time);
    const segments = bytes[position + 26];
    const headerEnd = position + 27 + segments;
    if (headerEnd > bytes.length) throw new Error('语音文件头不完整。');
    const payload = bytes.subarray(position + 27, headerEnd).reduce((size, part) => size + part, 0);
    position = headerEnd + payload;
  }
  if (position !== bytes.length) throw new Error('语音文件不完整。');
  if ([...streams.values()].reduce((total, duration) => total + duration, 0n) > 8_640_000n) throw new Error('语音超过三分钟。');
}

function writeWav(channels: Float32Array[], sampleRate: number): Buffer {
  const stride = sampleRate / 16000;
  const frames = Math.floor((channels[0]?.length ?? 0) / stride);
  if (!frames || frames > 2_880_000) throw new Error('无法识别该语音长度。');
  const data = Buffer.alloc(44 + frames * 2);
  data.write('RIFF', 0);
  data.writeUInt32LE(data.length - 8, 4);
  data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(16000, 24);
  data.writeUInt32LE(32000, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write('data', 36);
  data.writeUInt32LE(frames * 2, 40);
  for (let index = 0; index < frames; index++) {
    let mix = 0;
    for (const channel of channels) {
      for (let step = 0; step < stride; step++) mix += channel[index * stride + step] ?? 0;
    }
    const sample = Math.max(-1, Math.min(1, mix / (stride * channels.length)));
    data.writeInt16LE(Math.round(sample * 32767), 44 + index * 2);
  }
  return data;
}

export class VoiceAsrEngine {
  private osDriver: OSDriver;

  constructor(osDriver: OSDriver) {
    this.osDriver = osDriver;
  }

  async transcribeRemoteAudio(bytes: Buffer, config: AIModelConfig): Promise<string> {
    let wav = bytes;
    if (bytes.subarray(0, 4).toString('ascii') === 'OggS') {
      validateOggDuration(bytes);
      const { OggOpusDecoder } = await import('ogg-opus-decoder');
      const decoder = new OggOpusDecoder();
      try {
        await decoder.ready;
        const decoded = await decoder.decodeFile(bytes);
        if (decoded.errors.length) throw new Error('语音解码失败。');
        wav = writeWav(decoded.channelData, decoded.sampleRate);
      } finally { decoder.free(); }
    } else if (bytes.subarray(0, 4).toString('ascii') !== 'RIFF' || bytes.subarray(8, 12).toString('ascii') !== 'WAVE') {
      wav = await this.decodeRemoteMedia(bytes);
    }
    const result = await this.transcribeWavBase64(wav.toString('base64'), config);
    if (!result.ok || !result.text) throw new Error(result.error || '语音识别失败。');
    return result.text;
  }

  private async decodeRemoteMedia(bytes: Buffer): Promise<Buffer> {
    const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
    const abort = setTimeout(() => { if (!window.isDestroyed()) window.destroy(); }, 15_000);
    try {
      await window.loadURL('about:blank');
      const result: ArrayBuffer = await window.webContents.executeJavaScriptInIsolatedWorld(1002, [{ code: `
        (async () => {
          const binary = atob(${JSON.stringify(bytes.toString('base64'))});
          const data = Uint8Array.from(binary, (char) => char.charCodeAt(0));
          const decoder = new OfflineAudioContext(1, 1, 16000);
          const audio = await decoder.decodeAudioData(data.buffer);
          if (!audio.length || audio.length > 2880000) throw new Error('语音超过三分钟。');
          const mono = new Float32Array(audio.length);
          for (let i = 0; i < audio.numberOfChannels; i++) {
            const channel = audio.getChannelData(i);
            for (let j = 0; j < channel.length; j++) mono[j] += channel[j] / audio.numberOfChannels;
          }
          return mono.buffer;
        })()
      ` }]);
      if (!(result instanceof ArrayBuffer)) throw new Error('无法读取语音样本。');
      return writeWav([new Float32Array(result)], 16000);
    } finally {
      clearTimeout(abort);
      if (!window.isDestroyed()) window.destroy();
    }
  }

  private findLocalWhisperBin(): { bin: string; kind: 'whisper' | 'mlx_whisper' } | null {
    const candidates: Array<{ bin: string; kind: 'whisper' | 'mlx_whisper' }> = [
      { bin: '/opt/homebrew/bin/mlx_whisper', kind: 'mlx_whisper' },
      { bin: '/opt/homebrew/bin/whisper-cli', kind: 'whisper' },
      { bin: '/opt/homebrew/bin/whisper', kind: 'whisper' },
      { bin: '/usr/local/bin/whisper', kind: 'whisper' },
      { bin: path.join(os.homedir(), '.local/bin/whisper'), kind: 'whisper' },
      { bin: path.join(os.homedir(), '.local/bin/mlx_whisper'), kind: 'mlx_whisper' }
    ];
    for (const c of candidates) {
      if (fs.existsSync(c.bin)) return c;
    }
    return null;
  }

  private async runLocalWhisperCli(wavPath: string): Promise<string | null> {
    const found = this.findLocalWhisperBin();
    if (!found) return null;

    const outDir = os.tmpdir();
    try {
      await execFileAsync(
        found.bin,
        [wavPath, '--output_format', 'txt', '--output_dir', outDir, '--language', 'zh'],
        { timeout: 25000 }
      );
      const txtFile = path.join(
        outDir,
        `${path.basename(wavPath, path.extname(wavPath))}.txt`
      );
      if (fs.existsSync(txtFile)) {
        const text = fs.readFileSync(txtFile, 'utf-8').trim();
        fs.unlinkSync(txtFile);
        if (text) return text;
      }
    } catch {}
    return null;
  }

  private async runOpenAiCompatibleWhisper(
    wavPath: string,
    aiConfig: AIModelConfig
  ): Promise<string | null> {
    try {
      const endpoint = (
        aiConfig.asrEndpoint?.trim() ||
        `${(aiConfig.baseUrl || '').replace(/\/+$/, '')}/audio/transcriptions`
      ).trim();
      if (!endpoint.startsWith('http')) return null;

      const wavBytes = fs.readFileSync(wavPath);
      const form = new FormData();
      form.append('file', new Blob([wavBytes], { type: 'audio/wav' }), 'speech.wav');
      form.append('model', aiConfig.asrModel?.trim() || 'whisper-1');

      const headers: Record<string, string> = {};
      if (aiConfig.apiKey) headers['Authorization'] = `Bearer ${aiConfig.apiKey}`;
      if (aiConfig.workspaceId) headers['X-DashScope-WorkSpace'] = aiConfig.workspaceId;

      const resp = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: form
      });
      if (!resp.ok) return null;
      const data = (await resp.json()) as any;
      return typeof data?.text === 'string' && data.text.trim() ? data.text.trim() : null;
    } catch {
      return null;
    }
  }

  async transcribeWavBase64(
    wavBase64: string,
    aiConfig: AIModelConfig
  ): Promise<{ ok: boolean; text?: string; engine?: string; error?: string }> {
    if (!wavBase64) return { ok: false, error: '录音数据为空' };

    const temp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'petpilot-asr-'));
    const wavPath = path.join(temp, `${path.basename(temp)}.wav`);
    try {
      fs.writeFileSync(wavPath, Buffer.from(wavBase64, 'base64'), { mode: 0o600 });
      const preferred = aiConfig.asrEngine || 'native';

      if (preferred === 'whisper_cli') {
        const cliText = await this.runLocalWhisperCli(wavPath);
        if (cliText) return { ok: true, text: cliText, engine: 'whisper_cli' };
      } else if (preferred === 'openai_whisper') {
        const apiText = await this.runOpenAiCompatibleWhisper(wavPath, aiConfig);
        if (apiText) return { ok: true, text: apiText, engine: 'whisper_api' };
      }

      // Default & universal offline fallback: Native OS Speech Engine (Apple Silicon SFSpeechRecognizer / Windows Speech)
      const nativeRes = await this.osDriver.transcribeWavNative(wavPath);
      if (nativeRes.ok && nativeRes.text) {
        return nativeRes;
      }

      // Secondary fallback: try local whisper CLI if installed
      const fallbackCli = await this.runLocalWhisperCli(wavPath);
      if (fallbackCli) {
        return { ok: true, text: fallbackCli, engine: 'whisper_cli' };
      }

      return {
        ok: false,
        error: nativeRes.error || '未能识别语音，请确认已开启麦克风与系统语音识别权限'
      };
    } finally {
      try {
        fs.rmSync(temp, { recursive: true, force: true });
      } catch {}
    }
  }
}
