import { app, dialog, ipcMain, shell } from 'electron';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  addEntityAlias,
  loadEntityGraph,
  removeEntityEdge,
  removeEntityNode,
  saveEntityGraph
} from '../memory/entityGraph';
import { assessHardwareBrainProfile } from '../models/hardwareBrainAdvisor';
import { getSharedClipboardHistory } from '../memory/clipboardHistory';
import { listPersonalPresetFolders, type LocalKnowledgeBase } from '../rag/localKnowledgeBase';
import type { AppStore } from '../store/appStore';
import { buildInlineArtifactPreview } from '../store/artifactPreview';
import {
  exportPersonalBackupBundle,
  mergePersonalBackup,
  parsePersonalBackupBundle
} from '../store/profileBackup';
import { clearTurnTelemetry, loadTurnTelemetry, summarizeTelemetry } from '../store/telemetryStore';
import { getSharedUndoLedger } from '../store/undoLedger';
import { parseNaturalAutomationRule } from '../connectors/automationStudio';

export interface KnowledgeAndTelemetryIpcDeps {
  store: AppStore;
  knowledgeBase: LocalKnowledgeBase;
  canUndo?: (event: Electron.IpcMainInvokeEvent) => boolean;
  broadcastSettings?: (settings: unknown) => void;
}

export function registerKnowledgeAndTelemetryIpc(deps: KnowledgeAndTelemetryIpcDeps): void {
  const { store, knowledgeBase } = deps;
  const dataDir = () => path.dirname(store.getWorkflowFile());

  // Entity Graph CRUD
  const getEntityGraphFile = () => path.join(dataDir(), 'entity-graph.json');
  ipcMain.handle('pilot:entity-graph-get', () => loadEntityGraph(getEntityGraphFile()));
  ipcMain.handle('pilot:entity-graph-delete-node', (_e, nodeId: string) => {
    const file = getEntityGraphFile();
    const graph = loadEntityGraph(file);
    removeEntityNode(graph, nodeId);
    saveEntityGraph(file, graph);
    return graph;
  });
  ipcMain.handle(
    'pilot:entity-graph-delete-edge',
    (_e, params: { fromId: string; toId: string; relation?: any }) => {
      const file = getEntityGraphFile();
      const graph = loadEntityGraph(file);
      removeEntityEdge(graph, params.fromId, params.toId, params.relation);
      saveEntityGraph(file, graph);
      return graph;
    }
  );
  ipcMain.handle('pilot:entity-graph-add-alias', (_e, params: { nodeId: string; alias: string }) => {
    const file = getEntityGraphFile();
    const graph = loadEntityGraph(file);
    addEntityAlias(graph, params.nodeId, params.alias);
    saveEntityGraph(file, graph);
    return graph;
  });

  // Safe Inline SVG/CSV Artifact Preview
  ipcMain.handle('pilot:preview-artifact-inline', (_e, params: { sessionId: string; file: string }) => {
    const sess = store.getSession(params.sessionId);
    if (!sess || !params.file || !sess.messages.some((message) => message.artifacts?.includes(params.file))) return null;
    const resolved = path.isAbsolute(params.file)
      ? params.file
      : path.resolve(sess.currentCwd || sess.workspaceDir, params.file);
    return buildInlineArtifactPreview(resolved);
  });

  // Local Privacy Telemetry & Diagnostics
  const getTelemetryFile = () => path.join(dataDir(), 'telemetry.jsonl');
  ipcMain.handle('pilot:telemetry-summary', () => summarizeTelemetry(loadTurnTelemetry(getTelemetryFile())));
  ipcMain.handle('pilot:telemetry-clear', () => {
    clearTurnTelemetry(getTelemetryFile());
    return summarizeTelemetry([]);
  });

  // Hardware-Adaptive Local Brain Tier Advisor & Speculative Decoding Status
  ipcMain.handle('pilot:hardware-brain-profile', () => {
    const ai = store.getSettings().ai;
    return assessHardwareBrainProfile({
      currentModelPath: ai.localTextModelPath,
      speculativeEnabled: ai.enableSpeculativeDecoding !== false
    });
  });

  // Privacy-Aware Clipboard Timeline History & Semantic Search
  ipcMain.handle('pilot:clipboard-history', (_e, params?: { query?: string; limit?: number }) => {
    const clip = getSharedClipboardHistory(dataDir());
    if (params?.query?.trim()) {
      return clip.search(params.query.trim(), params.limit ?? 20);
    }
    return clip.list(params?.limit ?? 20);
  });
  ipcMain.handle('pilot:clipboard-history-clear', () => {
    getSharedClipboardHistory(dataDir()).clear();
    return [];
  });

  // Unified Action Undo Ledger (1-click rollback for file writes/moves/todos/memories)
  ipcMain.handle('pilot:undo-ledger-list', (_e, limit = 15) =>
    getSharedUndoLedger(dataDir()).list(limit, false)
  );
  ipcMain.handle('pilot:undo-ledger-rollback', (event, txId: unknown) => {
    if (!deps.canUndo?.(event) || typeof txId !== 'string' || !txId.trim()) {
      throw new Error('请选择当前会话中的一项变更。');
    }
    const res = getSharedUndoLedger(dataDir()).rollback(txId, {
      requireSealedFiles:true,
      deleteTodo: (id) => {
        store.deleteTodo(id);
        deps.broadcastSettings?.(store.getSettings());
      },
      deleteMemory: (id) => {
        store.deleteMemory(id);
        deps.broadcastSettings?.(store.getSettings());
      }
    });
    return res;
  });

  // Natural-Language Automation Studio (folder-watch / webpage-watch / schedule rules)
  ipcMain.handle('pilot:automation-studio-create-nl', (_e, sentence: string) => {
    try {
      const parsed = parseNaturalAutomationRule(sentence);
      if (parsed.kind === 'event_rule') {
        const rules = store.getSettings().eventRules || [];
        const next = store.updateSettings({ eventRules: [parsed.rule, ...rules] });
        deps.broadcastSettings?.(next);
        return { ok: true, kind: parsed.kind, summary: parsed.summary, settings: next };
      }
      store.upsertAutomation(parsed.automation);
      const next = store.getSettings();
      deps.broadcastSettings?.(next);
      return { ok: true, kind: parsed.kind, summary: parsed.summary, settings: next };
    } catch (err: any) {
      return { ok: false, error: err?.message || String(err) };
    }
  });

  // Encrypted Personal Asset Backup Export & Cross-Machine Migration Import
  ipcMain.handle('pilot:backup-export', async (_e, passphrase?: string) => {
    try {
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const save = await dialog.showSaveDialog({
        title: '导出 Intovo 个人超级助手配置备份包',
        defaultPath: `Intovo-Backup-${today}.petpilot.json`,
        filters: [{ name: 'Intovo Backup JSON', extensions: ['json'] }]
      });
      if (save.canceled || !save.filePath) return { ok: false, canceled: true };
      const bundle = exportPersonalBackupBundle({
        settings: store.getSettings(),
        entityGraph: loadEntityGraph(getEntityGraphFile()),
        passphrase,
        appVersion: app.getVersion()
      });
      fs.writeFileSync(save.filePath, bundle, { encoding: 'utf-8', mode: 0o600 });
      return { ok: true, filePath: save.filePath, encrypted: Boolean(passphrase?.trim()) };
    } catch (err: any) {
      return { ok: false, error: err?.message || String(err) };
    }
  });

  ipcMain.handle('pilot:backup-import', async (_e, passphrase?: string) => {
    try {
      const picked = await dialog.showOpenDialog({
        title: '选择要导入合并的 Intovo 备份包',
        properties: ['openFile'],
        filters: [{ name: 'Intovo Backup JSON', extensions: ['json'] }]
      });
      if (picked.canceled || !picked.filePaths[0]) return { ok: false, canceled: true };
      const raw = fs.readFileSync(picked.filePaths[0], 'utf-8');
      const payload = parsePersonalBackupBundle(raw, passphrase);
      const graphFile = getEntityGraphFile();
      const { settingsPatch, mergedGraph, summary } = mergePersonalBackup(
        store.getSettings(),
        loadEntityGraph(graphFile),
        payload
      );
      const nextSettings = store.updateSettings(settingsPatch);
      saveEntityGraph(graphFile, mergedGraph);
      deps.broadcastSettings?.(nextSettings);
      return { ok: true, settings: nextSettings, summary };
    } catch (err: any) {
      return { ok: false, error: err?.message || String(err) };
    }
  });

  // Local RAG Knowledge Base
  ipcMain.handle('pilot:kb-pick-source', async (_e, kind: 'folder' | 'file') => {
    const res = await dialog.showOpenDialog({
      properties: kind === 'folder' ? ['openDirectory'] : ['openFile', 'multiSelections'],
      title: kind === 'folder' ? '选择挂载至本地知识库的文件夹' : '选择挂载至本地知识库的文档'
    });
    if (res.canceled || res.filePaths.length === 0) return knowledgeBase.getStatus();
    let st = knowledgeBase.getStatus();
    for (const p of res.filePaths) {
      st = await knowledgeBase.addAndIndexSource(p, store.getSettings().ai);
    }
    return st;
  });

  ipcMain.handle('pilot:kb-add-path', async (_e, targetPath: string) => {
    return await knowledgeBase.addAndIndexSource(targetPath, store.getSettings().ai);
  });

  ipcMain.handle('pilot:kb-preset-folders', () => listPersonalPresetFolders());

  ipcMain.handle('pilot:kb-remove-source', (_e, sourceId: string) => {
    return knowledgeBase.removeSource(sourceId);
  });

  ipcMain.handle('pilot:kb-open-source', async (_e, chunkId: unknown) => {
    const source = typeof chunkId === 'string' ? knowledgeBase.resolveSource(chunkId) : undefined;
    if (!source) return '来源文件已移动、移除或不可读取。';
    if (/\.(?:ps1|sh|js|ts|py|bat|cmd)$/i.test(source)) {
      shell.showItemInFolder(source);
      return '';
    }
    return shell.openPath(source);
  });

  ipcMain.handle('pilot:kb-search', async (_e, query: string) => {
    return await knowledgeBase.search(query, 6, store.getSettings().ai);
  });
}
