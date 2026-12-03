import type { TakeoverGate } from '../../shared/types';
import type { SemanticBrowserEngine } from '../drivers/browserEngine';

const authPath = /(?:^|\/)(?:login|log-in|sign-in|signin|oauth|sso|captcha|challenge|mfa|2fa|verify-identity)(?:[\/.]|$)/i;
const signIn = /^(?:请先|请)?(?:登录|登入|扫码登录|账号验证|身份验证|sign in|log in|verify your identity)(?:\s|$|[：:])/i;
const challenge = /(?:verify (?:that )?you are (?:a )?human|security check|prove (?:that )?you are human|人机验证|安全验证|图形验证码|扫码登录|短信验证码|身份验证)/i;
const normalize = (text: string) => text.normalize('NFKC').replace(/\s+/g, ' ').trim();

export interface BrowserAuthSurface {
  url: string;
  tabId: string;
  profile: TakeoverGate['profile'];
  password: boolean;
  verification: boolean;
  challengeFrame: boolean;
  heading: string;
}

export function browserAuthGate(surface?: BrowserAuthSurface): TakeoverGate | undefined {
  if (!surface) return;
  const path = new URL(surface.url).pathname;
  const gate = surface.challengeFrame || surface.verification || challenge.test(surface.heading) ? 'verification'
    : surface.password && (authPath.test(path) || signIn.test(surface.heading)) ? 'login' : undefined;
  if (!gate) return;
  return { kind: gate, surface: 'browser', tabId: surface.tabId, profile: surface.profile, url: surface.url };
}

export function desktopAuthGate(labels: string[], appName?: string): TakeoverGate | undefined {
  const explicit = labels.some((label) => challenge.test(label));
  const password = labels.some((label) => /^(?:密码|密码输入框|password|secure text field)$/i.test(label.trim()));
  const login = labels.some((label) => signIn.test(label.trim()));
  if (explicit || (password && login)) return { kind: explicit ? 'verification' : 'login', surface: 'desktop', appName };
}

export function takeoverMessage(gate: TakeoverGate): string {
  if (gate.kind === 'ambiguous_target') return '当前界面有多个可能的目标。请在目标窗口确认并操作，再继续任务。';
  if (gate.kind === 'visible_blocker') return '请在目标网页完成接管操作。任务会等待页面阻碍消失。';
  return gate.kind === 'login' ? '目标界面需要登录。请亲自在目标窗口登录，任务会等待你的操作。'
    : '目标界面需要身份验证。请亲自在目标窗口完成验证码、扫码或其他验证。';
}

export async function browserBlockerGate(engine: SemanticBrowserEngine, surface: BrowserAuthSurface | undefined,
  text: string): Promise<TakeoverGate | undefined> {
  const blockerText = normalize(text);
  if (!surface || !blockerText || blockerText.length > 160) return;
  const page = await engine.readEvidencePage(surface.tabId);
  if (page?.url !== surface.url || !page.complete || !page.lines.some((line) => normalize(line) === blockerText)) return;
  return { kind: 'visible_blocker', surface: 'browser', url: surface.url, tabId: surface.tabId, profile: surface.profile, blockerText };
}

export async function browserTakeoverResolved(engine: SemanticBrowserEngine, gate: TakeoverGate): Promise<boolean> {
  if (gate.surface !== 'browser' || !gate.url || !gate.tabId) return false;
  const current = await engine.readAuthSurface(gate.tabId);
  if (!current || current.profile !== gate.profile || browserAuthGate(current) || current.password || current.verification) return false;
  const before = new URL(gate.url);
  const after = new URL(current.url);
  if (before.origin !== after.origin) return false;
  if (gate.kind === 'visible_blocker') {
    const page = await engine.readEvidencePage(gate.tabId);
    return Boolean(gate.blockerText && page?.complete && page.url === current.url &&
      !page.lines.some((line) => normalize(line) === gate.blockerText));
  }
  return before.pathname !== after.pathname || !authPath.test(after.pathname);
}

export class TakeoverRequired extends Error {
  constructor(readonly gate: TakeoverGate) { super(takeoverMessage(gate)); }
}
