import * as fs from 'node:fs';
import * as path from 'node:path';
import type { MemoryItem, ToolCallEntry } from '../../shared/types';
import { readJsonWithBackupRecovery, writeJsonAtomicSync } from '../store/atomicPersistence';

export type EntityKind = 'person' | 'file' | 'topic';
export type EntityRelation = 'sent_file' | 'messaged' | 'produced_for' | 'related_file';

export interface EntityNode {
  id: string;
  kind: EntityKind;
  name: string;
  aliases: string[];
  metadata: Record<string, string>;
  updatedAt: number;
}

export interface EntityEdge {
  fromId: string;
  toId: string;
  relation: EntityRelation;
  note?: string;
  weight: number;
  updatedAt: number;
}

export interface EntityGraphData {
  version: 1;
  nodes: EntityNode[];
  edges: EntityEdge[];
}

export function createEmptyEntityGraph(): EntityGraphData {
  return { version: 1, nodes: [], edges: [] };
}

function normKey(s: string): string {
  return String(s || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function makeNodeId(kind: EntityKind, name: string): string {
  return `${kind}:${normKey(name)}`;
}

export function upsertEntityNode(
  graph: EntityGraphData,
  kind: EntityKind,
  name: string,
  opts?: { aliases?: string[]; metadata?: Record<string, string>; now?: number }
): EntityNode {
  const cleanName = String(name || '').trim();
  const id = makeNodeId(kind, cleanName);
  const now = opts?.now ?? Date.now();
  let node = graph.nodes.find((n) => n.id === id);
  if (!node) {
    node = {
      id,
      kind,
      name: cleanName,
      aliases: [],
      metadata: {},
      updatedAt: now
    };
    graph.nodes.push(node);
  }
  if (opts?.aliases?.length) {
    const merged = new Set(node.aliases.map((a) => a.trim()).filter(Boolean));
    for (const a of opts.aliases) {
      const ca = String(a || '').trim();
      if (ca && ca !== node.name) merged.add(ca);
    }
    node.aliases = Array.from(merged).slice(0, 12);
  }
  if (opts?.metadata) {
    node.metadata = { ...node.metadata, ...opts.metadata };
  }
  node.updatedAt = Math.max(node.updatedAt, now);

  // Keep graph bounded (300 newest nodes)
  if (graph.nodes.length > 300) {
    graph.nodes.sort((a, b) => b.updatedAt - a.updatedAt);
    const keep = new Set(graph.nodes.slice(0, 300).map((n) => n.id));
    graph.nodes = graph.nodes.slice(0, 300);
    graph.edges = graph.edges.filter((e) => keep.has(e.fromId) && keep.has(e.toId));
  }
  return node;
}

export function upsertEntityEdge(
  graph: EntityGraphData,
  fromId: string,
  toId: string,
  relation: EntityRelation,
  opts?: { note?: string; now?: number }
): void {
  if (!fromId || !toId || fromId === toId) return;
  const now = opts?.now ?? Date.now();
  const existing = graph.edges.find(
    (e) => e.fromId === fromId && e.toId === toId && e.relation === relation
  );
  if (existing) {
    existing.weight = Math.min(99, existing.weight + 1);
    existing.updatedAt = Math.max(existing.updatedAt, now);
    if (opts?.note) existing.note = opts.note;
  } else {
    graph.edges.push({
      fromId,
      toId,
      relation,
      note: opts?.note,
      weight: 1,
      updatedAt: now
    });
  }
  if (graph.edges.length > 600) {
    graph.edges.sort((a, b) => b.updatedAt - a.updatedAt);
    graph.edges = graph.edges.slice(0, 600);
  }
}

function extractMentionedPersonHint(prompt: string): string | undefined {
  const m = prompt.match(/(?:给|发给|发到|联系|找|写给|回复)\s*([\u4e00-\u9fa5A-Za-z0-9_-]{2,12})(?:的|那份|这份|发|说|聊|邮件|消息|文件|报价|合同|方案)?/u);
  if (!m) return undefined;
  const cand = m[1].trim();
  if (/^(?:我|自己|大家|微信|飞书|钉钉|企业微信|企微|电脑|系统|本地|当前|今天|明天)$/.test(cand)) {
    return undefined;
  }
  return cand;
}

export function learnEntitiesFromTurn(
  graph: EntityGraphData,
  params: {
    prompt: string;
    toolCalls?: Array<Pick<ToolCallEntry, 'name' | 'status' | 'args'>>;
    artifacts?: string[];
    directWeChatRecipient?: string;
    now?: number;
  }
): boolean {
  const now = params.now ?? Date.now();
  let mutated = false;
  const touchedPeople: EntityNode[] = [];
  const touchedFiles: EntityNode[] = [];

  if (params.directWeChatRecipient?.trim()) {
    const p = upsertEntityNode(graph, 'person', params.directWeChatRecipient.trim(), {
      metadata: { channel: 'wechat' },
      now
    });
    touchedPeople.push(p);
    mutated = true;
  }

  for (const tc of params.toolCalls || []) {
    if (tc.status !== 'done') continue;
    const args = (tc.args || {}) as Record<string, any>;

    if (tc.name === 'im_messenger') {
      const target = String(args.target || '').trim();
      const channel = String(args.app || 'wechat').trim();
      if (target) {
        const person = upsertEntityNode(graph, 'person', target, {
          metadata: { channel },
          now
        });
        touchedPeople.push(person);
        mutated = true;

        const filePath = String(args.filePath || '').trim();
        if (args.action === 'send_file' && filePath) {
          const fileNode = upsertEntityNode(graph, 'file', path.basename(filePath), {
            metadata: { path: filePath },
            now
          });
          touchedFiles.push(fileNode);
          upsertEntityEdge(graph, person.id, fileNode.id, 'sent_file', {
            note: `经由 ${channel} 发送`,
            now
          });
        }
      }
    }

    if (
      ['universal_file_pipeline', 'code_interpreter', 'export_office_document', 'write_file'].includes(
        tc.name
      )
    ) {
      const outputPath = String(args.outputPath || args.path || '').trim();
      if (outputPath && path.isAbsolute(outputPath)) {
        const fileNode = upsertEntityNode(graph, 'file', path.basename(outputPath), {
          metadata: { path: outputPath },
          now
        });
        touchedFiles.push(fileNode);
        mutated = true;
      }
    }
  }

  for (const art of params.artifacts || []) {
    if (art && path.isAbsolute(art)) {
      const fileNode = upsertEntityNode(graph, 'file', path.basename(art), {
        metadata: { path: art },
        now
      });
      touchedFiles.push(fileNode);
      mutated = true;
    }
  }

  // Link produced files to people involved in this turn or explicitly mentioned in prompt
  if (touchedFiles.length > 0) {
    let people = touchedPeople;
    if (people.length === 0) {
      const hint = extractMentionedPersonHint(params.prompt);
      if (hint) {
        const existingPerson = graph.nodes.find(
          (n) =>
            n.kind === 'person' &&
            (n.name === hint || n.aliases.includes(hint) || n.name.includes(hint))
        );
        if (existingPerson) people = [existingPerson];
      }
    }
    for (const p of people) {
      for (const f of touchedFiles) {
        upsertEntityEdge(graph, p.id, f.id, 'produced_for', {
          note: params.prompt.slice(0, 60),
          now
        });
        mutated = true;
      }
    }
  }

  return mutated;
}

function parseContactAliasesFromMemories(memories?: MemoryItem[]): Array<{ alias: string; resolved: string; channel?: string }> {
  const out: Array<{ alias: string; resolved: string; channel?: string }> = [];
  for (const m of memories || []) {
    if (m.supersededBy || !m.content) continue;
    const match = m.content.match(/联系人称呼映射.*?[「"]([^」"]+)[」"]\s*(?:->|→)\s*[「"]([^」"]+)[」"]/);
    if (match) {
      const chMatch = m.subjectKey?.match(/^contact_alias:([^:]+):/i);
      out.push({ alias: match[1].trim(), resolved: match[2].trim(), channel: chMatch?.[1] });
    }
  }
  return out;
}

export function recallEntityGraphContext(
  graph: EntityGraphData,
  prompt: string,
  memories?: MemoryItem[]
): string {
  const text = String(prompt || '').trim();
  if (!text || graph.nodes.length === 0) return '';
  const lower = text.toLowerCase();

  // Merge live contact aliases from memories into temporary alias lookup
  const aliasLinks = parseContactAliasesFromMemories(memories);
  const extraAliasesByName = new Map<string, string[]>();
  for (const link of aliasLinks) {
    const arr = extraAliasesByName.get(normKey(link.resolved)) || [];
    arr.push(link.alias);
    extraAliasesByName.set(normKey(link.resolved), arr);
  }

  const matchedNodes = graph.nodes
    .filter((node) => {
      const terms = [node.name, ...node.aliases, ...(extraAliasesByName.get(normKey(node.name)) || [])]
        .map((t) => t.trim())
        .filter((t) => t.length >= 2);
      return terms.some((term) => lower.includes(term.toLowerCase()));
    })
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 4);

  if (matchedNodes.length === 0) return '';

  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const lines: string[] = [];

  for (const seed of matchedNodes) {
    const icon = seed.kind === 'person' ? '👤' : seed.kind === 'file' ? '📄' : '🏷️';
    const metaParts: string[] = [];
    if (seed.metadata.channel) metaParts.push(`常用渠道: ${seed.metadata.channel}`);
    if (seed.metadata.path) metaParts.push(`路径: \`${seed.metadata.path}\``);
    const aliases = Array.from(new Set([...seed.aliases, ...(extraAliasesByName.get(normKey(seed.name)) || [])]));
    if (aliases.length > 0) metaParts.push(`称呼/别名: ${aliases.join('/')}`);
    lines.push(`- ${icon} **${seed.name}**${metaParts.length ? `（${metaParts.join('，')}）` : ''}`);

    const edges = graph.edges
      .filter((e) => e.fromId === seed.id || e.toId === seed.id)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 4);

    for (const edge of edges) {
      const otherId = edge.fromId === seed.id ? edge.toId : edge.fromId;
      const other = nodeById.get(otherId);
      if (!other) continue;
      const relLabel =
        edge.relation === 'sent_file'
          ? '曾发送文件'
          : edge.relation === 'produced_for'
            ? '关联交付文件'
            : edge.relation === 'messaged'
              ? '历史联系'
              : '关联';
      const detail = other.metadata.path ? `\`${other.metadata.path}\`` : other.name;
      lines.push(`  ↳ ${relLabel}: ${detail}${edge.note ? `（${edge.note}）` : ''}`);
    }
  }

  return `\n【🕸️ 个人情境实体记忆图谱（自动关联联系人、历史发送文件与常用渠道，可直接引用无需反复询问用户）】：\n${lines.join('\n')}`;
}

const graphMemoryCache = new Map<string, EntityGraphData>();

export function loadEntityGraph(filePath: string): EntityGraphData {
  const cached = graphMemoryCache.get(filePath);
  if (cached) return cached;
  const { data } = readJsonWithBackupRecovery<EntityGraphData>(
    filePath,
    (v: any) => Boolean(v && Array.isArray(v.nodes) && Array.isArray(v.edges))
  );
  const graph = data || createEmptyEntityGraph();
  graphMemoryCache.set(filePath, graph);
  return graph;
}

export function saveEntityGraph(filePath: string, graph: EntityGraphData): void {
  graphMemoryCache.set(filePath, graph);
  try {
    writeJsonAtomicSync(filePath, graph, { backup: true, mode: 0o600 });
  } catch {}
}

export function clearEntityGraphCache(filePath?: string): void {
  if (filePath) graphMemoryCache.delete(filePath);
  else graphMemoryCache.clear();
}

export function addEntityAlias(graph: EntityGraphData, nodeId: string, alias: string): boolean {
  const clean = String(alias || '').trim();
  const node = graph.nodes.find((n) => n.id === nodeId);
  if (!node || !clean || clean === node.name) return false;
  if (!node.aliases.includes(clean)) {
    node.aliases = [...node.aliases, clean].slice(0, 12);
    node.updatedAt = Date.now();
    return true;
  }
  return false;
}

export function removeEntityNode(graph: EntityGraphData, nodeId: string): boolean {
  const before = graph.nodes.length;
  graph.nodes = graph.nodes.filter((n) => n.id !== nodeId);
  graph.edges = graph.edges.filter((e) => e.fromId !== nodeId && e.toId !== nodeId);
  return graph.nodes.length !== before;
}

export function removeEntityEdge(
  graph: EntityGraphData,
  fromId: string,
  toId: string,
  relation?: EntityRelation
): boolean {
  const before = graph.edges.length;
  graph.edges = graph.edges.filter(
    (e) => !(e.fromId === fromId && e.toId === toId && (!relation || e.relation === relation))
  );
  return graph.edges.length !== before;
}
