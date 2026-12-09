import { dialog, ipcMain, shell } from 'electron';
import * as path from 'node:path';
import {
  addEntityAlias,
  loadEntityGraph,
  removeEntityEdge,
  removeEntityNode,
  saveEntityGraph
} from '../memory/entityGraph';
import { listPersonalPresetFolders, type LocalKnowledgeBase } from '../rag/localKnowledgeBase';
import type { AppStore } from '../store/appStore';
import { buildInlineArtifactPreview } from '../store/artifactPreview';
import { clearTurnTelemetry, loadTurnTelemetry, summarizeTelemetry } from '../store/telemetryStore';

export interface KnowledgeAndTelemetryIpcDeps {
  store: AppStore;
  knowledgeBase: LocalKnowledgeBase;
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
    if (!sess || !params.file) return null;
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
