import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { AIModelConfig } from '../../shared/types';
import { OSDriver } from '../drivers/osDriver';

const execFileAsync = promisify(execFile);

export class VoiceAsrEngine {
  private osDriver: OSDriver;

  constructor(osDriver: OSDriver) {
    this.osDriver = osDriver;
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

    const wavPath = path.join(os.tmpdir(), `petpilot-asr-${Date.now()}.wav`);
    try {
      fs.writeFileSync(wavPath, Buffer.from(wavBase64, 'base64'));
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
        if (fs.existsSync(wavPath)) fs.unlinkSync(wavPath);
      } catch {}
    }
  }
}
