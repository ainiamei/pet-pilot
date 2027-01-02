import { useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { WorkbenchState } from '../useWorkbenchState';
import { WorkbenchIcon, type WorkbenchIconName } from '../WorkbenchIcon';

type Section = 'main' | 'starters';
interface Item {
  title: string;
  icon: WorkbenchIconName;
  run?: () => void;
  section?: Section;
  active?: boolean;
  hint?: string;
}

const starters = [
  ['pointer', '查看当前屏幕', '帮我看看我当前屏幕上的内容，'],
  ['table', '汇总发票', '/发票汇总 ~/Downloads'],
  ['folder', '整理文件', '/文件归类 ~/Downloads'],
  ['compose', '撰写日报', '/日报 '],
  ['activity', '分析数据并绘图', '请用脚本把销售额 [120, 180, 260] 算下总和并画一张 SVG 柱状图'],
  ['globe', '联网搜索', '/search ']
] as const;

const profiles = [
  ['default', '标准审批'],
  ['acceptEdits', '自动接受编辑'],
  ['plan', '只读规划'],
  ['bypassPermissions', '完全访问']
] as const;

export function ComposerMenu({
  model,
  openFiles,
  sync
}: {
  model: WorkbenchState;
  openFiles: () => void;
  sync: (input: HTMLTextAreaElement) => void;
}) {
  const { composerInput, execMode, updateDraft } = model;
  const [section, setSection] = useState<Section>();
  const anchor = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();
  const close = () => {
    setSection(undefined);
    anchor.current?.focus({ preventScroll: true });
  };
  useLayoutEffect(() => {
    const panel = menu.current,
      button = anchor.current;
    if (!panel || !button) return;
    const reposition = () => {
      const r = button.getBoundingClientRect();
      const above = r.top,
        below = innerHeight - r.bottom;
      const up = above >= panel.scrollHeight + 16 || above >= below;
      panel.style.maxHeight = Math.max(96, (up ? above : below) - 16) + 'px';
      panel.style.left = Math.max(8, Math.min(r.left - 4, innerWidth - panel.offsetWidth - 8)) + 'px';
      panel.style.top = (up ? Math.max(8, r.top - panel.offsetHeight - 6) : r.bottom + 6) + 'px';
    };
    reposition();
    panel.querySelector('button')?.focus({ preventScroll: true });
    const away = (event: Event) => {
      if (event.target instanceof Node && !panel.contains(event.target) && !button.contains(event.target))
        setSection(undefined);
    };
    window.addEventListener('pointerdown', away, true);
    window.addEventListener('focusin', away, true);
    window.addEventListener('resize', reposition);
    return () => {
      window.removeEventListener('pointerdown', away, true);
      window.removeEventListener('focusin', away, true);
      window.removeEventListener('resize', reposition);
    };
  }, [section]);

  const insert = (value: string, mention = false) => {
    const editor = composerInput.current;
    if (!editor) return;
    const at = editor.selectionStart;
    const prefix = editor.value.slice(0, at);
    const addition = (mention && /\S$/.test(prefix) ? ' ' : '') + value;
    const pos = at + addition.length;
    updateDraft({ prompt: prefix + addition + editor.value.slice(editor.selectionEnd), error: '' });
    model.setCommandsDismissed(false);
    requestAnimationFrame(() => {
      if (!editor.isConnected) return;
      editor.focus();
      editor.setSelectionRange(pos, pos);
      if (mention) sync(editor);
    });
  };
  const switchMode = (mode: 'plan' | 'deep_research') => {
    updateDraft({ mode: execMode === mode ? 'auto' : mode, error: '' });
    composerInput.current?.focus();
  };
  const main: Item[] = [
    { title: '添加照片和文件', icon: 'paperclip', run: openFiles },
    { title: '引用文件或改动', icon: 'at', run: () => insert('@', true), hint: '@' },
    { title: '使用技能', icon: 'app_skills', run: () => insert('@skill:', true) },
    { title: '计划模式', icon: 'list', run: () => switchMode('plan'), active: execMode === 'plan' },
    {
      title: '深度研究',
      icon: 'globe',
      run: () => switchMode('deep_research'),
      active: execMode === 'deep_research'
    },
    { title: '常用任务', icon: 'tasks', section: 'starters' }
  ];
  const items: Item[] =
    section === 'main'
      ? main
      : [
          { title: '常用任务', icon: 'back', section: 'main' },
          ...starters.map(([icon, title, hint]): Item => ({ icon, title, run: () => insert(hint) }))
        ];
  return (
    <>
      <button
        ref={anchor}
        className="compose-plus"
        type="button"
        aria-label="添加文件和工具"
        title="添加文件和工具"
        aria-haspopup="menu"
        aria-expanded={!!section}
        aria-controls={section ? id : undefined}
        disabled={!model.desktopAvailable}
        onClick={() => setSection(section ? undefined : 'main')}
      >
        <WorkbenchIcon name="plus" />
      </button>
      {section &&
        createPortal(
          <div
            id={id}
            ref={menu}
            className="compose-menu"
            role="menu"
            aria-label="文件和工具"
            onKeyDown={(event) => {
              const buttons = Array.from(event.currentTarget.querySelectorAll('button'));
              const index = buttons.findIndex((b) => b === document.activeElement);
              if (event.key === 'Escape' || event.key === 'ArrowLeft') {
                if (section !== 'main') setSection('main');
                else close();
              } else if (event.key === 'Tab') {
                close();
                composerInput.current?.focus();
              } else if (event.key === 'ArrowRight' && items[index]?.section)
                setSection(items[index].section);
              else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
                const step = event.key === 'ArrowDown' ? 1 : -1;
                buttons[
                  event.key === 'Home'
                    ? 0
                    : event.key === 'End'
                      ? buttons.length - 1
                      : (index + step + buttons.length) % buttons.length
                ]?.focus();
              } else return;
              event.preventDefault();
              event.stopPropagation();
            }}
          >
            {items.map(({ title, icon, run, section: next, active, hint }, i) => (
              <button
                key={title}
                type="button"
                role={active === undefined ? 'menuitem' : 'menuitemcheckbox'}
                aria-checked={active}
                className={(section === 'main' ? i === 3 || i === 6 : i === 1) ? 'new-group' : undefined}
                onClick={() => {
                  if (next) setSection(next);
                  else {
                    close();
                    run?.();
                  }
                }}
              >
                <WorkbenchIcon name={icon} />
                <span>{title}</span>
                {hint && <small>{hint}</small>}
                {active && <WorkbenchIcon name="check" />}
                {next && next !== 'main' && <WorkbenchIcon name="forward" />}
              </button>
            ))}
          </div>,
          document.body
        )}
    </>
  );
}

export function PermissionSwitch({ model }: { model: WorkbenchState }) {
  const ai = model.settings?.ai;
  const current =
    ai?.sandboxMode === 'read-only'
      ? 'plan'
      : ai?.sandboxMode === 'danger-full-access' &&
          ai.approvalPolicy === 'never' &&
          ai.requireApprovalForSensitive === false
        ? 'bypassPermissions'
        : ai?.sandboxMode === 'workspace-write' &&
            ai.approvalPolicy === 'on-request' &&
            ai.requireApprovalForSensitive === false
          ? 'acceptEdits'
          : 'default';
  const [busy, setBusy] = useState(false);
  const change = async (mode: string) => {
    if (!model.settings || busy || mode === current) return;
    if (
      mode === 'bypassPermissions' &&
      !window.confirm(
        '允许 Intovo 完全访问？\n\n本机任务可以访问工作区以外的文件、执行命令并联网，常规操作将不再逐次询问。此设置适用于后续对话，可随时切回标准审批。系统隐私授权仍需单独开启。'
      )
    )
      return;
    setBusy(true);
    try {
      const mapped = await window.pilotAPI.mapPermissionMode({ mode });
      if (mapped?.ok !== true || mapped.profile?.mode !== mode) throw Error('未能读取权限设置。');
      const { sandboxMode, approvalPolicy } = mapped.profile;
      const patch = {
        sandboxMode,
        approvalPolicy,
        requireApprovalForSensitive: mode === 'default' || mode === 'plan'
      };
      const saved = await window.pilotAPI.updateSettings({ ai: patch });
      if (
        saved?.ai?.sandboxMode !== sandboxMode ||
        saved?.ai?.approvalPolicy !== approvalPolicy ||
        saved?.ai?.requireApprovalForSensitive !== patch.requireApprovalForSensitive
      )
        throw Error('未能保存权限设置。');
      model.setSettings(saved);
      if (mode === 'plan') model.updateDraft({ mode: 'plan' });
      else if (current === 'plan' && model.execMode === 'plan') model.updateDraft({ mode: 'auto' });
      model.flashBanner('默认权限已更新为' + profiles.find((item) => item[0] === mode)?.[1]);
    } catch (error) {
      model.flashBanner(error instanceof Error ? error.message : '权限设置失败。');
    } finally {
      setBusy(false);
    }
  };
  return (
    <label className="permission-switch" data-full={current === 'bypassPermissions'}>
      <WorkbenchIcon name="shield" />
      <select
        aria-label="默认权限"
        title="设置本机对话的默认权限"
        value={current}
        disabled={busy || !model.desktopAvailable || !ai}
        onChange={(e) => void change(e.target.value)}
      >
        {profiles.map(([mode, label]) => (
          <option key={mode} value={mode}>
            {label}
          </option>
        ))}
      </select>
      <WorkbenchIcon name="down" />
    </label>
  );
}
