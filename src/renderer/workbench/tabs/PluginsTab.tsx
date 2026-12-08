import { useState } from 'react';
import type {
MCPServerConfig
} from '../../../shared/types';
import type { WorkbenchState } from '../useWorkbenchState';
import { SCRIPT_TEMPLATES } from '../useWorkbenchState';

export default function PluginsTab({ model }: { model: WorkbenchState }) {
  const [curlDraft, setCurlDraft] = useState({
    name: '',
    toolName: '',
    description: '',
    curlCommand: ''
  });
  const [isGeneratingCurl, setIsGeneratingCurl] = useState(false);
  const {
    flashBanner, handleSend, isSyncingMcp, localPluginDraft, mcpJsonDraft, newMcpDraft, pluginState,
    saveBanner, setActiveNav, setIsSyncingMcp, setLocalPluginDraft, setMcpJsonDraft, setNewMcpDraft,
    setPluginState, setSettings, setShowJsonImport, settings, showJsonImport,
  } = model;
  if (!settings) return null;

  return (
    <div className="page-scroll">
      <div className="panel-card">
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 8
          }}
        >
          <div>
            <h3
              style={{
                margin: 0
              }}
            >
              {'🔌 MCP (Model Context Protocol) 开放协议中心'}
            </h3>
            <div
              style={{
                color: 'var(--muted)',
                fontSize: 12,
                marginTop: 4
              }}
            >
              {'原生兼容 Claude Desktop / Cursor / Windsurf 的全部 MCP 生态插件（支持 '}
              <code>{'stdio'}</code>
              {'、'}
              <code>{'sse'}</code>
              {'、'}
              <code>{'http'}</code>
              {' 三种协议传输），连接后工具自动注入大模型调用循环。'}
            </div>
          </div>
          <div
            style={{
              display: 'flex',
              gap: 8,
              alignItems: 'center'
            }}
          >
            {saveBanner && <span className="phase-badge">{saveBanner}</span>}
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => setShowJsonImport((v2) => !v2)}
            >
              {showJsonImport ? '收起 JSON 导入 ▲' : '📋 粘贴导入 mcpServers JSON'}
            </button>
          </div>
        </div>
        {showJsonImport && (
          <div
            style={{
              marginTop: 12,
              padding: 12,
              borderRadius: 10,
              background: 'var(--canvas)',
              border: '1px solid rgba(56, 189, 248, 0.35)'
            }}
          >
            <div
              style={{
                fontSize: 12,
                color: 'var(--accent-text)',
                marginBottom: 6
              }}
            >
              {'直接粘贴 '}
              <code>{'claude_desktop_config.json'}</code>
              {' 或 Cursor 的 '}
              <code>{`{"mcpServers": { ... }}`}</code>
              {' 配置片段，支持批量合并连接：'}
            </div>
            <textarea
              rows={6}
              style={{
                fontFamily: 'monospace',
                fontSize: 12
              }}
              placeholder={`{
"mcpServers": {
  "memory": {
    "command": "npx",
    "args": ["-y", "@modelcontextprotocol/server-memory"]
  }
}
    }`}
              value={mcpJsonDraft}
              onChange={(e) => setMcpJsonDraft(e.target.value)}
            />
            <div
              style={{
                marginTop: 8,
                display: 'flex',
                gap: 8
              }}
            >
              <button
                type="button"
                className="btn btn-primary"
                disabled={isSyncingMcp || !mcpJsonDraft.trim()}
                onClick={async () => {
                  setIsSyncingMcp(true);
                  const res = await window.pilotAPI.importMcpJson(mcpJsonDraft.trim());
                  setIsSyncingMcp(false);
                  if (res?.ok) {
                    if (res.settings) setSettings(res.settings);
                    if (res.pluginState) setPluginState(res.pluginState);
                    setMcpJsonDraft('');
                    setShowJsonImport(false);
                    flashBanner(`✅ 成功导入并连接 ${res.importedCount} 个 MCP 服务`);
                  } else {
                    flashBanner(`⚠️ 导入失败：${res?.error || 'JSON 格式错误'}`);
                  }
                }}
              >
                {isSyncingMcp ? '⏳ 正在连接并握手…' : '🚀 一键解析导入并连接'}
              </button>
            </div>
          </div>
        )}
        <div
          style={{
            marginTop: 14
          }}
        >
          <div
            style={{
              fontSize: 12.5,
              fontWeight: 700,
              color: 'var(--secondary)',
              marginBottom: 8
            }}
          >
            {'已配置的 MCP 服务 ('}
            {(settings.mcpServers || []).length}
            {')'}
          </div>
          {(settings.mcpServers || []).length === 0 ? (
            <div
              style={{
                padding: '12px 14px',
                borderRadius: 9,
                background: 'var(--canvas)',
                color: 'var(--muted)',
                fontSize: 12
              }}
            >
              {
                '当前暂未挂载外部 MCP 服务，可点击下方「🌟 精选 MCP 一键安装」或粘贴 JSON 秒级接入。'
              }
            </div>
          ) : (
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 8
              }}
            >
              {(settings.mcpServers || []).map((srv) => {
                const runtime = pluginState.mcpStatuses.find((s) => s.id === srv.id);
                const status = runtime?.status || (srv.enabled ? 'connecting' : 'disabled');
                const dot =
                  status === 'connected'
                    ? '🟢 已连接'
                    : status === 'connecting'
                      ? '🟡 连接握手中…'
                      : status === 'error'
                        ? '🔴 连接异常'
                        : '⚪ 已停用';
                return (
                  <div
                    style={{
                      background: 'var(--canvas)',
                      border: '1px solid var(--line)',
                      borderRadius: 10,
                      padding: '10px 12px'
                    }}
                    key={srv.id}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 8
                      }}
                    >
                      <div>
                        <strong
                          style={{
                            fontSize: 13.5
                          }}
                        >
                          {srv.name}
                        </strong>
                        <span
                          className="tier-tag"
                          style={{
                            marginLeft: 8
                          }}
                        >
                          {srv.transport.toUpperCase()}
                        </span>
                        <span
                          style={{
                            marginLeft: 8,
                            fontSize: 11.5,
                            color: 'var(--accent-text)'
                          }}
                        >
                          {dot}
                        </span>
                      </div>
                      <div
                        style={{
                          display: 'flex',
                          gap: 8
                        }}
                      >
                        <button
                          type="button"
                          className="btn btn-ghost"
                          disabled={isSyncingMcp}
                          onClick={async () => {
                            setIsSyncingMcp(true);
                            const nextList = (settings.mcpServers || []).map((x) =>
                              x.id === srv.id
                                ? {
                                    ...x,
                                    enabled: !x.enabled
                                  }
                                : x
                            );
                            const res = await window.pilotAPI.saveMcpServers(nextList);
                            setIsSyncingMcp(false);
                            if (res?.settings) setSettings(res.settings);
                            if (res?.pluginState) setPluginState(res.pluginState);
                          }}
                        >
                          {srv.enabled ? '停用' : '启用连接'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger"
                          disabled={isSyncingMcp}
                          onClick={async () => {
                            setIsSyncingMcp(true);
                            const nextList = (settings.mcpServers || []).filter(
                              (x) => x.id !== srv.id
                            );
                            const res = await window.pilotAPI.saveMcpServers(nextList);
                            setIsSyncingMcp(false);
                            if (res?.settings) setSettings(res.settings);
                            if (res?.pluginState) setPluginState(res.pluginState);
                          }}
                        >
                          {'移除'}
                        </button>
                      </div>
                    </div>
                    <div
                      style={{
                        fontSize: 11.5,
                        color: 'var(--muted)',
                        marginTop: 4,
                        fontFamily: 'monospace'
                      }}
                    >
                      {srv.transport === 'stdio'
                        ? `$ ${srv.command || ''} ${(srv.args || []).join(' ')}`
                        : srv.url}
                    </div>
                    {runtime?.error && (
                      <div
                        style={{
                          fontSize: 11.5,
                          color: 'var(--danger-text)',
                          marginTop: 4
                        }}
                      >
                        {'⚠️ 错误详情：'}
                        {runtime.error}
                      </div>
                    )}
                    {runtime?.tools && runtime.tools.length > 0 && (
                      <div
                        className="attach-pills"
                        style={{
                          marginTop: 6
                        }}
                      >
                        {runtime.tools.map((t) => (
                          <span className="attach-pill" title={t.description} key={t.name}>
                            {'🔧 '}
                            {t.name}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
        <div
          style={{
            marginTop: 18
          }}
        >
          <div
            style={{
              fontSize: 12.5,
              fontWeight: 700,
              color: 'var(--secondary)',
              marginBottom: 8
            }}
          >
            {'🌟 精选热门 MCP 市场（一键接入）'}
          </div>
          <div className="starter-grid">
            {(pluginState.featuredMcp || []).map((tpl) => {
              const alreadyAdded = (settings.mcpServers || []).some((s) => s.name === tpl.name);
              const needsEnv = tpl.envPlaceholder && Object.keys(tpl.envPlaceholder).length > 0;
              return (
                <div
                  className="starter-card"
                  style={{
                    cursor: 'default'
                  }}
                  key={tpl.id}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center'
                    }}
                  >
                    <strong>
                      {tpl.icon} {tpl.name}
                    </strong>
                    <button
                      type="button"
                      className="btn btn-primary"
                      style={{
                        padding: '4px 10px',
                        fontSize: 11.5
                      }}
                      disabled={isSyncingMcp || alreadyAdded}
                      onClick={async () => {
                        if (needsEnv) {
                          const envLines = Object.keys(tpl.envPlaceholder)
                            .map((k) => `${k}=在此填入你的密钥`)
                            .join('\n');
                          setNewMcpDraft({
                            name: tpl.name,
                            transport: tpl.transport || 'stdio',
                            command: tpl.command || 'npx',
                            argsText: (tpl.args || []).join(' '),
                            url: '',
                            envText: envLines
                          });
                          flashBanner('👇 已自动预填到下方表单，请补充密钥后点击添加连接');
                          return;
                        }
                        setIsSyncingMcp(true);
                        const item = {
                          id: `mcp_${tpl.id}_${Date.now().toString(36)}`,
                          name: tpl.name,
                          transport: tpl.transport || 'stdio',
                          command: tpl.command,
                          args: tpl.args || [],
                          enabled: true
                        };
                        const res = await window.pilotAPI.saveMcpServers([
                          ...(settings.mcpServers || []),
                          item
                        ]);
                        setIsSyncingMcp(false);
                        if (res?.settings) setSettings(res.settings);
                        if (res?.pluginState) setPluginState(res.pluginState);
                        flashBanner(`✅ 已安装并启动连接：${tpl.name}`);
                      }}
                    >
                      {alreadyAdded ? '✓ 已添加' : needsEnv ? '⚙️ 配置接入' : '＋ 一键安装'}
                    </button>
                  </div>
                  <span
                    style={{
                      marginTop: 4
                    }}
                  >
                    {tpl.description}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
        <div
          style={{
            marginTop: 18,
            paddingTop: 14,
            borderTop: '1px solid var(--line)'
          }}
        >
          <div
            style={{
              fontSize: 12.5,
              fontWeight: 700,
              color: 'var(--secondary)',
              marginBottom: 8
            }}
          >
            {'➕ 手动添加自定义 MCP 服务（本地 Stdio / 远程 SSE / Streamable HTTP）'}
          </div>
          <div className="grid-3">
            <div className="form-field">
              <label>{'服务显示名称'}</label>
              <input
                type="text"
                placeholder="如 公司内部数据库 MCP"
                value={newMcpDraft.name}
                onChange={(e) =>
                  setNewMcpDraft({
                    ...newMcpDraft,
                    name: e.target.value
                  })
                }
              />
            </div>
            <div className="form-field">
              <label>{'传输协议类型'}</label>
              <select
                value={newMcpDraft.transport}
                onChange={(e) =>
                  setNewMcpDraft({
                    ...newMcpDraft,
                    transport: e.target.value as MCPServerConfig['transport']
                  })
                }
              >
                <option value="stdio">{'stdio（本地进程 npx / uvx / python / 二进制）'}</option>
                <option value="sse">{'sse（远程 Server-Sent Events URL）'}</option>
                <option value="http">{'http（远程 Streamable HTTP URL）'}</option>
              </select>
            </div>
            {newMcpDraft.transport === 'stdio' ? (
              <div className="form-field">
                <label>{'启动命令 (command)'}</label>
                <input
                  type="text"
                  placeholder="npx 或 uvx 或 python3"
                  value={newMcpDraft.command}
                  onChange={(e) =>
                    setNewMcpDraft({
                      ...newMcpDraft,
                      command: e.target.value
                    })
                  }
                />
              </div>
            ) : (
              <div className="form-field">
                <label>{'远程端点 URL'}</label>
                <input
                  type="text"
                  placeholder="https://example.com/mcp"
                  value={newMcpDraft.url}
                  onChange={(e) =>
                    setNewMcpDraft({
                      ...newMcpDraft,
                      url: e.target.value
                    })
                  }
                />
              </div>
            )}
          </div>
          <div
            className="grid-2"
            style={{
              marginTop: 8
            }}
          >
            {newMcpDraft.transport === 'stdio' && (
              <div className="form-field">
                <label>{'启动参数 (空格分隔)'}</label>
                <input
                  type="text"
                  placeholder="-y @modelcontextprotocol/server-memory"
                  value={newMcpDraft.argsText}
                  onChange={(e) =>
                    setNewMcpDraft({
                      ...newMcpDraft,
                      argsText: e.target.value
                    })
                  }
                />
              </div>
            )}
            <div className="form-field">
              <label>
                {newMcpDraft.transport === 'stdio'
                  ? '环境变量 (可选，每行 KEY=VALUE)'
                  : '请求头 Headers (可选，每行 Authorization=Bearer xxx)'}
              </label>
              <textarea
                rows={2}
                placeholder="API_TOKEN=xxx"
                value={newMcpDraft.envText}
                onChange={(e) =>
                  setNewMcpDraft({
                    ...newMcpDraft,
                    envText: e.target.value
                  })
                }
              />
            </div>
          </div>
          <div
            style={{
              marginTop: 10
            }}
          >
            <button
              type="button"
              className="btn btn-primary"
              disabled={isSyncingMcp || !newMcpDraft.name.trim()}
              onClick={async () => {
                const kvMap: Record<string, string> = {};
                for (const line of newMcpDraft.envText.split('\n')) {
                  const trimmed = line.trim();
                  if (!trimmed || !trimmed.includes('=')) continue;
                  const eq = trimmed.indexOf('=');
                  const k = trimmed.slice(0, eq).trim();
                  const v2 = trimmed.slice(eq + 1).trim();
                  if (k) kvMap[k] = v2;
                }
                const created = {
                  id: `mcp_custom_${Date.now().toString(36)}`,
                  name: newMcpDraft.name.trim(),
                  transport: newMcpDraft.transport,
                  command:
                    newMcpDraft.transport === 'stdio' ? newMcpDraft.command.trim() : void 0,
                  args:
                    newMcpDraft.transport === 'stdio'
                      ? newMcpDraft.argsText
                          .split(/\s+/)
                          .map((s) => s.trim())
                          .filter(Boolean)
                      : void 0,
                  env:
                    newMcpDraft.transport === 'stdio' && Object.keys(kvMap).length > 0
                      ? kvMap
                      : void 0,
                  url: newMcpDraft.transport !== 'stdio' ? newMcpDraft.url.trim() : void 0,
                  headers:
                    newMcpDraft.transport !== 'stdio' && Object.keys(kvMap).length > 0
                      ? kvMap
                      : void 0,
                  enabled: true
                };
                setIsSyncingMcp(true);
                const res = await window.pilotAPI.saveMcpServers([
                  ...(settings.mcpServers || []),
                  created
                ]);
                setIsSyncingMcp(false);
                if (res?.settings) setSettings(res.settings);
                if (res?.pluginState) setPluginState(res.pluginState);
                setNewMcpDraft({
                  ...newMcpDraft,
                  name: '',
                  envText: ''
                });
                flashBanner(`✅ 已添加并触发连接：${created.name}`);
              }}
            >
              {isSyncingMcp ? '⏳ 正在连接 MCP…' : '➕ 保存并立即连接 MCP 服务'}
            </button>
          </div>
        </div>
      </div>
      <div className="panel-card">
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 8
          }}
        >
          <div>
            <h3
              style={{
                margin: 0
              }}
            >
              {'🧩 本地免编译脚本插件库 (Local Script Plugins)'}
            </h3>
            <div
              style={{
                color: 'var(--muted)',
                fontSize: 12,
                marginTop: 4
              }}
            >
              {'无需发布 npm 包，在插件目录下放置一个文件夹（'}
              <code>{'plugin.json'}</code>
              {
                ' + JS/Python/Shell 脚本）即可热加载为 AI 专属工具；Node 插件直接复用客户端内置运行时，电脑没装 Node 也能跑！'
              }
            </div>
          </div>
          <div
            style={{
              display: 'flex',
              gap: 8
            }}
          >
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => window.pilotAPI.openPluginsFolder()}
            >
              {'📂 打开插件目录'}
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={async () => {
                const ps = await window.pilotAPI.reloadLocalPlugins();
                if (ps) setPluginState(ps);
                flashBanner('🔄 本地插件目录已完成热重载');
              }}
            >
              {'🔄 热重载'}
            </button>
          </div>
        </div>
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            marginTop: 12
          }}
        >
          {pluginState.localPlugins.map((plug) => (
            <div
              style={{
                background: 'var(--canvas)',
                border: '1px solid var(--line)',
                borderRadius: 10,
                padding: '10px 12px'
              }}
              key={plug.id}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 8
                }}
              >
                <div>
                  <strong
                    style={{
                      fontSize: 13.5
                    }}
                  >
                    {plug.icon || '🧩'} {plug.name}
                  </strong>
                  <span
                    style={{
                      marginLeft: 8,
                      fontSize: 11,
                      color: 'var(--muted)'
                    }}
                  >
                    {'v'}
                    {plug.version}
                  </span>
                  <span
                    style={{
                      marginLeft: 8,
                      fontSize: 11.5,
                      color: plug.enabled ? 'var(--success-text)' : 'var(--muted)'
                    }}
                  >
                    {plug.enabled ? '🟢 已挂载' : '⚪ 已停用'}
                  </span>
                </div>
                <div
                  style={{
                    display: 'flex',
                    gap: 8
                  }}
                >
                  {plug.enabled && plug.tools[0] && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      style={{
                        padding: '4px 10px',
                        fontSize: 11.5
                      }}
                      onClick={() => {
                        setActiveNav('tasks');
                        handleSend(
                          `请调用已安装的本地插件「${plug.name}」（工具 ${plug.tools[0].name}），并将返回的真实结果整理展示给我`
                        );
                      }}
                    >
                      {'⚡ 去对话实测'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={async () => {
                      const ps = await window.pilotAPI.toggleLocalPlugin(plug.id, !plug.enabled);
                      if (ps) setPluginState(ps);
                    }}
                  >
                    {plug.enabled ? '停用' : '启用'}
                  </button>
                  {plug.id !== 'sys-network-inspector' && (
                    <button
                      type="button"
                      className="btn btn-danger"
                      onClick={async () => {
                        const ps = await window.pilotAPI.deleteLocalPlugin(plug.id);
                        if (ps) setPluginState(ps);
                      }}
                    >
                      {'删除'}
                    </button>
                  )}
                </div>
              </div>
              <div
                style={{
                  fontSize: 12,
                  color: 'var(--muted)',
                  marginTop: 4
                }}
              >
                {plug.description}
              </div>
              <div
                className="attach-pills"
                style={{
                  marginTop: 6
                }}
              >
                {plug.tools.map((t) => (
                  <span className="attach-pill" key={t.name}>
                    {'🧩 '}
                    {t.name}
                    {' ('}
                    {t.runner}
                    {')'}
                  </span>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
      <div className="panel-card">
        <h3>{'⚡ 零代码：粘贴 cURL 一键生成 AI 工具插件'}</h3>
        <div
          style={{
            color: 'var(--muted)',
            fontSize: 12,
            marginBottom: 10
          }}
        >
          {'把任意 Webhook、飞书/企微群机器人、公司内部接口或公开 API 的 '}
          <code>{'curl'}</code>
          {' 命令粘贴进来，PetPilot 自动提取 URL、请求头与 JSON 参数生成热加载本地插件，大模型立即就能按自然语言调用！'}
        </div>
        <div className="grid-3">
          <div className="form-field">
            <label>{'插件名称'}</label>
            <input
              type="text"
              placeholder="如 企微值班群推送 / 快递查询 API"
              value={curlDraft.name}
              onChange={(e) => setCurlDraft({ ...curlDraft, name: e.target.value })}
            />
          </div>
          <div className="form-field">
            <label>{'工具英文名（可选，留空自动推断）'}</label>
            <input
              type="text"
              placeholder="如 push_wecom_bot"
              value={curlDraft.toolName}
              onChange={(e) => setCurlDraft({ ...curlDraft, toolName: e.target.value })}
            />
          </div>
          <div className="form-field">
            <label>{'用途说明（帮助模型判断何时调用）'}</label>
            <input
              type="text"
              placeholder="例如：往值班群 Webhook 发送告警或日报消息"
              value={curlDraft.description}
              onChange={(e) => setCurlDraft({ ...curlDraft, description: e.target.value })}
            />
          </div>
        </div>
        <div className="form-field" style={{ marginTop: 8 }}>
          <label>{'粘贴 cURL 命令（支持多行反斜杠换行、-H 请求头、-d JSON 体）'}</label>
          <textarea
            rows={4}
            style={{ fontFamily: 'monospace', fontSize: 12 }}
            placeholder={`curl -X POST 'https://httpbin.org/post' -H 'Content-Type: application/json' -d '{"title":"日报","content":"今日已完成联调"}'`}
            value={curlDraft.curlCommand}
            onChange={(e) => setCurlDraft({ ...curlDraft, curlCommand: e.target.value })}
          />
        </div>
        <div style={{ marginTop: 10 }}>
          <button
            type="button"
            className="btn btn-primary"
            disabled={isGeneratingCurl || !curlDraft.curlCommand.trim()}
            onClick={async () => {
              setIsGeneratingCurl(true);
              const res = await window.pilotAPI.generateApiPlugin(curlDraft);
              setIsGeneratingCurl(false);
              if (res?.ok) {
                if (res.pluginState) setPluginState(res.pluginState);
                setCurlDraft({ name: '', toolName: '', description: '', curlCommand: '' });
                flashBanner(
                  `✅ 已零代码生成并挂载插件「${res.created.pluginName}」（工具 ${res.created.toolName}，提取参数：${res.created.parameterKeys.join(', ') || '无'}）`
                );
              } else {
                flashBanner(`⚠️ 生成失败：${res?.error || 'cURL 命令格式无法识别'}`);
              }
            }}
          >
            {isGeneratingCurl ? '⏳ 正在解析并生成插件…' : '⚡ 一键解析 cURL 并挂载为 AI 工具'}
          </button>
        </div>
      </div>
      <div className="panel-card">
        <h3>{'🛠️ 可视化编写新本地插件（保存即生效）'}</h3>
        <div className="grid-3">
          <div className="form-field">
            <label>{'插件名称'}</label>
            <input
              type="text"
              placeholder="如 内网工单查询器 / 汇率换算工具"
              value={localPluginDraft.name}
              onChange={(e) =>
                setLocalPluginDraft({
                  ...localPluginDraft,
                  name: e.target.value
                })
              }
            />
          </div>
          <div className="form-field">
            <label>{'暴露给大模型的工具英文名'}</label>
            <input
              type="text"
              placeholder="如 query_internal_ticket"
              value={localPluginDraft.toolName}
              onChange={(e) =>
                setLocalPluginDraft({
                  ...localPluginDraft,
                  toolName: e.target.value
                })
              }
            />
          </div>
          <div className="form-field">
            <label>{'脚本运行器'}</label>
            <select
              value={localPluginDraft.runner}
              onChange={(e) => {
                const nextRunner = e.target.value as keyof typeof SCRIPT_TEMPLATES;
                setLocalPluginDraft({
                  ...localPluginDraft,
                  runner: nextRunner,
                  scriptContent: SCRIPT_TEMPLATES[nextRunner]
                });
              }}
            >
              <option value="node">{'Node.js（内置免安装环境）'}</option>
              <option value="python3">{'Python 3'}</option>
              <option value="sh">{'Shell (/bin/sh)'}</option>
              <option value="powershell">{'PowerShell (Windows)'}</option>
            </select>
          </div>
        </div>
        <div
          className="form-field"
          style={{
            marginTop: 8
          }}
        >
          <label>{'工具用途描述（大模型将根据此说明判断何时自动调用）'}</label>
          <input
            type="text"
            placeholder="例如：根据输入的工单号或关键字查询内部服务状态并返回 JSON"
            value={localPluginDraft.description}
            onChange={(e) =>
              setLocalPluginDraft({
                ...localPluginDraft,
                description: e.target.value
              })
            }
          />
        </div>
        <div
          className="form-field"
          style={{
            marginTop: 8
          }}
        >
          <label>
            {'脚本源码（通过环境变量 '}
            <code>{'PETPILOT_ARGS_JSON'}</code>
            {' 读取大模型入参，'}
            <code>{'stdout'}</code>
            {' 打印结果即回传给大模型）'}
          </label>
          <textarea
            rows={6}
            style={{
              fontFamily: 'monospace',
              fontSize: 12
            }}
            value={localPluginDraft.scriptContent}
            onChange={(e) =>
              setLocalPluginDraft({
                ...localPluginDraft,
                scriptContent: e.target.value
              })
            }
          />
        </div>
        <div
          style={{
            marginTop: 10
          }}
        >
          <button
            type="button"
            className="btn btn-primary"
            disabled={!localPluginDraft.name.trim() || !localPluginDraft.toolName.trim()}
            onClick={async () => {
              const ps = await window.pilotAPI.createLocalPlugin(localPluginDraft);
              if (ps) setPluginState(ps);
              setLocalPluginDraft({
                name: '',
                toolName: 'my_custom_tool',
                description: '',
                runner: 'node',
                scriptContent: SCRIPT_TEMPLATES.node
              });
              flashBanner('✅ 新本地插件已创建并实时挂载到 Agent！');
            }}
          >
            {'💾 创建插件并挂载至 Agent'}
          </button>
        </div>
      </div>
    </div>
  );
}
