import { useState } from 'react';

export function ImportRevocations() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  async function choose() {
    setBusy(true);
    setMessage('');
    try {
      const reply: unknown = await window.pilotAPI.importLicenseRevocations();
      if (reply && typeof reply === 'object' && 'message' in reply && typeof reply.message === 'string')
        setMessage(reply.message);
    } catch {
      setMessage('导入失败，请重新选择管理员签发的名单。');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div>
      <button type="button" className="btn btn-ghost" disabled={busy} onClick={choose}>
        {busy ? '正在核验…' : '导入撤销名单'}
      </button>
      {message && <p role="status">{message}</p>}
    </div>
  );
}
