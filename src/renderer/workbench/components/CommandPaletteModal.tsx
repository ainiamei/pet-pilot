import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { WorkbenchIcon, type WorkbenchIconName } from '../WorkbenchIcon';
import { navigation, type WorkbenchState } from '../useWorkbenchState';
import { rankPaletteActions, searchSessionsFullText, type SessionFullTextHit } from './commandPaletteSearch';
import './commandPalette.css';

export interface CommandPaletteAction {
  id: string;
  group: string;
  icon: WorkbenchIconName;
  title: string;
  subtitle?: string;
  keywords?: string;
  badge?: string;
  run: () => void | Promise<void>;
}

interface PaletteProps {
  onClose: () => void;
  onOpenHit: (hit: SessionFullTextHit) => void;
  historyOnly: boolean;
  model: WorkbenchState;
}

export function CommandPaletteModal({ open, ...props }: PaletteProps & { open: boolean }) {
  return open ? <PaletteDialog {...props} /> : null;
}

function PaletteDialog({ onClose, onOpenHit, model, historyOnly }: PaletteProps) {
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const composing = useRef(false);

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    input.current?.focus();
    return () => element.close();
  }, []);

  const actions = useMemo<CommandPaletteAction[]>(() => {
    const items: CommandPaletteAction[] = [];
    const {
      settings,
      sessions,
      setSettings,
      setActiveNav,
      setCurrentSessionId,
      setShowInspector,
      setInspectorTab,
      handleNewSession,
      flashBanner,
      desktopAvailable
    } = model;

    const recent: CommandPaletteAction[] = [];
    for (const sess of historyOnly ? sessions : sessions.slice(0, 12)) {
      recent.push({
        id: `sess:${sess.id}`,
        group: '最近会话',
        icon: 'tasks',
        title: sess.title || '未命名会话',
        subtitle: `${sess.messages.length} 条消息 · ${sess.worktree?.branch || sess.workspaceDir || '本地'}`,
        run: () => {
          setCurrentSessionId(sess.id);
          setActiveNav('tasks');
        }
      });
    }

    if (historyOnly) return recent;

    // 1. High-frequency Codex & Session actions
    items.push({
      id: 'act:new-session',
      group: '快捷操作',
      title: '新聊天',
      keywords: '新建对话会话 new chat',
      icon: 'compose',
      badge: model.permissions.platform === 'darwin' ? '⌘ N' : 'Ctrl N',
      run: () => handleNewSession()
    });

    if (desktopAvailable) {
      items.push({
        id: 'act:new-worktree',
        group: '快捷操作',
        title: '新建隔离 Git Worktree 线程',
        subtitle: '在独立分支与目录中并行改代码，避免污染主分支',
        icon: 'parallel_board',
        run: async () => {
          const res = await window.pilotAPI.createWorktreeSession({});
          if (res?.ok && res.session) {
            setCurrentSessionId(res.session.id);
            setActiveNav('tasks');
            flashBanner(`🌿 已创建隔离线程：${res.session.title}`);
          } else {
            flashBanner(res?.error || '当前目录不是 Git 仓库，无法创建 Worktree');
          }
        }
      });

      items.push({
        id: 'act:open-diff',
        group: '快捷操作',
        title: '打开实时 Git Diff 审阅面板',
        subtitle: '在右侧检查器查看未提交改动、暂存或逐文件撤销',
        icon: 'panel',
        run: () => {
          setActiveNav('tasks');
          setShowInspector(true);
          setInspectorTab('git');
        }
      });

      items.push({
        id: 'act:pick-workspace',
        group: '快捷操作',
        title: '切换工作目录',
        subtitle: settings?.workspaceDir || '',
        icon: 'folder',
        run: async () => {
          const updated = await window.pilotAPI.pickWorkspaceDir();
          if (updated) {
            setSettings(updated);
            flashBanner(`已切换工作目录：${updated.workspaceDir}`);
          }
        }
      });

      items.push({
        id: 'act:export-html-replay',
        group: '快捷操作',
        title: '导出当前会话为交互式 HTML 回放',
        subtitle: '生成零依赖离线 HTML（含思考过程折叠、Diff 着色与费用统计）',
        keywords: 'export html replay share report',
        icon: 'popup',
        run: () => model.exportSessionHtml()
      });

      items.push({
        id: 'act:compact-session',
        group: '快捷操作',
        title: '压缩当前会话上下文 (/compact)',
        subtitle: '保留目标、关键文件与报错摘要，释放上下文窗口',
        keywords: 'compact context memory trim',
        icon: 'memory_cron',
        run: async () => {
          try {
            await model.compactConversation();
          } catch (err) {
            flashBanner(err instanceof Error ? err.message : '当前上下文无需压缩');
          }
        }
      });

      items.push({
        id: 'act:run-doctor',
        group: '快捷操作',
        title: '运行 PetPilot Doctor 环境体检',
        subtitle: '检查 Git、磁盘、MCP、离线激活状态与运行环境健康度',
        keywords: 'doctor health diagnostic check',
        icon: 'activity',
        run: async () => {
          const rep = await window.pilotAPI?.runDoctor?.({});
          if (rep?.summary) {
            flashBanner(
              `🩺 Doctor 完成：✅ ${rep.summary.pass} 通过 · ⚠️ ${rep.summary.warn} 警告 · ❌ ${rep.summary.fail} 失败`
            );
          }
        }
      });

      items.push({
        id: 'act:check-updates',
        group: '快捷操作',
        title: '检查官方 ECS 版本更新',
        subtitle: '从官方 release.json / latest-mac.yml 检查最新安装包',
        keywords: 'update upgrade ecs release version',
        icon: 'refresh',
        run: async () => {
          const st = await window.pilotAPI.checkForUpdates('');
          if (st) {
            model.setUpdaterState(st);
            flashBanner(st.statusMessage);
          }
        }
      });
    }

    // 2. Model Profile instant switcher
    if (desktopAvailable && settings?.modelProfiles?.length) {
      for (const prof of settings.modelProfiles) {
        const active = settings.activeModelProfileId === prof.id;
        items.push({
          id: `profile:${prof.id}`,
          group: '模型配置档案',
          title: `${active ? '✓ ' : ''}切换模型：${prof.name}`,
          subtitle: `${prof.provider} · ${prof.mainModel}`,
          icon: 'settings',
          badge: active ? '当前' : undefined,
          run: async () => {
            const updated = await window.pilotAPI.updateSettings({
              activeModelProfileId: prof.id,
              ai: {
                ...settings.ai,
                modelMode: 'configured',
                provider: prof.provider,
                baseUrl: prof.baseUrl,
                apiKey: prof.apiKey,
                mainModel: prof.mainModel,
                coderModel: prof.coderModel ?? settings.ai.coderModel,
                visionModel: prof.visionModel ?? settings.ai.visionModel,
                reasoningEffort: prof.reasoningEffort ?? settings.ai.reasoningEffort
              }
            });
            setSettings(updated);
            flashBanner(`已切换模型档案：${prof.name}`);
          }
        });
      }
    }

    // 3. Sandbox & Reasoning effort toggles
    if (desktopAvailable && settings) {
      const sandboxes: Array<{ id: 'read-only' | 'workspace-write' | 'danger-full-access'; label: string }> =
        [
          { id: 'read-only', label: '只读沙箱 (read-only)' },
          { id: 'workspace-write', label: '工作区写隔离 (workspace-write)' },
          { id: 'danger-full-access', label: '完全放行 (danger-full-access)' }
        ];
      for (const sb of sandboxes) {
        items.push({
          id: `sandbox:${sb.id}`,
          group: '安全与推理档位',
          title: `切换内核沙箱 → ${sb.label}`,
          icon: 'settings',
          badge: settings.ai.sandboxMode === sb.id ? '当前' : undefined,
          run: async () => {
            const updated = await window.pilotAPI.updateSettings({
              ai: { ...settings.ai, sandboxMode: sb.id, enableOsSandbox: sb.id !== 'danger-full-access' }
            });
            setSettings(updated);
            flashBanner(`已切换内核沙箱：${sb.label}`);
          }
        });
      }

      const efforts: Array<{ id: 'low' | 'medium' | 'high'; label: string }> = [
        { id: 'low', label: '快速 (low)' },
        { id: 'medium', label: '均衡 (medium)' },
        { id: 'high', label: '深度推理 (high)' }
      ];
      for (const ef of efforts) {
        items.push({
          id: `effort:${ef.id}`,
          group: '安全与推理档位',
          title: `切换推理强度 → ${ef.label}`,
          icon: 'settings',
          badge: (settings.ai.reasoningEffort || 'medium') === ef.id ? '当前' : undefined,
          run: async () => {
            const updated = await window.pilotAPI.updateSettings({
              ai: { ...settings.ai, reasoningEffort: ef.id }
            });
            setSettings(updated);
            flashBanner(`已切换推理强度：${ef.label}`);
          }
        });
      }
    }

    // 4. Navigation pages
    for (const nav of navigation) {
      items.push({
        id: `nav:${nav.id}`,
        group: '工作台导航',
        icon: nav.id,
        title: `前往：${nav.label}`,
        run: () => setActiveNav(nav.id)
      });
    }

    return [...items, ...recent];
  }, [model, historyOnly]);

  const term = query.trim();
  // Keep full-text scans independent of presence and other workbench updates.
  const hits = useMemo(
    () =>
      term ? searchSessionsFullText(model.sessions, term, historyOnly ? model.sessions.length : 10) : [],
    [model.sessions, term, historyOnly]
  );
  const filtered = useMemo(() => {
    if (!term) return actions;
    const sessionHits = hits.map<CommandPaletteAction>((hit) => ({
      id: `fts:${hit.session.id}`,
      icon: 'tasks',
      group: '历史会话',
      title: hit.session.title || '未命名会话',
      subtitle: hit.snippet,
      badge:
        hit.matchedIn === 'message'
          ? `命中 ${hit.matchCount}`
          : hit.matchedIn === 'title'
            ? '标题'
            : hit.matchedIn === 'goal'
              ? '目标'
              : '摘要',
      run: () => onOpenHit(hit)
    }));
    if (historyOnly) return sessionHits;
    const commands = actions.filter((item) => !item.id.startsWith('sess:'));
    return [...rankPaletteActions(commands, term, 14), ...sessionHits];
  }, [actions, hits, onOpenHit, term, historyOnly]);

  // A session can move up in the results when another turn arrives.
  const index = Math.max(
    0,
    filtered.findIndex((item) => item.id === selectedId)
  );
  const active = filtered[index];
  useLayoutEffect(() => {
    list.current?.children[index]?.scrollIntoView({ block: 'nearest' });
  }, [index, term, active?.id]);

  const close = () => {
    // Restore focus to the opener before the next action focuses its own destination.
    dialog.current?.close();
    onClose();
  };
  const execute = async (item?: CommandPaletteAction) => {
    if (!item) return;
    close();
    try {
      await item.run();
    } catch (error) {
      model.flashBanner(error instanceof Error ? error.message : '命令执行失败，请重试。');
    }
  };

  return (
    <dialog
      ref={dialog}
      className="command-palette"
      role="dialog"
      aria-modal="true"
      aria-label={historyOnly ? '搜索历史会话' : '全局命令面板'}
      onCancel={(event) => {
        event.preventDefault();
        if (!composing.current) close();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
      onKeyDown={(event) => {
        if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) {
          event.stopPropagation();
          return;
        }
        // Only the toggle shortcut belongs to the workbench behind the modal.
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === (event.shiftKey ? 'f' : 'k'))
          return;
        event.stopPropagation();
        if (event.key === 'Escape') {
          event.preventDefault();
          close();
        } else if (event.target === input.current) {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            if (!filtered.length) return;
            const step = event.key === 'ArrowDown' ? 1 : -1;
            setSelectedId(filtered[(index + step + filtered.length) % filtered.length].id);
          } else if (event.key === 'Enter') {
            event.preventDefault();
            if (!event.repeat) void execute(active);
          }
        }
      }}
    >
      <div className="palette-shell">
        <div className="palette-search">
          <WorkbenchIcon name="search" />
          <input
            ref={input}
            type="text"
            role="combobox"
            aria-label={historyOnly ? '搜索历史会话' : '搜索命令和历史会话'}
            aria-autocomplete="list"
            aria-expanded={true}
            aria-controls={listId}
            aria-activedescendant={active ? `${listId}-${index}` : undefined}
            autoComplete="off"
            spellCheck={false}
            value={query}
            placeholder={historyOnly ? '搜索会话标题、提问和回复' : '搜索命令和历史会话'}
            onChange={(event) => {
              setQuery(event.target.value);
              setSelectedId('');
            }}
            onCompositionStart={() => {
              composing.current = true;
            }}
            onCompositionEnd={() => {
              composing.current = false;
            }}
          />
          <button
            type="button"
            className="palette-close"
            aria-label={historyOnly ? '关闭搜索' : '关闭命令面板'}
            onClick={close}
          >
            Esc
          </button>
        </div>
        <div
          ref={list}
          className="palette-results"
          id={listId}
          role="listbox"
          aria-label={historyOnly ? '历史会话' : '命令和会话'}
        >
          {filtered.map((item, idx) => (
            <button
              key={item.id}
              data-palette-id={item.id}
              id={`${listId}-${idx}`}
              type="button"
              role="option"
              aria-selected={idx === index}
              tabIndex={-1}
              onMouseDown={(event) => event.preventDefault()}
              onPointerMove={(event) => {
                if (event.pointerType === 'mouse' && (event.movementX || event.movementY))
                  setSelectedId(item.id);
              }}
              onClick={() => void execute(item)}
            >
              <WorkbenchIcon name={item.icon} />
              <span className="palette-label">
                <span className="palette-title">{item.title}</span>
                {item.subtitle && <span className="palette-detail">{item.subtitle}</span>}
              </span>
              <span className="palette-group">{item.group}</span>
              {item.badge && <span className="palette-badge">{item.badge}</span>}
            </button>
          ))}
        </div>
        {!filtered.length && (
          <p className="palette-empty" role="status">
            {historyOnly ? '没有找到匹配的会话' : '没有找到匹配的命令或会话'}
          </p>
        )}
        <div className="palette-help" aria-hidden="true">
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd> 切换
          </span>
          <span>
            <kbd>Enter</kbd> 选择
          </span>
        </div>
      </div>
    </dialog>
  );
}
