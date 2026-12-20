import { createContext, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { terminalQuoteVersion } from '../../../shared/terminalQuote';
import type { TerminalQuote } from '../../../shared/sourceQuote';
import type { WorkbenchState } from '../useWorkbenchState';
import { digest } from './messageSelection';
import { attachSourceQuote } from './SourceQuotes';
import { pickTerminal, resolvePick, type TerminalPick } from './terminalSelection';

export const LocatedTerminal = createContext<TerminalQuote | undefined>(undefined);
export const TerminalComposer = createContext<((pre: HTMLPreElement) => void) | undefined>(undefined);

/** A live pin is ephemeral. Only a verified reference to a final log can enter
 * the draft, including when the user has already started typing a follow-up. */
export function useTerminalComposer(model: WorkbenchState) {
  const [pending, setPending] = useState<TerminalPick>();
  const [failure, setFailure] = useState('');
  const latest = useRef<WorkbenchState | null>(null);
  const session = model.currentSession;
  useLayoutEffect(() => {
    latest.current = model;
    return () => {
      latest.current = null;
    };
  }, [model]);

  const cancel = useCallback(() => {
    setPending(undefined);
    setFailure('');
  }, []);
  useLayoutEffect(() => cancel(), [model.currentSessionId, cancel]);

  const capture = useCallback(
    (pre: HTMLPreElement) => {
      const active = latest.current;
      if (!active?.currentSession || active.currentSession.id !== active.currentSessionId || !pre.isConnected)
        return;
      if (pending && !failure) {
        active.flashBanner('请先等待当前输出核对完毕，或取消这次引用。');
        return;
      }
      try {
        const selection = pre.ownerDocument.getSelection();
        const pick = pickTerminal(pre, active.currentSession, selection);
        setFailure('');
        setPending(pick);
        selection?.removeAllRanges();
        active.composerInput.current?.focus();
      } catch (error) {
        active.flashBanner(error instanceof Error ? error.message : '无法引用命令输出。');
      }
    },
    [pending, failure]
  );

  useEffect(() => {
    if (!pending || failure || !session || pending.range.sessionId !== session.id) return;
    let disposed = false;
    async function confirm(pick: TerminalPick) {
      if (!session) return;
      const resolved = await resolvePick(pick, session);
      if (!resolved) return;
      const { payload, range } = resolved;
      const quote: TerminalQuote = {
        kind: 'terminal',
        id: crypto.randomUUID(),
        ...range,
        digest: await digest(payload)
      };
      const active = latest.current;
      if (disposed || active?.currentSessionId !== range.sessionId) return;
      if (terminalQuoteVersion(active.currentSession ?? undefined, range) !== payload)
        throw new Error('原命令记录已变化，请重新选择。');
      attachSourceQuote(active, quote);
      cancel();
    }
    void confirm(pending).catch((error: unknown) => {
      if (!disposed) setFailure(error instanceof Error ? error.message : '无法核对原命令输出。');
    });
    return () => {
      disposed = true;
    };
  }, [pending, session, failure, cancel]);

  const enabled =
    model.desktopAvailable && model.draftStorage !== 'loading' && session?.id === model.currentSessionId;
  const notice =
    pending && pending.range.sessionId === model.currentSessionId ? (
      <div className="terminal-quote-pending">
        <span role={failure ? 'alert' : 'status'}>
          {failure ||
            (pending.live ? '等待命令结束后核对所选输出。离开会话将取消引用。' : '正在核对所选输出…')}
        </span>
        <button type="button" className="link-btn" onClick={cancel}>
          {failure ? '移除' : '取消引用'}
        </button>
      </div>
    ) : null;
  return { capture: enabled ? capture : undefined, notice, cancel };
}
