const status = document.getElementById('state');
const code = document.getElementById('code');
for (const action of ['grant', 'revoke']) {
  document.getElementById(action).addEventListener('click', async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    try {
      const reply = await chrome.runtime.sendMessage({ action, tab: tab.id, code: code.value.trim() });
      status.textContent = reply.ok ? (action === 'grant' ? '已交给 PetPilot，回到工作台说明任务。' : '接管已停止。') : reply.error;
      if (reply.ok) code.value = '';
    } catch {
      status.textContent = '无法连接本机 PetPilot。请确认应用已打开，再复制配对码。';
    }
  });
}
