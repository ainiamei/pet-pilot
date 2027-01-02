import { profileSwitch } from '../../../shared/modelProfiles';
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { WorkbenchIcon, type WorkbenchIconName } from '../WorkbenchIcon';
import { navigation, type WorkbenchState } from '../useWorkbenchState';
import { rankPaletteActions, searchSessionsFullText } from './commandPaletteSearch';
import { useArchivedSearch, type ArchiveHit } from './useArchivedSearch';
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
  onOpenHit: (hit: ArchiveHit) => void;
  onOpenArchive?: () => void;
  historyOnly: boolean;
  archiveOnly?: boolean;
  model: WorkbenchState;
}

interface PaletteOption extends CommandPaletteAction {
  restore?: ArchiveHit;
  browse?: boolean;
}

export function CommandPaletteModal({ open, ...props }: PaletteProps & { open: boolean }) {
  return open ? <PaletteDialog {...props} /> : null;
}

function PaletteDialog({
  onClose,
  onOpenHit,
  onOpenArchive,
  model,
  historyOnly,
  archiveOnly = false
}: PaletteProps) {
  const archive = useArchivedSearch(archiveOnly);
  const { query } = archive;
  const [confirmDelete, setConfirmDelete] = useState<ArchiveHit>();
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const composing = useRef(false);
  const revision = useRef(0);

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    return () => element.close();
  }, []);

  useLayoutEffect(() => {
    if (!confirmDelete) input.current?.focus();
  }, [confirmDelete]);

  // A workbench command from another window can switch sessions while restore is pending.
  useLayoutEffect(() => {
    revision.current++;
  }, [model.currentSessionId, model.activeNav]);

  const actions = useMemo<CommandPaletteAction[]>(() => {
    if (archiveOnly) return [];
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
        title: '运行 Intovo Doctor 环境体检',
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
            const updated = await window.pilotAPI.updateSettings(profileSwitch(settings, prof.id));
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

    if (desktopAvailable) {
      for (const [title, subtitle, prompt] of [
        [
          '比对 BOM 物料清单',
          '按顺序附两份 XLSX 或 CSV，保留父项与位号',
          '比对两份 BOM 的物料编码和用量，差异项标黄。'
        ],
        ['读图并估算机加工报价', '附单件 PDF 或 STEP 和工厂费率表', '根据图纸估算机加工报价，输出计价依据。'],
        ['计算缺料', '依次附上实际需求表与可用库存表', '根据需求量和可用库存计算缺料，输出缺料表。'],
        ['提取图纸或铭牌参数', '附 PDF 或截图，按来源核对 OCR 候选', '提取图纸或铭牌参数，保留原文与来源。'],
        ['对比技术协议', '附两份 PDF，标红文本差异', '对比两份技术协议，标红差异。'],
        ['供应商报价比价', '附表格或标明单价的 PDF、截图', '整理供应商报价，生成比价表。'],
        ['编写 SOP 作业指导书', '可按步骤顺序添加现场照片', '编写 SOP 作业指导书\n产品：\n步骤：'],
        [
          '编写 SIP 检验规范',
          '填写项目、依据、方法和抽样方案',
          '编写 SIP 检验规范\n产品：\n检验项目：\n标准：\n方法：\n抽样：'
        ],
        [
          '生成 8D 报告',
          '按 D1 至 D8 整理问题与验证证据',
          '生成 8D 报告\n问题：\n围堵：\n根因：\n措施：\n验证：'
        ],
        [
          '编写 FMEA 失效模式分析',
          '填写失效模式、影响和控制措施',
          '编写 FMEA\n工序：\n失效模式：\n后果：\n原因：\n措施：'
        ]
      ]) {
        items.push({
          id: 'local:' + title,
          group: '本地文件',
          icon: 'edit',
          keywords: '制造业 工业 质量 离线 ' + subtitle,
          title,
          subtitle,
          badge: '新草稿',
          run: () => model.startLocalDraft(prompt)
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
  }, [model, historyOnly, archiveOnly]);

  const term = query.trim();
  // Keep full-text scans independent of presence and other workbench updates.
  const hits = useMemo(
    () =>
      term && !archiveOnly
        ? searchSessionsFullText(model.sessions, term, historyOnly ? model.sessions.length : 10)
        : [],
    [model.sessions, term, historyOnly, archiveOnly]
  );
  const liveResults = useMemo(() => {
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

  const filtered: PaletteOption[] = archive.back ? [] : [...liveResults];
  for (const hit of archive.hits) {
    if (model.sessions.some((session) => session.id === hit.session.id)) continue;
    filtered.push({
      id: 'archive:' + hit.session.id,
      icon: 'archive',
      group: '已归档',
      title: hit.session.title || '未命名会话',
      subtitle: hit.snippet,
      badge: '恢复并打开',
      restore: hit,
      run: () => onOpenHit(hit)
    });
  }
  if (archive.more)
    filtered.push({
      id: 'archive-more',
      icon: 'down',
      group: '已归档',
      title: '更多归档会话',
      browse: true,
      run: archive.more
    });
  if (archive.back && !archive.loading)
    filtered.push({
      id: 'archive-back',
      icon: 'back',
      group: '已归档',
      title: '返回上一页',
      browse: true,
      run: archive.back
    });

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
  const execute = async (item?: PaletteOption) => {
    if (!item || restoring) return;
    if (item.browse) {
      setSelectedId('');
      setError('');
      input.current?.focus();
      return item.run();
    }
    if (item.restore) {
      const before = revision.current;
      setRestoring(true);
      setError('');
      try {
        await model.manageSession({ action: 'restore', id: item.restore.session.id });
      } catch (reason) {
        if (before === revision.current)
          setError(reason instanceof Error ? reason.message : '恢复会话失败，请重试。');
        return;
      } finally {
        setRestoring(false);
      }
      // Restoring on disk may finish after Escape or after a new search. Never redirect the new view.
      if (!dialog.current?.open || before !== revision.current) return;
    }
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
      aria-label={archiveOnly ? '归档会话' : historyOnly ? '搜索历史会话' : '全局命令面板'}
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
            if (!filtered.length || restoring) return;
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
            aria-label={archiveOnly ? '搜索归档会话' : historyOnly ? '搜索历史会话' : '搜索命令和历史会话'}
            aria-haspopup={archiveOnly ? 'grid' : 'listbox'}
            aria-autocomplete="list"
            aria-expanded={true}
            aria-controls={listId}
            aria-activedescendant={active ? `${listId}-${index}` : undefined}
            autoComplete="off"
            spellCheck={false}
            value={query}
            placeholder={
              archiveOnly ? '搜索归档会话' : historyOnly ? '搜索会话标题、提问和回复' : '搜索命令和历史会话'
            }
            onChange={(event) => {
              revision.current++;
              archive.search(event.target.value);
              setError('');
              setSelectedId('');
            }}
            onCompositionStart={() => {
              revision.current++;
              composing.current = true;
              archive.setComposing(true);
            }}
            onCompositionEnd={() => {
              composing.current = false;
              archive.setComposing(false);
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
          role={archiveOnly ? 'grid' : 'listbox'}
          aria-label={archiveOnly ? '已归档' : historyOnly ? '历史会话' : '命令和会话'}
        >
          {filtered.map((item, idx) => {
            const archived = item.restore;
            const option = (
              <button
                key={item.id}
                data-palette-id={item.id}
                id={`${listId}-${idx}`}
                type="button"
                role={archiveOnly ? 'gridcell' : 'option'}
                className="palette-option"
                aria-colspan={archiveOnly && !archived ? 2 : undefined}
                aria-disabled={restoring}
                aria-selected={idx === index}
                tabIndex={-1}
                onMouseDown={(event) => event.preventDefault()}
                onPointerMove={(event) => {
                  if (!restoring && event.pointerType === 'mouse' && (event.movementX || event.movementY))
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
            );
            if (!archiveOnly) return option;
            return (
              <div className="archive-row" key={item.id} role="row">
                {option}
                {archived && (
                  <div role="gridcell">
                    <button
                      type="button"
                      className="archive-delete"
                      title="删除归档会话"
                      aria-label={'删除归档会话 ' + item.title}
                      tabIndex={idx === index ? 0 : -1}
                      disabled={restoring}
                      onClick={() => setConfirmDelete(archived)}
                    >
                      <WorkbenchIcon name="trash" />
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
        {error && (
          <p role="alert" className="archive-error">
            {error}
          </p>
        )}
        {(restoring || archive.loading) && (
          <p role="status" className="archive-state">
            {restoring ? '正在恢复会话…' : term ? '正在搜索归档…' : '正在读取归档…'}
          </p>
        )}
        {!!archive.unreadable && (
          <p role="status" className="archive-state">
            有 {archive.unreadable} 条归档暂时无法读取
          </p>
        )}
        {archive.failed && (
          <p className="archive-error" role="alert">
            未能读取归档会话
            <button
              type="button"
              className="palette-close"
              onClick={() => {
                input.current?.focus();
                archive.refresh();
              }}
            >
              重试
            </button>
          </p>
        )}
        {!filtered.length && !restoring && !archive.loading && !archive.failed && !archive.unreadable && (
          <p className="palette-empty" role="status">
            {archiveOnly && !term
              ? '暂无归档会话'
              : historyOnly
                ? '没有找到匹配的会话'
                : '没有找到匹配的命令或会话'}
          </p>
        )}
        <div className="palette-help">
          <span aria-hidden="true">
            <kbd>↑</kbd>
            <kbd>↓</kbd> 切换
          </span>
          <span aria-hidden="true">
            <kbd>Enter</kbd> {active?.restore ? '恢复并打开' : '选择'}
          </span>
          {historyOnly && !archiveOnly && onOpenArchive && (
            <button type="button" className="palette-close" disabled={restoring} onClick={onOpenArchive}>
              查看归档
            </button>
          )}
        </div>
      </div>
      {confirmDelete && (
        <DeleteArchiveDialog
          hit={confirmDelete}
          onCancel={() => setConfirmDelete(undefined)}
          onDelete={async () => {
            await model.manageSession({ action: 'deleteArchived', id: confirmDelete.session.id });
            setConfirmDelete(undefined);
            setSelectedId('');
            setError('');
            archive.afterDelete();
          }}
        />
      )}
    </dialog>
  );
}

function DeleteArchiveDialog({
  hit,
  onCancel,
  onDelete
}: {
  hit: ArchiveHit;
  onCancel: () => void;
  onDelete: () => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const description = useId();
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    return () => element.close();
  }, []);

  return (
    <dialog
      className="archive-confirm"
      ref={dialog}
      aria-label="删除归档会话"
      aria-describedby={description}
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => {
        event.stopPropagation();
        event.preventDefault();
        if (!busy) onCancel();
      }}
    >
      <h2>删除归档会话？</h2>
      <p id={description}>
        「{hit.session.title || '未命名会话'}」的聊天记录将永久删除，无法恢复。
        <span className="palette-detail">{hit.snippet}</span>
      </p>
      {error && (
        <p className="archive-error" role="alert">
          {error}
        </p>
      )}
      <div>
        <button type="button" className="palette-close" onClick={onCancel} disabled={busy}>
          取消
        </button>
        <button
          type="button"
          className="palette-close"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await onDelete();
            } catch (reason) {
              setBusy(false);
              setError(reason instanceof Error ? reason.message : '删除失败，请重试。');
            }
          }}
        >
          永久删除
        </button>
      </div>
    </dialog>
  );
}
