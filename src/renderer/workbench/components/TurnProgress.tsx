import { useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { isLiveCommand, type LiveCommand } from '../../../shared/commandProgress';
import { isTerminalDetail } from '../../../shared/terminalDetail';
import { TerminalDetail } from './TerminalDetail';
import { LocatedTerminal, TerminalComposer } from './TerminalComposer';
import { commandResult, terminalText } from '../../../shared/terminalQuote';
import { testCounts } from '../../../shared/testEvidence';
import type { ChatMessage, PlanStep, TerminalLogRecord, ToolCallEntry } from '../../../shared/types';
import { tableReadProgress } from '../../../shared/tableRead';
import { copyText } from '../../shared/copyText';
import { WorkbenchIcon } from '../WorkbenchIcon';
import { hasTextSelection, useSelectableText } from './textSelection';
import './turnProgress.css';

const browserActions: Record<string, string> = {
  navigate: '打开网页',
  snapshot: '读取页面',
  next_page: '翻到下一页',
  resolve_ref: '定位网页控件',
  click_ref: '点击网页控件',
  fill_ref: '填写网页字段',
  select_ref: '选择网页选项',
  hover_ref: '悬停在网页控件上',
  press_key: '发送按键',
  wait_for_text: '等待网页文字出现',
  wait_for: '等待页面响应',
  upload_files: '上传文件',
  scroll_down: '向下滚动页面',
  scroll_up: '向上滚动页面',
  show_window: '显示浏览器',
  list_external_tabs: '查看外部标签页',
  connect_external_browser: '连接外部浏览器',
  use_builtin_browser: '切换到内置浏览器',
  list_tabs: '查看标签页',
  new_tab: '新建标签页',
  switch_tab: '切换标签页',
  close_tab: '关闭标签页',
  list_downloads: '查看下载记录',
  wait_for_download: '等待下载',
  diagnose_page: '检查网页状态'
};

const desktopActions: Record<string, string> = {
  list_apps: '查看运行中的应用',
  open_or_focus_app: '打开应用',
  inspect_tree: '读取窗口控件',
  press_element: '点击控件',
  right_click_element: '右键点击控件',
  focus_element: '聚焦控件',
  set_element_value: '填写控件'
};

const operations: Record<string, string> = {
  read_file: '读取文件',
  write_file: '写入文件',
  edit_file: '修改文件',
  find_files: '查找文件',
  grep_search: '搜索内容',
  code_symbols: '查找代码符号',
  code_diagnostics: '检查代码',
  lsp_query: '查询代码定义',
  update_plan: '更新计划',
  run_shell: '运行命令',
  os_script: '运行系统脚本',
  git_ops: '检查版本库',
  set_task_checks: '设置验收条件',
  generate_image: '生成图片',
  knowledge_base_search: '搜索知识库',
  web_search_and_read: '搜索网页',
  web_search: '搜索网页',
  office_file: '处理办公文档',
  export_office_document: '导出文档',
  table_aggregate: '汇总表格',
  workflow_ops: '处理工作流',
  native_desktop_skill: '操作桌面应用',
  im_messenger: '处理即时消息',
  wechat_send: '发送微信消息',
  dispatch_subagents: '分配并行任务',
  execute_gui_macro: '执行应用操作',
  visual_screen_fallback: '定位屏幕目标',
  load_skill: '加载技能',
  run_app_skill: '使用技能',
  read_active_context: '读取当前窗口',
  browser_diagnostics: '检查网页状态'
};

function text(value: unknown) {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, 160) : '';
}

function page(value: unknown) {
  if (typeof value !== 'string') return '';
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) ? text(url.host + url.pathname) : '';
  } catch {
    return '';
  }
}

// Display what will be operated on, without echoing entered values or URL credentials.
function operation(tool: ToolCallEntry) {
  const args = tool.args || {};
  const action = text(args.action);
  const name = tool.name;
  if (name === 'browser_fill_fields' || (name === 'browser_control' && action === 'fill_fields')) {
    const fields = Array.isArray(args.fields) ? args.fields.length : 0;
    return ['填写并核对网页表单', fields ? fields + ' 个字段' : '', page(args.url)].filter(Boolean).join(' ');
  }
  if (name === 'browser_control') {
    const progress = tableReadProgress(args);
    if (progress) return progress;
    const verb = Object.hasOwn(browserActions, action) ? browserActions[action] : '操作网页';
    const target = text(args.label) || text(args.ref) || text(args.tabId) || text(args.key) || page(args.url);
    return [verb, target].filter(Boolean).join(' ');
  }
  if (name === 'desktop_app_control') {
    const verb = Object.hasOwn(desktopActions, action) ? desktopActions[action] : '操作桌面应用';
    return [verb, text(args.app), text(args.selector)].filter(Boolean).join(' ');
  }
  if (name === 'im_messenger') {
    const verbs: Record<string, string> = {
      send_text: '发送消息',
      send_file: '发送文件',
      read_recent: '读取最近消息',
      open_chat: '打开会话'
    };
    return [
      Object.hasOwn(verbs, action) ? verbs[action] : operations.im_messenger,
      text(args.app),
      text(args.recipient)
    ]
      .filter(Boolean)
      .join(' ');
  }
  if (name === 'web_search_and_read' && action === 'read_url') return '读取网页 ' + page(args.url);
  if (name === 'web_search_and_read' && action === 'read_urls' && Array.isArray(args.urls)) {
    return '读取 ' + args.urls.length + ' 个网页';
  }
  if (name === 'apply_patch') {
    const file =
      typeof args.patch === 'string'
        ? /^\*\*\* (?:Add|Update|Delete) File: (.+)$/m.exec(args.patch)?.[1]
        : '';
    return '应用补丁 ' + text(file || args.path);
  }
  if (name === 'verify_project') return action === 'review_diff' ? '审查代码改动' : '运行项目检查';
  if (name === 'run_shell') return operations.run_shell;
  const verb = Object.hasOwn(operations, name)
    ? operations[name]
    : '调用 ' + text(name).replace(/__/g, ' · ');
  const target =
    text(args.path) ||
    text(args.file) ||
    text(args.keyword) ||
    text(args.query) ||
    text(args.dir) ||
    text(args.symbol) ||
    text(args.app) ||
    text(args.target) ||
    page(args.url);
  return [verb, target].filter(Boolean).join(' ');
}

function runsCommands(tool: ToolCallEntry) {
  return tool.status === 'running' && ['run_shell', 'verify_project', 'workflow_ops'].includes(tool.name);
}

function matches(event: LiveCommand, sessionId: string, messageId: string, tools: ToolCallEntry[]) {
  const tool = tools[event.toolIndex];
  return (
    event.sessionId === sessionId &&
    event.messageId === messageId &&
    tool?.id === event.toolId &&
    runsCommands(tool)
  );
}

function useLiveCommand(sessionId: string, messageId: string, tools: ToolCallEntry[]) {
  const [live, setLive] = useState<LiveCommand | null>(null);
  const calls = useRef(tools);
  const latestSequence = useRef(-1);
  useLayoutEffect(() => {
    calls.current = tools;
  }, [tools]);
  const active = tools
    .flatMap((tool, index) => (runsCommands(tool) ? [index + ':' + tool.id] : []))
    .join('|');
  useEffect(() => {
    if (!active || !window.pilotAPI?.onLiveCommand || !window.pilotAPI.getLiveCommand) {
      setLive(null);
      return;
    }
    let listening = true;
    const receive = (event: unknown) => {
      if (
        !listening ||
        !isLiveCommand(event) ||
        !matches(event, sessionId, messageId, calls.current) ||
        event.sequence <= latestSequence.current
      )
        return;
      // A close is a new snapshot too. A slower initial read must not resurrect it.
      latestSequence.current = event.sequence;
      if (event.closed) setLive((previous) => (previous?.commandId === event.commandId ? null : previous));
      else setLive(event);
    };
    const unsubscribe = window.pilotAPI.onLiveCommand(receive);
    void window.pilotAPI
      .getLiveCommand(sessionId, messageId)
      .then(receive)
      .catch(() => {});
    return () => {
      listening = false;
      unsubscribe();
    };
  }, [sessionId, messageId, active]);
  return live && matches(live, sessionId, messageId, tools) ? live : null;
}

export function ResponseStatus({ text, waiting = true }: { text: string; waiting?: boolean }) {
  return (
    <div className="response-status" role="status" aria-atomic="true">
      <span className={waiting ? 'response-indicator' : 'response-indicator paused'} aria-hidden="true" />
      <span>{text}</span>
    </div>
  );
}

function localModelStatus(message: ChatMessage) {
  if (message.runStatus !== 'running') return;
  switch (message.latency?.localStage) {
    case 'loading':
      return '正在加载本地模型…';
    case 'queued':
      return '正在等待本地模型空闲…';
    case 'inference':
      return '本地模型正在推理…';
  }
}

function elapsedText(ms: number) {
  return ms < 1000 ? Math.max(1, Math.round(ms)) + ' 毫秒' : (ms / 1000).toFixed(1) + ' 秒';
}

export function TurnWaitTimes({ message }: { message?: ChatMessage }) {
  if (!message?.latency) return null;
  const { queueMs, modelLoadMs = 0, modelQueueMs = 0 } = message.latency;
  const finished = message.runStatus !== 'running';
  const title = '本轮所有本地模型调用的累计耗时，已计入总用时。首字前的部分也计入首字耗时。';
  return (
    <>
      {Number.isFinite(queueMs) && queueMs > 0 && <span>任务排队 {elapsedText(queueMs)}</span>}
      {finished && Number.isFinite(modelLoadMs) && modelLoadMs > 0 && (
        <span title={title}>累计加载模型 {elapsedText(modelLoadMs)}</span>
      )}
      {finished && Number.isFinite(modelQueueMs) && modelQueueMs > 0 && (
        <span title={title}>累计等待模型 {elapsedText(modelQueueMs)}</span>
      )}
    </>
  );
}

type Notify = (message: string) => void;

const corrections = {
  test: '取消测试，改跑静态检查',
  build: '取消构建',
  typecheck: '取消类型检查',
  lint: '取消静态检查',
  custom: '停止当前脚本'
};

export function TurnProgress({
  message,
  sessionId,
  plan,
  fallback,
  approval,
  notify,
  follow
}: {
  message: ChatMessage;
  sessionId: string;
  plan: PlanStep[];
  fallback: string;
  approval?: string;
  notify: Notify;
  follow: () => void;
}) {
  const tools = message.toolCalls ?? [];
  const command = useLiveCommand(sessionId, message.id, tools);
  const current = command
    ? tools[command.toolIndex]
    : [...tools].reverse().find((tool) => tool.status === 'awaiting_approval' || tool.status === 'running');
  const waiting = approval !== undefined || current?.status === 'awaiting_approval';
  const action = current ? operation(current) : '';
  const stopping = Boolean(!waiting && command?.checkKind && fallback === '已收到补充，正在停止原命令…');
  const correction =
    !waiting && !stopping && message.acceptsSteering && command?.checkKind
      ? corrections[command.checkKind]
      : undefined;
  const status = waiting
    ? ['等待审批', action, approval === action ? '' : approval].filter(Boolean).join(' · ')
    : stopping
      ? fallback
      : action
        ? '正在' + action
        : (localModelStatus(message) ?? fallback);
  const step = plan.find((item) => item.status === 'in_progress');
  const failed = plan.filter((item) => item.status === 'failed').length;
  return (
    <div className="turn-progress">
      <ResponseStatus text={status} waiting={!waiting} />
      {plan.length > 0 && (
        <div className="turn-plan-progress">
          计划 {plan.filter((item) => item.status === 'done').length}/{plan.length}
          {failed > 0 && <span> · {failed} 项失败</span>}
          {step && <span> · {step.title}</span>}
        </div>
      )}
      {command && (
        <CommandPanel
          key={command.commandId}
          record={command}
          notify={notify}
          follow={follow}
          stopping={stopping}
          correction={correction}
        />
      )}
    </div>
  );
}

function Duration({ startedAt }: { startedAt: number }) {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    const tick = () => setElapsed(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [startedAt]);
  return <span className="command-duration">{elapsed} 秒</span>;
}

function CommandTiming({ record }: { record: TerminalLogRecord }) {
  const first = record.firstOutputMs;
  const hint =
    typeof first === 'number' && Number.isFinite(first) && first >= 0
      ? '首次输出 ' + first + ' 毫秒'
      : undefined;
  return (
    <span className="command-duration" title={hint}>
      {record.durationMs} 毫秒
      {hint && <span className="command-first-output">，{hint}</span>}
    </span>
  );
}

function tail(text: string) {
  return terminalText(text).replace(/\n+$/, '').split('\n').slice(-3).join('\n');
}

export function commandOutcome(log: TerminalLogRecord) {
  return commandResult(log).state;
}

export function CommandPanel({
  record,
  sessionId,
  notify,
  follow,
  stopping,
  correction,
  quotable
}: {
  record: LiveCommand | TerminalLogRecord;
  sessionId?: string;
  notify: Notify;
  follow?: () => void;
  stopping?: boolean;
  correction?: string;
  quotable?: boolean;
}) {
  const quote = useContext(TerminalComposer);
  const live = 'commandId' in record;
  const target = useContext(LocatedTerminal);
  const locating = !live && target?.logId === record.id && target.messageId === record.messageId;
  const detailButton = useRef<HTMLButtonElement>(null);
  const [requestedDetail, setRequestedDetail] = useState<string>();
  const detail =
    !live && sessionId && quotable && record.messageId && isTerminalDetail(record.detail)
      ? {
          version: JSON.stringify([sessionId, record]),
          target: { sessionId, messageId: record.messageId, logId: record.id },
          metadata: record.detail
        }
      : undefined;
  const showingDetail =
    detail && (locating ? target?.detail : requestedDetail === detail.version) ? detail : undefined;
  const closeDetail = () => {
    setRequestedDetail(undefined);
    detailButton.current?.focus({ preventScroll: true });
  };
  const [manualExpand, setExpanded] = useState(false);
  const expanded = locating || manualExpand || Boolean(showingDetail);
  const output = useRef<HTMLPreElement>(null);
  const opened = useRef(false);
  const id = useId();
  // A rolling buffer may evict the entire section being read. Keep at most one
  // displayed frame and always copy its full text, even in the three-line view.
  const { visible, held, showLatest } = useSelectableText(output, live ? record : undefined, true);
  const frame = live ? visible : undefined;
  const shown = frame?.output ?? record.output;
  const pending =
    held &&
    live &&
    frame !== undefined &&
    (frame.output !== record.output || frame.truncated !== record.truncated);
  const rendered = expanded ? terminalText(shown) : tail(shown);
  useLayoutEffect(() => {
    const pre = output.current;
    if (!pre || hasTextSelection(pre)) return;
    if (expanded && !opened.current) pre.scrollTop = 0;
    else if (!held) pre.scrollTop = pre.scrollHeight;
    opened.current = expanded;
    if (!held && !expanded) follow?.();
  }, [rendered, expanded, follow, held]);
  const resume = () => {
    const pre = output.current;
    if (!pre) return;
    if (hasTextSelection(pre)) pre.ownerDocument.getSelection()?.removeAllRanges();
    showLatest();
    pre.focus({ preventScroll: true });
  };
  const copy = async (value: string) => {
    try {
      await copyText(value);
      notify('已复制。');
    } catch {
      notify('复制失败，可选中文字手动复制。');
    }
  };
  const { state, issue } = live ? { state: stopping ? '正在停止' : '运行中' } : commandResult(record);
  return (
    <section
      className={'command-panel ' + (live ? 'live-command' : 'terminal-result')}
      data-command-id={live ? record.commandId : record.id}
      data-tool-id={record.toolId}
      data-tool-index={record.toolIndex}
      data-expanded={expanded}
      aria-label={live ? '命令实况' : '命令结果'}
    >
      <header>
        <span className="command-state" data-error={!live && state !== '完成'}>
          {state}
          {!live && ' · 退出码 ' + record.exitCode}
        </span>
        {record.escalated && <span>已提权</span>}
        {live ? <Duration startedAt={record.startedAt} /> : <CommandTiming record={record} />}
        {detail && (
          <button
            type="button"
            data-action="toggle-detail"
            ref={detailButton}
            aria-controls={id}
            aria-expanded={Boolean(showingDetail)}
            disabled={locating}
            onClick={() => {
              if (showingDetail) closeDetail();
              else setRequestedDetail(detail.version);
            }}
          >
            {showingDetail ? '返回摘要' : '查看详细输出'}
          </button>
        )}
        {!showingDetail && (
          <button
            type="button"
            data-action="toggle-output"
            disabled={locating}
            aria-controls={id}
            aria-expanded={expanded}
            onClick={() => {
              if (expanded && live) showLatest();
              setExpanded(!expanded);
            }}
          >
            {expanded ? '收起输出' : '展开输出'}
            <WorkbenchIcon name="down" />
          </button>
        )}
      </header>
      <div className="command-line">
        <code className="command-text">{record.command}</code>
        {live && record.commandTruncated ? (
          <span className="command-truncated">命令已截短</span>
        ) : (
          <button
            type="button"
            data-action="copy-command"
            aria-label="复制命令"
            title="复制命令"
            onClick={() => void copy(record.command)}
          >
            <WorkbenchIcon name="copy" />
          </button>
        )}
      </div>
      {!live && (record.tests !== undefined || issue) && (
        <div className="command-checks">
          {record.tests !== undefined && <span>{testCounts(record.tests)}</span>}
          {issue && <span className="command-issue">{issue}</span>}
        </div>
      )}
      {showingDetail ? (
        <TerminalDetail
          key={showingDetail.version}
          target={showingDetail.target}
          metadata={showingDetail.metadata}
          id={id}
          locating={locating}
          close={closeDetail}
          copy={copy}
        />
      ) : (
        <div className="command-line command-stream">
          <pre
            id={id}
            ref={output}
            className="command-output"
            aria-label="命令输出"
            data-empty={!shown}
            tabIndex={0}
            data-expanded={expanded}
          >
            {rendered || (live ? '等待输出…' : '无输出')}
          </pre>
          <div className="command-output-actions">
            <button
              type="button"
              data-action="copy-output"
              aria-label="复制输出"
              title={pending ? '复制当前查看的输出' : '复制输出'}
              disabled={!shown}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => void copy(shown)}
            >
              <WorkbenchIcon name="copy" />
            </button>
            {!live && quotable && quote && record.output.trim() && (
              <button
                type="button"
                data-action="quote-output"
                aria-label="引用命令输出"
                title="引用选中内容，未选择时引用当前记录的全部输出"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  if (output.current) quote(output.current);
                }}
              >
                <WorkbenchIcon name="quote" />
              </button>
            )}
          </div>
        </div>
      )}
      {frame?.truncated && <div className="command-truncated">仅保留最近的输出</div>}
      {pending && (
        <div className="command-resume">
          <span role="status">有新输出</span>
          <button
            type="button"
            data-action="resume-output"
            aria-controls={id}
            onMouseDown={(event) => event.preventDefault()}
            onClick={resume}
          >
            查看最新输出
            <WorkbenchIcon name="down" />
          </button>
        </div>
      )}
      {live && correction && (
        <div className="command-guidance">点「停止」结束整轮。只调整这一步，可补充「{correction}」。</div>
      )}
    </section>
  );
}
