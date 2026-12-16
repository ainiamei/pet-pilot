import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { WorkbenchState } from '../useWorkbenchState';
import { navigation } from '../useWorkbenchState';
import { rankPaletteActions, searchSessionsFullText } from './commandPaletteSearch';

export interface CommandPaletteAction {
  id: string;
  group: string;
  title: string;
  subtitle?: string;
  keywords?: string;
  badge?: string;
  run: () => void | Promise<void>;
}

export function CommandPaletteModal({
  open,
  onClose,
  model
}: {
  open: boolean;
  onClose: () => void;
  model: WorkbenchState;
}) {
  const [query, setQuery] = useState('');
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setSelectedIdx(0);
      setTimeout(() => inputRef.current?.focus(), 10);
    }
  }, [open]);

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

    // 1. High-frequency Codex & Session actions
    items.push({
      id: 'act:new-session',
      group: '快捷操作',
      title: '新建对话会话',
      subtitle: '开启一段全新的独立上下文线程',
      badge: '⌘N',
      run: () => handleNewSession()
    });

    if (desktopAvailable) {
      items.push({
        id: 'act:new-worktree',
        group: '快捷操作',
        title: '新建隔离 Git Worktree 线程',
        subtitle: '在独立分支与目录中并行改代码，避免污染主分支',
        badge: '🌿',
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
        badge: 'Diff',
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
        badge: '📁',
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
        badge: '📄',
        run: () => model.exportSessionHtml()
      });

      items.push({
        id: 'act:compact-session',
        group: '快捷操作',
        title: '压缩当前会话上下文 (/compact)',
        subtitle: '保留目标、关键文件与报错摘要，释放上下文窗口',
        keywords: 'compact context memory trim',
        badge: '🗜️',
        run: async () => {
          try {
            await model.compactConversation();
          } catch (err: any) {
            flashBanner(err?.message || '当前上下文无需压缩');
          }
        }
      });

      items.push({
        id: 'act:run-doctor',
        group: '快捷操作',
        title: '运行 PetPilot Doctor 环境体检',
        subtitle: '检查 Git、磁盘、MCP、离线激活状态与运行环境健康度',
        keywords: 'doctor health diagnostic check',
        badge: '🩺',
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
        badge: '🔄',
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
          badge: active ? '当前' : prof.provider,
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
      const sandboxes: Array<{ id: 'read-only' | 'workspace-write' | 'danger-full-access'; label: string }> = [
        { id: 'read-only', label: '只读沙箱 (read-only)' },
        { id: 'workspace-write', label: '工作区写隔离 (workspace-write)' },
        { id: 'danger-full-access', label: '完全放行 (danger-full-access)' }
      ];
      for (const sb of sandboxes) {
        items.push({
          id: `sandbox:${sb.id}`,
          group: '安全与推理档位',
          title: `切换内核沙箱 → ${sb.label}`,
          badge: settings.ai.sandboxMode === sb.id ? '当前' : '🛡️',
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
          badge: (settings.ai.reasoningEffort || 'medium') === ef.id ? '当前' : '🧠',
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
        title: `前往：${nav.label}`,
        run: () => setActiveNav(nav.id)
      });
    }

    // 5. Recent Sessions jump
    for (const sess of sessions.slice(0, 12)) {
      items.push({
        id: `sess:${sess.id}`,
        group: '最近会话',
        title: sess.title || '未命名会话',
        subtitle: `${sess.messages.length} 条消息 · ${sess.worktree ? `🌿 ${sess.worktree.branch}` : sess.workspaceDir}`,
        run: () => {
          setCurrentSessionId(sess.id);
          setActiveNav('tasks');
        }
      });
    }

    return items;
  }, [model]);

  const filtered = useMemo(() => {
    const q = query.trim();
    if (!q) return actions.slice(0, 24);

    // 1. Full-text search across ALL historical sessions (title + goal + summary + message bodies)
    const sessionHits = searchSessionsFullText(model.sessions, q, 10).map<CommandPaletteAction>((hit) => ({
      id: `fts:${hit.session.id}`,
      group: '全文会话检索',
      title: hit.session.title || '未命名会话',
      subtitle: hit.snippet,
      badge: hit.matchedIn === 'message' ? `命中 ${hit.matchCount}` : hit.matchedIn === 'title' ? '标题' : '摘要',
      run: () => {
        model.setCurrentSessionId(hit.session.id);
        model.setActiveNav('tasks');
      }
    }));

    // 2. Rank non-session commands (avoid duplicating sessions already surfaced by FTS)
    const nonSessionActions = actions.filter((a) => !a.id.startsWith('sess:'));
    const matchedActions = rankPaletteActions(nonSessionActions, q, 14);
    return [...matchedActions, ...sessionHits].slice(0, 22);
  }, [actions, model, query]);

  if (!open) return null;

  const execute = (item?: CommandPaletteAction) => {
    if (!item) return;
    onClose();
    void item.run();
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="全局命令面板"
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 9999,
        background: 'rgba(0, 0, 0, 0.42)',
        backdropFilter: 'blur(3px)',
        display: 'flex',
        alignItems: 'flex-start',
        justifyContent: 'center',
        paddingTop: '11vh'
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: 'min(620px, 92vw)',
          maxHeight: '70vh',
          display: 'flex',
          flexDirection: 'column',
          borderRadius: 14,
          overflow: 'hidden',
          background: 'var(--bg-elevated, var(--surface, #1e1f22))',
          border: '1px solid var(--border-subtle, rgba(128,128,128,0.28))',
          boxShadow: '0 20px 60px rgba(0,0,0,0.45)'
        }}
      >
        <div style={{ padding: '12px 14px', borderBottom: '1px solid var(--border-subtle, rgba(128,128,128,0.2))', display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ fontSize: 15, opacity: 0.75 }}>⌘</span>
          <input
            ref={inputRef}
            type="text"
            value={query}
            placeholder="搜索命令、模型档案、沙箱档位、Worktree、页面或全文检索全部历史消息…"
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIdx(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                onClose();
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSelectedIdx((i) => (filtered.length ? (i + 1) % filtered.length : 0));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSelectedIdx((i) => (filtered.length ? (i - 1 + filtered.length) % filtered.length : 0));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                execute(filtered[Math.min(selectedIdx, Math.max(0, filtered.length - 1))]);
              }
            }}
            style={{
              flex: 1,
              border: 'none',
              outline: 'none',
              background: 'transparent',
              color: 'inherit',
              fontSize: 14
            }}
          />
          <kbd style={{ fontSize: 11, opacity: 0.65, padding: '2px 6px', borderRadius: 5, border: '1px solid var(--border-subtle, rgba(128,128,128,0.3))' }}>
            ESC
          </kbd>
        </div>

        <div style={{ overflowY: 'auto', padding: '6px 8px' }}>
          {filtered.length === 0 && (
            <div style={{ padding: 20, textAlign: 'center', opacity: 0.6, fontSize: 13 }}>
              没有找到匹配的命令或会话
            </div>
          )}
          {filtered.map((item, idx) => {
            const active = idx === Math.min(selectedIdx, filtered.length - 1);
            return (
              <button
                key={item.id}
                type="button"
                onMouseEnter={() => setSelectedIdx(idx)}
                onClick={() => execute(item)}
                style={{
                  width: '100%',
                  textAlign: 'left',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  padding: '8px 10px',
                  borderRadius: 8,
                  border: 'none',
                  cursor: 'pointer',
                  background: active ? 'var(--accent-soft, rgba(99,102,241,0.16))' : 'transparent',
                  color: 'inherit'
                }}
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {item.title}
                  </div>
                  {item.subtitle && (
                    <div style={{ fontSize: 11.5, opacity: 0.65, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {item.subtitle}
                    </div>
                  )}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                  <span style={{ fontSize: 10.5, opacity: 0.55 }}>{item.group}</span>
                  {item.badge && (
                    <span
                      style={{
                        fontSize: 10.5,
                        padding: '1px 6px',
                        borderRadius: 999,
                        border: '1px solid var(--border-subtle, rgba(128,128,128,0.28))'
                      }}
                    >
                      {item.badge}
                    </span>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
