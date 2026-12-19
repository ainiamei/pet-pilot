import { randomUUID } from 'node:crypto';
import type {
  AgentPhase,
  AgentSession,
  AppSettings,
  ChatMessage,
  ChatQuickAction,
  ToolCallEntry
} from '../../shared/types';
import { PersonalAgendaConnector } from '../connectors/personalAgenda';
import { WinAgendaConnector } from '../connectors/winAgenda';
import type { OSDriver } from '../drivers/osDriver';
import type { AppStore } from '../store/appStore';
import { captureCrossAppRelayContext } from './contextRelay';
import { executeImMessengerTool, type ImJournal, type ImMessengerArgs } from './imMessengerTool';
import { resolveEffectiveApprovalPolicy } from './execPolicy';
import type { FastLaneIntent } from './localMicroRouter';
import { executeNativeDesktopSkill } from './nativeDesktopSkills';
import { executeSystemQuickTool } from './tools/systemQuickTools';
import { fetchLiveWeatherReport } from './tools/webSearchTool';

export interface DeterministicFastLaneDeps {
  fastLaneIntent:
    | FastLaneIntent
    | { kind: 'im_choice'; choice: NonNullable<ChatQuickAction['contactChoice']> };
  imJournal: ImJournal;
  originalContent: string;
  session: AgentSession;
  assistantMsg: ChatMessage;
  settings: AppSettings;
  startedAt: number;
  signal: AbortSignal;
  osDriver: OSDriver;
  store: AppStore;
  publishReply: () => void;
  markTool: (acted: boolean) => void;
  onPresenceChange: (state: { phase: AgentPhase; statusText: string; sessionId: string }) => void;
  approveImSend: (summary: string) => Promise<boolean>;
}

export interface DeterministicFastLaneResult {
  ok: boolean;
  toolName: string;
  detailText: string;
  session: AgentSession;
}

/**
 * Modular executor for zero-LLM deterministic fast-lane intents
 * (IM text/file relay, system quick tools, native desktop skills, safe math,
 * live weather via Open-Meteo, and personal agenda reminders).
 * Extracted from `orchestrator.ts` for clean separation and isolated unit testing.
 */
export async function executeDeterministicFastLane(
  deps: DeterministicFastLaneDeps
): Promise<DeterministicFastLaneResult> {
  const {
    fastLaneIntent,
    originalContent,
    session,
    assistantMsg,
    settings,
    startedAt,
    signal,
    osDriver,
    store,
    publishReply,
    markTool,
    onPresenceChange,
    approveImSend
  } = deps;

  const fastToolName =
    fastLaneIntent.kind === 'im_send_file_relay' ||
    fastLaneIntent.kind === 'im_send_text' ||
    fastLaneIntent.kind === 'im_choice'
      ? 'im_messenger'
      : fastLaneIntent.kind === 'system_quick'
        ? 'system_quick_tools'
        : fastLaneIntent.kind === 'native_desktop'
          ? 'native_desktop_skill'
          : fastLaneIntent.kind === 'safe_math'
            ? 'deterministic_calculator'
            : fastLaneIntent.kind === 'live_weather'
              ? 'web_search'
              : 'personal_agenda';

  const imArgs: ImMessengerArgs | undefined =
    fastLaneIntent.kind === 'im_choice'
      ? {
          action: fastLaneIntent.choice.pendingAction,
          app: fastLaneIntent.choice.app,
          recipient: fastLaneIntent.choice.resolvedName,
          text: fastLaneIntent.choice.text,
          filePath: fastLaneIntent.choice.filePath
        }
      : fastLaneIntent.kind === 'im_send_file_relay'
        ? {
            action: 'send_file',
            app: fastLaneIntent.app,
            recipient: fastLaneIntent.recipient,
            text: fastLaneIntent.caption
          }
        : fastLaneIntent.kind === 'im_send_text'
          ? {
              action: 'send_text',
              app: fastLaneIntent.app,
              recipient: fastLaneIntent.recipient,
              text: fastLaneIntent.text
            }
          : undefined;
  const fastArgs: Record<string, unknown> =
    fastLaneIntent.kind === 'im_choice' ||
    fastLaneIntent.kind === 'im_send_file_relay' ||
    fastLaneIntent.kind === 'im_send_text'
      ? { ...imArgs }
      : fastLaneIntent.kind === 'system_quick'
        ? { ...fastLaneIntent.args }
        : fastLaneIntent.kind === 'native_desktop'
          ? { ...fastLaneIntent.args }
          : fastLaneIntent.kind === 'safe_math'
            ? { expression: fastLaneIntent.expression }
            : fastLaneIntent.kind === 'live_weather'
              ? { query: `${fastLaneIntent.city}天气`, fastLane: 'open-meteo' }
              : { action: 'reminder', title: fastLaneIntent.title, due: fastLaneIntent.dueAt };

  const call: ToolCallEntry = {
    id: randomUUID(),
    name: fastToolName,
    args: fastArgs,
    status: 'running'
  };
  assistantMsg.routeBadge = '⚡ 确定性快车道';
  assistantMsg.toolCalls = assistantMsg.toolCalls || [];
  assistantMsg.toolCalls.push(call);
  onPresenceChange({
    phase: fastToolName === 'personal_agenda' ? 'coding' : 'computer_use',
    statusText: '正在执行快捷指令…',
    sessionId: session.id
  });
  publishReply();

  let ok = false;
  let detailText = '';

  let fileVerified = false;
  if (imArgs) {
    if (fastLaneIntent.kind === 'im_send_file_relay') {
      const relay = await captureCrossAppRelayContext(fastLaneIntent.fileHint, osDriver).catch(
        () => undefined
      );
      imArgs.filePath = relay?.resolvedFilePath;
      call.args.filePath = imArgs.filePath;
    }
    const confirm =
      settings.ai.confirmVerifiedDesktopMessages ||
      (imArgs.action === 'send_file' && resolveEffectiveApprovalPolicy(settings.ai) !== 'never');
    const imRes =
      imArgs.action === 'send_file' && !imArgs.filePath
        ? { ok: false, text: '没有找到唯一匹配的附件。请指定完整路径，未发送文件。' }
        : await executeImMessengerTool(imArgs, {
            osDriver,
            workspaceDir: session.currentCwd || session.workspaceDir,
            signal,
            memories: fastLaneIntent.kind === 'im_choice' ? undefined : settings.memories,
            journal: deps.imJournal,
            approveSend: confirm ? approveImSend : undefined
          });
    if (imRes.dispatchId && imRes.ok) call.verification = 'receipt';
    fileVerified = imRes.fileVerified === true;
    ok = imRes.ok;
    detailText = imRes.text;
    if (imRes.quickActions?.length) assistantMsg.quickActions = imRes.quickActions;
  } else if (fastLaneIntent.kind === 'system_quick') {
    const sysRes = await executeSystemQuickTool(
      fastLaneIntent.args,
      session.currentCwd || session.workspaceDir
    );
    ok = sysRes.ok;
    detailText = sysRes.text;
  } else if (fastLaneIntent.kind === 'native_desktop') {
    const deskRes = await executeNativeDesktopSkill(fastLaneIntent.args, osDriver, signal);
    ok = deskRes.ok;
    detailText = deskRes.text;
  } else if (fastLaneIntent.kind === 'safe_math') {
    ok = true;
    detailText = fastLaneIntent.formatted;
  } else if (fastLaneIntent.kind === 'live_weather') {
    const report = await fetchLiveWeatherReport(fastLaneIntent.city).catch(() => null);
    if (report) {
      ok = true;
      detailText = report;
    } else {
      ok = false;
      detailText = `暂时无法连接实时气象源查询「${fastLaneIntent.city}」天气，请检查网络后重试。`;
    }
  } else if (fastLaneIntent.kind === 'agenda_reminder') {
    const winConn = new WinAgendaConnector(
      () => session.workspaceDir,
      () => store.getSettings().todos ?? [],
      (title, dueAt) => store.addTodo({ title, dueAt })
    );
    const agendaConn = new PersonalAgendaConnector(osDriver, winConn);
    try {
      const saved = await agendaConn.create('reminder', {
        title: fastLaneIntent.title,
        due: fastLaneIntent.dueAt
      });
      ok = true;
      detailText = `已为你创建提醒事项：「${saved.title}」${
        fastLaneIntent.dueAt ? `（提醒时间：${new Date(fastLaneIntent.dueAt).toLocaleString()}）` : ''
      }。`;
    } catch (e) {
      ok = false;
      detailText = `创建提醒事项未成功：${e instanceof Error ? e.message : String(e)}`;
    }
  }

  markTool(true);
  call.durationMs = Date.now() - startedAt;
  call.status = ok ? 'done' : 'error';
  call.result = assistantMsg.content = detailText;
  assistantMsg.runStatus = ok ? 'completed' : fileVerified ? 'partially_completed' : 'needs_verification';
  if (ok) delete session.checkpoint;
  onPresenceChange({
    phase: ok ? 'completed' : 'needs_verification',
    statusText: detailText.slice(0, 60),
    sessionId: session.id
  });
  return { ok, toolName: fastToolName, detailText, session };
}
