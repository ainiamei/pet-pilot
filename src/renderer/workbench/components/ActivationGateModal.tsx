import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { copyText } from '../../shared/copyText';
import { WorkbenchIcon } from '../WorkbenchIcon';
import './activationGate.css';

type GateState = 'checking' | 'unavailable' | 'active' | { machineId: string; reason?: string };

function readStatus(status: unknown): GateState {
  if (!status || typeof status !== 'object' || !('activated' in status)) return 'unavailable';
  if (status.activated === true) return 'active';
  if (
    status.activated !== false ||
    !('machineId' in status) ||
    typeof status.machineId !== 'string' ||
    !status.machineId.trim()
  )
    return 'unavailable';
  const reason = 'reason' in status && typeof status.reason === 'string' ? status.reason : undefined;
  return { machineId: status.machineId, reason: reason?.startsWith('尚未激活') ? undefined : reason };
}

/** An activation or deactivation event takes precedence over an older, slower startup read. */
export function ActivationGateModal({ onActivated }: { onActivated: () => void }) {
  const [state, setState] = useState<GateState>('checking');
  const [attempt, setAttempt] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const revision = useRef(0);
  const wasOpen = useRef(false);
  useEffect(() => {
    const request = ++revision.current;
    let alive = true;
    const timer = window.setTimeout(() => {
      if (revision.current === request) {
        setState('unavailable');
        setRetrying(false);
      }
    }, 8000);
    const receive = (status: unknown) => {
      if (!alive) return;
      window.clearTimeout(timer);
      revision.current++;
      setState(readStatus(status));
      setRetrying(false);
    };
    const unsubscribe = window.pilotAPI.onLicenseUpdate?.(receive);
    void Promise.resolve()
      .then(() => window.pilotAPI.getLicenseStatus())
      .then((status: unknown) => {
        if (revision.current === request) receive(status);
      })
      .catch(() => {
        if (revision.current === request) receive(null);
      });
    return () => {
      alive = false;
      window.clearTimeout(timer);
      unsubscribe?.();
    };
  }, [attempt]);

  useEffect(() => {
    if (state === 'active' && wasOpen.current) onActivated();
    wasOpen.current = typeof state === 'object';
  }, [state, onActivated]);

  if (state === 'active' || state === 'checking') return null;
  return (
    <ActivationDialog
      state={state}
      retrying={retrying}
      retry={() => {
        setRetrying(true);
        setAttempt((count) => count + 1);
      }}
      activate={async (code) => {
        const request = revision.current;
        const result = await window.pilotAPI.activateLicense(code);
        if (request !== revision.current) return;
        if (result?.ok !== true || readStatus(result.status) !== 'active') {
          return typeof result?.error === 'string' && result.error
            ? result.error
            : '校验失败，请检查完整的激活码。';
        }
        revision.current++;
        setState('active');
      }}
    />
  );
}

function ActivationDialog({
  state,
  retrying,
  retry,
  activate
}: {
  state: 'unavailable' | { machineId: string; reason?: string };
  retrying: boolean;
  retry: () => void;
  activate: (code: string) => Promise<string | undefined>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const inFlight = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const unavailable = state === 'unavailable';

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    return () => element.close();
  }, []);
  useLayoutEffect(() => {
    if (!unavailable) field.current?.focus();
  }, [unavailable]);

  async function submit() {
    if (inFlight.current || !code.trim()) return;
    inFlight.current = true;
    setSubmitting(true);
    setError('');
    try {
      const problem = await activate(code.trim());
      if (problem) setError(problem);
    } catch {
      setError('无法完成校验，请保留激活码并重试。');
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="activation-gate"
      aria-labelledby="activation-gate-title"
      aria-describedby="activation-intro"
      onCancel={(event) => event.preventDefault()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <div className="activation-brand">
        <WorkbenchIcon name="pet_studio" />
        PetPilot
      </div>
      <h2 id="activation-gate-title">{unavailable ? '暂时无法读取激活状态' : '激活这台设备'}</h2>
      {unavailable ? (
        <>
          <p id="activation-intro" role="alert">
            请重新检查本机的激活记录。重试不会清空输入内容。
          </p>
          <button className="btn btn-primary" type="button" disabled={retrying} onClick={retry}>
            {retrying ? '正在检查…' : '重新检查'}
          </button>
        </>
      ) : (
        <>
          <p id="activation-intro">粘贴收到的激活码即可开始使用。校验在这台电脑上完成，无需联网。</p>
          <div className="activation-machine">
            <div>
              <span>本机设备码</span>
              <code>{state.machineId}</code>
            </div>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={async () => {
                try {
                  await copyText(state.machineId);
                  setNotice('已复制设备码');
                } catch {
                  setNotice('复制失败，请选中设备码手动复制。');
                }
              }}
            >
              <WorkbenchIcon name="copy" />
              复制设备码
            </button>
          </div>
          <p className="activation-help" role="status">
            {notice || '还没有激活码？请将设备码提供给软件提供方。'}
          </p>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
            aria-busy={submitting}
          >
            <label htmlFor="offline-activation-code">离线激活码</label>
            <textarea
              id="offline-activation-code"
              ref={field}
              rows={3}
              autoComplete="off"
              spellCheck={false}
              readOnly={submitting}
              placeholder="粘贴以 PP1. 开头的完整激活码"
              value={code}
              aria-invalid={!!error}
              aria-describedby={error ? 'activation-error' : undefined}
              onChange={(event) => {
                setCode(event.target.value);
                setError('');
              }}
              onKeyDown={(event) => {
                if (
                  event.key === 'Enter' &&
                  (event.metaKey || event.ctrlKey) &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  if (!event.repeat) void submit();
                }
              }}
            />
            {(error || state.reason) && (
              <p id="activation-error" role="alert">
                {error || state.reason}
              </p>
            )}
            <button type="submit" className="btn btn-primary" disabled={submitting || !code.trim()}>
              {submitting ? '正在校验…' : '激活并继续'}
            </button>
          </form>
        </>
      )}
    </dialog>
  );
}
