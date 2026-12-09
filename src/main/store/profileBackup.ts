import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import type {
  AppSettings,
  AppSkillDefinition,
  CustomSlashWorkflow,
  MCPServerConfig,
  MemoryItem,
  PersonalEventRule,
  ProfileCard,
  ScheduledAutomation
} from '../../shared/types';
import {
  createEmptyEntityGraph,
  upsertEntityEdge,
  upsertEntityNode,
  type EntityGraphData
} from '../memory/entityGraph';

export interface PortableBackupPayload {
  exportedAt: number;
  appVersion: string;
  profileCards: ProfileCard[];
  slashWorkflows: CustomSlashWorkflow[];
  memories: MemoryItem[];
  customSkills: AppSkillDefinition[];
  eventRules: PersonalEventRule[];
  automations: ScheduledAutomation[];
  mcpServers: Array<Omit<MCPServerConfig, 'env' | 'headers'>>;
  entityGraph: EntityGraphData;
}

export interface BackupEnvelope {
  format: 'petpilot-backup-v1';
  encrypted: boolean;
  salt?: string;
  iv?: string;
  tag?: string;
  ciphertext?: string;
  payload?: PortableBackupPayload;
}

export function buildPortableBackupPayload(
  settings: AppSettings,
  entityGraph: EntityGraphData,
  appVersion = '1.0.3'
): PortableBackupPayload {
  return {
    exportedAt: Date.now(),
    appVersion,
    profileCards: settings.profileCards || [],
    slashWorkflows: settings.slashWorkflows || [],
    memories: (settings.memories || []).filter((m) => !m.supersededBy),
    customSkills: settings.customSkills || [],
    eventRules: settings.eventRules || [],
    automations: settings.automations || [],
    // Strip secrets from MCP env/headers so backup never leaks credentials
    mcpServers: (settings.mcpServers || []).map(({ env: _e, headers: _h, ...safe }) => safe),
    entityGraph: entityGraph || createEmptyEntityGraph()
  };
}

export function exportPersonalBackupBundle(params: {
  settings: AppSettings;
  entityGraph: EntityGraphData;
  passphrase?: string;
  appVersion?: string;
}): string {
  const payload = buildPortableBackupPayload(params.settings, params.entityGraph, params.appVersion);
  const pass = String(params.passphrase || '').trim();
  if (!pass) {
    const envelope: BackupEnvelope = {
      format: 'petpilot-backup-v1',
      encrypted: false,
      payload
    };
    return JSON.stringify(envelope, null, 2);
  }

  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(pass, salt, 32);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const plain = Buffer.from(JSON.stringify(payload), 'utf-8');
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();

  const envelope: BackupEnvelope = {
    format: 'petpilot-backup-v1',
    encrypted: true,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: encrypted.toString('base64')
  };
  return JSON.stringify(envelope, null, 2);
}

export function parsePersonalBackupBundle(rawJson: string, passphrase?: string): PortableBackupPayload {
  let env: BackupEnvelope;
  try {
    env = JSON.parse(rawJson);
  } catch {
    throw new Error('备份文件不是有效的 JSON 格式。');
  }
  if (!env || env.format !== 'petpilot-backup-v1') {
    throw new Error('无法识别的备份文件版本（仅支持 petpilot-backup-v1）。');
  }
  if (!env.encrypted) {
    if (!env.payload || typeof env.payload !== 'object') {
      throw new Error('备份文件缺少有效数据载荷。');
    }
    return env.payload;
  }

  const pass = String(passphrase || '').trim();
  if (!pass) {
    throw new Error('该备份包已启用 AES-256-GCM 加密，请先输入解密口令。');
  }
  if (!env.salt || !env.iv || !env.tag || !env.ciphertext) {
    throw new Error('加密备份包字段不完整，可能已损坏。');
  }

  try {
    const key = scryptSync(pass, Buffer.from(env.salt, 'base64'), 32);
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(env.ciphertext, 'base64')),
      decipher.final()
    ]);
    return JSON.parse(decrypted.toString('utf-8')) as PortableBackupPayload;
  } catch {
    throw new Error('解密失败：口令不正确或备份文件已被篡改。');
  }
}

function mergeByKey<T>(existing: T[], incoming: T[], getKey: (item: T) => string): { merged: T[]; added: number } {
  const seen = new Set(existing.map((i) => getKey(i).toLowerCase()));
  const next = [...existing];
  let added = 0;
  for (const item of incoming || []) {
    const k = getKey(item).toLowerCase();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    next.push(item);
    added++;
  }
  return { merged: next, added };
}

export function mergePersonalBackup(
  currentSettings: AppSettings,
  currentGraph: EntityGraphData,
  imported: PortableBackupPayload
): {
  settingsPatch: Partial<AppSettings>;
  mergedGraph: EntityGraphData;
  summary: {
    profileCards: number;
    slashWorkflows: number;
    memories: number;
    customSkills: number;
    entityNodes: number;
  };
} {
  const cards = mergeByKey(currentSettings.profileCards || [], imported.profileCards || [], (c) => `${c.category}:${c.label}`);
  const workflows = mergeByKey(currentSettings.slashWorkflows || [], imported.slashWorkflows || [], (w) => w.command);
  const memories = mergeByKey(currentSettings.memories || [], imported.memories || [], (m) => m.subjectKey || m.content);
  const skills = mergeByKey(currentSettings.customSkills || [], imported.customSkills || [], (s) => s.id || s.appName);
  const automations = mergeByKey(currentSettings.automations || [], imported.automations || [], (a) => a.name);

  const mergedGraph: EntityGraphData = {
    version: 1,
    nodes: [...(currentGraph?.nodes || [])],
    edges: [...(currentGraph?.edges || [])]
  };
  const beforeNodes = mergedGraph.nodes.length;
  for (const node of imported.entityGraph?.nodes || []) {
    upsertEntityNode(mergedGraph, node.kind, node.name, {
      aliases: node.aliases,
      metadata: node.metadata,
      now: node.updatedAt
    });
  }
  for (const edge of imported.entityGraph?.edges || []) {
    upsertEntityEdge(mergedGraph, edge.fromId, edge.toId, edge.relation, {
      note: edge.note,
      now: edge.updatedAt
    });
  }

  return {
    settingsPatch: {
      profileCards: cards.merged,
      slashWorkflows: workflows.merged,
      memories: memories.merged,
      customSkills: skills.merged,
      automations: automations.merged
    },
    mergedGraph,
    summary: {
      profileCards: cards.added,
      slashWorkflows: workflows.added,
      memories: memories.added,
      customSkills: skills.added,
      entityNodes: Math.max(0, mergedGraph.nodes.length - beforeNodes)
    }
  };
}
