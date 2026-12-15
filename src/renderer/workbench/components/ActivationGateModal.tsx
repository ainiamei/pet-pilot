import React, { useState } from 'react';
import { copyText } from '../../shared/copyText';

export interface LicenseStatusView {
  activated: boolean;
  machineId: string;
  activatedAt?: string;
  reason?: string;
  license?: {
    v: 1;
    id: string;
    tier: 'personal' | 'pro' | 'team';
    holder?: string;
    issuedAt: string;
    expiresAt?: string;
    machineId?: string;
  };
}

export const ActivationGateModal: React.FC<{
  status: LicenseStatusView;
  onActivated: (nextStatus: LicenseStatusView) => void;
}> = ({ status, onActivated }) => {
  const [code, setCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [copiedId, setCopiedId] = useState(false);

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = code.trim();
    if (!trimmed) {
      setError('请粘贴离线激活码（以 PP1. 开头）。');
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      const res = await window.pilotAPI?.activateLicense?.(trimmed);
      if (res?.ok && res.status?.activated) {
        onActivated(res.status);
      } else {
        setError(res?.error || '激活码校验失败，请检查是否完整复制。');
      }
    } catch (err: any) {
      setError(err?.message || '激活过程中发生异常，请重试。');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="activation-gate-title"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 9999,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 20,
        background: 'rgba(15, 23, 42, 0.72)',
        backdropFilter: 'blur(12px)'
      }}
    >
      <div
        style={{
          width: '100%',
          maxWidth: 500,
          borderRadius: 18,
          padding: '28px 28px 24px',
          background: 'var(--panel-bg, #ffffff)',
          color: 'var(--text-primary, #0f172a)',
          border: '1px solid var(--border-subtle, rgba(148,163,184,0.28))',
          boxShadow: '0 24px 64px rgba(0, 0, 0, 0.35)'
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 }}>
          <span style={{ fontSize: 28 }} aria-hidden="true">🐾</span>
          <div>
            <h2 id="activation-gate-title" style={{ margin: 0, fontSize: 20, fontWeight: 700 }}>
              欢迎使用 PetPilot（灵爪助手）
            </h2>
            <div style={{ fontSize: 12.5, opacity: 0.72, marginTop: 2 }}>
              首次使用需输入离线激活码 · Ed25519 本地数字签名校验，无需联网
            </div>
          </div>
        </div>

        <div
          style={{
            marginTop: 16,
            marginBottom: 14,
            padding: '10px 12px',
            borderRadius: 10,
            background: 'var(--bg-subtle, rgba(148,163,184,0.12))',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            fontSize: 12.5
          }}
        >
          <div>
            <span style={{ opacity: 0.72 }}>本机设备码：</span>
            <code style={{ fontWeight: 600, letterSpacing: 0.5 }}>{status.machineId}</code>
          </div>
          <button
            type="button"
            className="btn btn-ghost"
            style={{ fontSize: 11.5, padding: '3px 9px' }}
            onClick={async () => {
              try {
                await copyText(status.machineId);
                setCopiedId(true);
                setTimeout(() => setCopiedId(false), 1800);
              } catch {
                // ignore
              }
            }}
          >
            {copiedId ? '✓ 已复制' : '复制设备码'}
          </button>
        </div>

        <form onSubmit={handleSubmit}>
          <label
            htmlFor="offline-activation-code"
            style={{ display: 'block', fontSize: 12.5, fontWeight: 600, marginBottom: 6 }}
          >
            离线激活码
          </label>
          <textarea
            id="offline-activation-code"
            rows={4}
            autoFocus
            spellCheck={false}
            placeholder="请粘贴以 PP1. 开头的完整离线激活码…"
            value={code}
            onChange={(e) => {
              setCode(e.target.value);
              if (error) setError('');
            }}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                void handleSubmit();
              }
            }}
            style={{
              width: '100%',
              resize: 'vertical',
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              fontSize: 12.5,
              padding: '10px 12px',
              borderRadius: 10,
              border: '1px solid var(--border-subtle, rgba(148,163,184,0.38))',
              background: 'var(--input-bg, transparent)',
              color: 'inherit',
              boxSizing: 'border-box'
            }}
          />

          {error && (
            <div
              role="alert"
              style={{
                marginTop: 10,
                padding: '8px 10px',
                borderRadius: 8,
                background: 'rgba(239, 68, 68, 0.12)',
                color: '#dc2626',
                fontSize: 12.5
              }}
            >
              ⚠️ {error}
            </div>
          )}

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 16, gap: 10 }}>
            <span style={{ fontSize: 11.5, opacity: 0.65 }}>
              🔒 激活状态仅保存在本机，不上传任何隐私数据
            </span>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={submitting || !code.trim()}
              style={{ padding: '8px 18px', fontSize: 13.5, fontWeight: 600 }}
            >
              {submitting ? '校验中…' : '🔑 立即离线激活'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
