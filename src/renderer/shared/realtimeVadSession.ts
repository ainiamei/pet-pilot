// Full-Duplex Hands-Free Voice Activity Detection (VAD) + Instant Barge-In Session
// Continuously monitors microphone energy, preserves pre-roll audio, triggers barge-in when user interrupts assistant speech,
// and emits 16kHz mono 16-bit PCM WAV utterances automatically on natural end-of-speech pauses.

function encodeFloat32ToWavBase64(chunks: Float32Array[], inputSampleRate: number): string {
  const totalLen = chunks.reduce((acc, c) => acc + c.length, 0);
  if (totalLen === 0) return '';

  const merged = new Float32Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.length;
  }

  const targetRate = 16000;
  const ratio = inputSampleRate / targetRate;
  const newLen = Math.max(1, Math.round(merged.length / ratio));
  const pcm16 = new Int16Array(newLen);
  for (let i = 0; i < newLen; i++) {
    const srcIdx = Math.min(merged.length - 1, Math.floor(i * ratio));
    const s = Math.max(-1, Math.min(1, merged[srcIdx]));
    pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }

  const wavBuffer = new ArrayBuffer(44 + pcm16.length * 2);
  const view = new DataView(wavBuffer);
  const writeStr = (pos: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(pos + i, str.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + pcm16.length * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, targetRate, true);
  view.setUint32(28, targetRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, pcm16.length * 2, true);

  const outBytes = new Uint8Array(wavBuffer);
  outBytes.set(new Uint8Array(pcm16.buffer), 44);

  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < outBytes.length; i += step) {
    binary += String.fromCharCode(...outBytes.subarray(i, i + step));
  }
  return btoa(binary);
}

export interface RealtimeVadCallbacks {
  isAssistantSpeakingOrThinking: () => boolean;
  onLevelChange: (level0to100: number, isSpeakingUser: boolean) => void;
  onBargeIn: () => void;
  onUtteranceWav: (wavBase64: string) => void;
  onError?: (message: string) => void;
}

export class RealtimeVadSession {
  private stream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private processor: ScriptProcessorNode | null = null;
  private silentGain: GainNode | null = null;

  private active = false;
  private muted = false;
  private inputSampleRate = 44100;

  private preRollChunks: Float32Array[] = [];
  private speechChunks: Float32Array[] = [];
  private isUserSpeaking = false;
  private voicedMs = 0;
  private silenceMs = 0;
  private utteranceDurationMs = 0;
  private noiseFloor = 0.008;
  private bargeInTriggeredForUtterance = false;
  private lastLevelEmit = 0;

  isActive(): boolean {
    return this.active;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) {
      this.resetUtteranceState();
    }
  }

  private resetUtteranceState(): void {
    this.speechChunks = [];
    this.isUserSpeaking = false;
    this.voicedMs = 0;
    this.silenceMs = 0;
    this.utteranceDurationMs = 0;
    this.bargeInTriggeredForUtterance = false;
  }

  async start(cb: RealtimeVadCallbacks): Promise<void> {
    if (this.active) return;

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1
        }
      });
    } catch (err: any) {
      cb.onError?.(err?.message || '无法访问麦克风，请检查系统麦克风权限');
      throw err;
    }

    const Ctx = window.AudioContext || (window as any).webkitAudioContext;
    this.audioCtx = new Ctx();
    this.inputSampleRate = this.audioCtx.sampleRate || 44100;
    this.source = this.audioCtx.createMediaStreamSource(this.stream);
    this.processor = this.audioCtx.createScriptProcessor(2048, 1, 1);
    // Connect through a 0-gain node so WebAudio drives onaudioprocess without speaker feedback!
    this.silentGain = this.audioCtx.createGain();
    this.silentGain.gain.value = 0;

    this.preRollChunks = [];
    this.resetUtteranceState();
    this.active = true;

    const frameDurationMs = (2048 / this.inputSampleRate) * 1000;
    const maxPreRollFrames = Math.max(4, Math.ceil(280 / frameDurationMs));

    this.processor.onaudioprocess = (e) => {
      if (!this.active || this.muted) {
        const now = Date.now();
        if (now - this.lastLevelEmit > 120) {
          this.lastLevelEmit = now;
          cb.onLevelChange(0, false);
        }
        return;
      }

      const raw = e.inputBuffer.getChannelData(0);
      const copy = new Float32Array(raw);

      let sumSq = 0;
      for (let i = 0; i < copy.length; i++) {
        sumSq += copy[i] * copy[i];
      }
      const rms = Math.sqrt(sumSq / Math.max(1, copy.length));

      // Gently adapt ambient noise floor while not speaking
      if (!this.isUserSpeaking && rms < this.noiseFloor * 2.2) {
        this.noiseFloor = Math.max(0.004, Math.min(0.028, this.noiseFloor * 0.96 + rms * 0.04));
      }

      const assistantBusy = cb.isAssistantSpeakingOrThinking();
      // Slightly higher threshold while assistant TTS is playing to reject acoustic echo bleed
      const baseThreshold = Math.max(0.015, this.noiseFloor * 2.8);
      const threshold = assistantBusy ? Math.max(0.032, baseThreshold * 1.95) : baseThreshold;
      const isVoicedFrame = rms >= threshold;

      const uiLevel = Math.min(100, Math.round(Math.pow(Math.min(1, rms * 9.5), 0.72) * 100));
      const now = Date.now();
      if (now - this.lastLevelEmit >= 55) {
        this.lastLevelEmit = now;
        cb.onLevelChange(uiLevel, this.isUserSpeaking);
      }

      if (!this.isUserSpeaking) {
        this.preRollChunks.push(copy);
        if (this.preRollChunks.length > maxPreRollFrames) {
          this.preRollChunks.shift();
        }

        if (isVoicedFrame) {
          this.voicedMs += frameDurationMs;
          const requiredOnsetMs = assistantBusy ? 210 : 130;
          if (this.voicedMs >= requiredOnsetMs) {
            this.isUserSpeaking = true;
            this.silenceMs = 0;
            this.utteranceDurationMs = this.voicedMs;
            this.speechChunks = [...this.preRollChunks];
            this.preRollChunks = [];

            if (assistantBusy && !this.bargeInTriggeredForUtterance) {
              this.bargeInTriggeredForUtterance = true;
              cb.onBargeIn();
            }
          }
        } else {
          this.voicedMs = Math.max(0, this.voicedMs - frameDurationMs * 0.6);
        }
      } else {
        this.speechChunks.push(copy);
        this.utteranceDurationMs += frameDurationMs;

        if (isVoicedFrame) {
          this.silenceMs = 0;
        } else {
          this.silenceMs += frameDurationMs;
        }

        // Commit utterance after ~800ms of natural pause or 18s max continuous speech
        if (this.silenceMs >= 800 || this.utteranceDurationMs >= 18000) {
          const captured = this.speechChunks;
          const totalSpeechMs = this.utteranceDurationMs - this.silenceMs;
          this.resetUtteranceState();

          if (totalSpeechMs >= 320 && captured.length > 0) {
            const wavB64 = encodeFloat32ToWavBase64(captured, this.inputSampleRate);
            if (wavB64) {
              cb.onUtteranceWav(wavB64);
            }
          }
        }
      }
    };

    this.source.connect(this.processor);
    this.processor.connect(this.silentGain);
    this.silentGain.connect(this.audioCtx.destination);
  }

  flushNow(cb: RealtimeVadCallbacks): void {
    if (!this.active || this.speechChunks.length === 0) return;
    const captured = this.speechChunks;
    this.resetUtteranceState();
    const wavB64 = encodeFloat32ToWavBase64(captured, this.inputSampleRate);
    if (wavB64) cb.onUtteranceWav(wavB64);
  }

  async stop(): Promise<void> {
    this.active = false;
    this.resetUtteranceState();
    this.preRollChunks = [];
    try {
      this.processor?.disconnect();
      this.silentGain?.disconnect();
      this.source?.disconnect();
      this.stream?.getTracks().forEach((t) => t.stop());
      await this.audioCtx?.close();
    } catch {}
    this.processor = null;
    this.silentGain = null;
    this.source = null;
    this.stream = null;
    this.audioCtx = null;
  }
}
