import * as crypto from 'node:crypto';
import type { RemoteProvider } from '../../shared/types';

export interface PairingSessionView {
  provider: RemoteProvider;
  code: string;
  createdAt: number;
  expiresAt: number;
  status: 'waiting' | 'paired' | 'expired';
  boundRecipient?: string;
  boundOperator?: string;
  instruction: string;
}

export interface PairingConsumeResult {
  handled: boolean;
  matched: boolean;
  recipient?: string;
  operator?: string;
  replyText?: string;
}

const BIND_COMMAND_RE = /^(?:\/(?:bind|pair)|绑定|配对)\s+(\d{6})\s*$/i;
const BIND_ATTEMPT_RE = /^(?:\/(?:bind|pair)|绑定|配对)(?:\s+.*)?$/i;

export function parsePairingCommand(text?: string): string | null {
  const clean = String(text || '').trim();
  const m = BIND_COMMAND_RE.exec(clean);
  return m ? m[1] : null;
}

function timingSafeCodeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf-8');
  const bufB = Buffer.from(b, 'utf-8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * One-time 6-digit pairing manager for Feishu, WeCom, and Telegram bots.
 * Eliminates manual entry of `oc_xxx` / `ou_xxx` / numeric chat IDs by allowing
 * the user to send `/bind <6-digit-code>` directly from their phone in a DM.
 */
export class RemotePairingManager {
  private sessions = new Map<RemoteProvider, PairingSessionView>();

  startPairing(provider: RemoteProvider, ttlMs = 10 * 60_000, now = Date.now()): PairingSessionView {
    const code = String(crypto.randomInt(100000, 1000000));
    const providerLabel =
      provider === 'feishu' ? '飞书机器人' : provider === 'wecom' ? '企业微信机器人' : 'Telegram 机器人';
    const session: PairingSessionView = {
      provider,
      code,
      createdAt: now,
      expiresAt: now + Math.max(30_000, ttlMs),
      status: 'waiting',
      instruction: `在手机端打开${providerLabel}单聊，发送：/bind ${code}`
    };
    this.sessions.set(provider, session);
    return { ...session };
  }

  getStatus(provider: RemoteProvider, now = Date.now()): PairingSessionView | null {
    const s = this.sessions.get(provider);
    if (!s) return null;
    if (s.status === 'waiting' && now > s.expiresAt) {
      s.status = 'expired';
    }
    return { ...s };
  }

  cancel(provider: RemoteProvider): boolean {
    return this.sessions.delete(provider);
  }

  /**
   * Checks whether an incoming direct message completes an active pairing session.
   * Only direct (1:1) messages can pair to prevent group-chat hijacking.
   */
  tryConsumePairing(
    provider: RemoteProvider,
    incoming: { direct: boolean; recipient: string; operator: string; text?: string },
    now = Date.now()
  ): PairingConsumeResult {
    const cleanText = String(incoming.text || '').trim();
    const active = this.getStatus(provider, now);
    if (!active || active.status !== 'waiting') {
      if (BIND_ATTEMPT_RE.test(cleanText)) {
        return {
          handled: true,
          matched: false,
          replyText: '当前没有进行中的配对会话或配对码已过期，请在桌面端点击「生成 6 位配对码」后重试。'
        };
      }
      return { handled: false, matched: false };
    }

    const code = parsePairingCommand(cleanText);
    if (!code) {
      if (BIND_ATTEMPT_RE.test(cleanText)) {
        return {
          handled: true,
          matched: false,
          replyText: '配对指令格式应为：/bind 6位数字（例如 /bind 123456）。'
        };
      }
      return { handled: false, matched: false };
    }

    if (!incoming.direct) {
      return {
        handled: true,
        matched: false,
        replyText: '出于安全考虑，仅支持在与机器人的私聊（单聊）中完成配对绑定，请勿在群聊中发送配对码。'
      };
    }

    if (!timingSafeCodeEquals(code, active.code)) {
      return {
        handled: true,
        matched: false,
        replyText: '配对码不匹配，请核对桌面端显示的 6 位配对码。'
      };
    }

    const recipient = String(incoming.recipient || '').trim();
    const operator = String(incoming.operator || '').trim();
    if (!recipient || !operator) {
      return {
        handled: true,
        matched: false,
        replyText: '未能识别当前聊天或操作者身份，请重试。'
      };
    }

    const stored = this.sessions.get(provider);
    if (stored) {
      stored.status = 'paired';
      stored.boundRecipient = recipient;
      stored.boundOperator = operator;
    }

    return {
      handled: true,
      matched: true,
      recipient,
      operator,
      replyText: '✅ 配对成功！本机 Intovo 已锁定你的私聊身份。现在可以直接发送文字或语音远程派活，或发 /start 查看指令。'
    };
  }
}
