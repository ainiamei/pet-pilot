import { TaskOperationsPanel } from '../components/TaskOperationsPanel';
import PersonalHubTab from './PersonalHubTab';
import type { WorkbenchState } from '../useWorkbenchState';

export default function PersonalHubRoute({ model }: { model: WorkbenchState }) {
  const {
    clipboardHistory, desktopAvailable, flashBanner, handleSend, permissions, sessions, setActiveNav,
    setClipboardHistory, setSettings, settings, useSession,
  } = model;
  if (!settings) return null;

  return (
    <>
    <PersonalHubTab
      settings={settings}
      setSettings={setSettings}
      clipboardHistory={clipboardHistory}
      setClipboardHistory={setClipboardHistory}
      flashBanner={flashBanner}
      onJumpAsk={(prompt) => { setActiveNav('tasks'); void handleSend(prompt); }}
      onOpenSession={(id) => {
        const session = sessions.find((entry) => entry.id === id);
        if (session) useSession(session);
        else flashBanner('来源会话已删除。');
      }}
    >
      {desktopAvailable && <TaskOperationsPanel jobs={model.backgroundTasks} macOS={permissions.platform === 'darwin'} rules={settings.eventRules ?? []}
        openSession={(job) => {
          const item = model.inbox.find((task) => task.id === job.id && task.sessionId === job.sessionId &&
            task.version === job.queueVersion) ?? model.results.find((result) => result.id === job.id &&
            result.sessionId === job.sessionId && result.outcomeId === job.outcome?.id && result.messageId);
          if (item) return model.openTask(item);
          const session = sessions.find((entry) => entry.id === job.sessionId);
          if (session) useSession(session);
          else flashBanner('原会话已归档或删除。');
        }} notify={flashBanner} />}
    </PersonalHubTab>
    </>
  );
}
