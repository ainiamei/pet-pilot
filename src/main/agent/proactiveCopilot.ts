import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { PersonalAgenda, ScheduledAutomation, TodoItem } from '../../shared/types';
import { listRecentDownloads, type RecentDownloadItem } from '../connectors/ambientContext';
import type { LocalKnowledgeBase } from '../rag/localKnowledgeBase';

export const REMOTE_FILE_MAX_BYTES = 15 * 1024 * 1024;
const ALLOWED_REMOTE_FETCH_EXT = /\.(pdf|docx?|xlsx?|pptx?|csv|tsv|txt|md|json|zip|png|jpe?g)$/i;
const SENSITIVE_FILE_RE =
  /(?:^|[/\\])(?:\.env(?:\..+)?|id_rsa|id_ed25519|credentials|secrets?|keychain|\.pem|\.key|\.p12|\.kdbx)$/i;

export const PROACTIVE_PATROL_PRESETS: Array<Omit<ScheduledAutomation, 'id'>> = [
  {
    name: '🌇 每日下班工作晚报巡检',
    prompt: '请汇总我今天的日程安排、未完成待办、未读邮件要点以及下载目录今天新增的重要文档，生成一份简洁的工作晚报。',
    intervalMinutes: 1440,
    enabled: false
  },
  {
    name: '📅 每日会前 30 分钟议程准备',
    prompt: '检查接下来 2 小时内即将开始的日历会议，如本地知识库或近期文档中有相关资料请一并列出核心要点。',
    intervalMinutes: 60,
    enabled: false
  }
];

export interface RemoteFetchResult {
  ok: boolean;
  text: string;
  file?: { fileName: string; data: Buffer; filePath: string };
}

export async function resolveRemoteFileFetch(
  rawQuery: string | undefined,
  opts?: {
    searchDirs?: string[];
    knowledgeBase?: Pick<LocalKnowledgeBase, 'search'>;
    maxBytes?: number;
  }
): Promise<RemoteFetchResult> {
  const query = (rawQuery || '').trim();
  const maxBytes = opts?.maxBytes ?? REMOTE_FILE_MAX_BYTES;
  const home = os.homedir();
  const dirs = opts?.searchDirs || [
    path.join(home, 'Downloads'),
    path.join(home, 'Desktop'),
    path.join(home, 'Documents')
  ];

  const isSafeFile = (filePath: string): boolean => {
    if (!filePath || SENSITIVE_FILE_RE.test(filePath)) return false;
    if (!ALLOWED_REMOTE_FETCH_EXT.test(filePath)) return false;
    try {
      const stat = fs.statSync(filePath);
      return stat.isFile() && stat.size > 0 && stat.size <= maxBytes;
    } catch {
      return false;
    }
  };

  const candidates: Array<{ filePath: string; fileName: string; modifiedAt: number; score: number }> = [];
  const normQuery = query.toLowerCase();
  const wantsLatest = !query || /^(?:最新|最近|刚下载|latest|recent)$/i.test(query);

  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    const recent = listRecentDownloads(dir, 40, 90 * 24 * 3600 * 1000);
    for (const item of recent) {
      if (!isSafeFile(item.filePath)) continue;
      const lowerName = item.fileName.toLowerCase();
      if (wantsLatest) {
        candidates.push({ filePath: item.filePath, fileName: item.fileName, modifiedAt: item.modifiedAt, score: 1 });
      } else if (lowerName.includes(normQuery)) {
        candidates.push({
          filePath: item.filePath,
          fileName: item.fileName,
          modifiedAt: item.modifiedAt,
          score: lowerName === normQuery ? 10 : 5
        });
      }
    }
  }

  // Fallback to semantic LocalKnowledgeBase search if no direct filename match!
  if (candidates.length === 0 && query && opts?.knowledgeBase) {
    try {
      const hits = await opts.knowledgeBase.search(query, 3);
      for (const hit of hits) {
        if (hit.sourcePath && isSafeFile(hit.sourcePath)) {
          const stat = fs.statSync(hit.sourcePath);
          candidates.push({
            filePath: hit.sourcePath,
            fileName: path.basename(hit.sourcePath),
            modifiedAt: stat.mtimeMs,
            score: 3 + hit.score
          });
        }
      }
    } catch {}
  }

  if (candidates.length === 0) {
    return {
      ok: false,
      text: query
        ? `未在本机下载/桌面/文稿目录或知识库中找到符合安全规则的「${query}」文件（仅允许回传 <=15MB 的文档/表格/压缩包/图片，且自动拦截密钥敏感文件）。`
        : '下载与桌面目录暂无可回传的近期文档。'
    };
  }

  candidates.sort((a, b) => b.score - a.score || b.modifiedAt - a.modifiedAt);
  const best = candidates[0];
  const data = await fs.promises.readFile(best.filePath);
  return {
    ok: true,
    text: `📎 已找到并回传本机文件：「${best.fileName}」（${Math.max(1, Math.round(data.length / 1024))} KB）`,
    file: { fileName: best.fileName, data, filePath: best.filePath }
  };
}

export function formatProactiveDigest(params: {
  agenda?: PersonalAgenda;
  todos?: TodoItem[];
  recentDownloads?: RecentDownloadItem[];
}): string {
  const lines: string[] = ['📋 PetPilot 主动副驾驶实时简报'];
  const events = params.agenda?.events || [];
  if (events.length > 0) {
    lines.push(`\n📅 今日日程 (${events.length} 项)：`);
    for (const ev of events.slice(0, 6)) {
      lines.push(`- ${ev.title} (${ev.start})`);
    }
  }
  const openTodos = (params.todos || []).filter((t) => !t.done);
  if (openTodos.length > 0) {
    lines.push(`\n✅ 未完成待办 (${openTodos.length} 项)：`);
    for (const todo of openTodos.slice(0, 6)) {
      lines.push(`- [${todo.priority}] ${todo.title}`);
    }
  }
  const mail = params.agenda?.mail || [];
  if (mail.length > 0) {
    lines.push(`\n✉️ 未读邮件 (${mail.length} 封)：`);
    for (const m of mail.slice(0, 5)) {
      lines.push(`- ${m.from}: ${m.subject}`);
    }
  }
  const downloads = params.recentDownloads || [];
  if (downloads.length > 0) {
    lines.push(`\n📥 最近下载文档：`);
    for (const d of downloads.slice(0, 3)) {
      lines.push(`- ${d.fileName} (${Math.max(1, Math.round(d.sizeBytes / 1024))} KB)`);
    }
  }
  if (lines.length === 1) {
    lines.push('\n当前暂无待办日程、未读邮件或新下载文档，一切清爽！');
  }
  return lines.join('\n');
}

export function buildDownloadProactiveHint(item: RecentDownloadItem): {
  icon: string;
  label: string;
  prompt: string;
} | null {
  if (!/\.(pdf|docx?|xlsx?|pptx?|zip)$/i.test(item.fileName)) return null;
  const shortName = item.fileName.length > 18 ? item.fileName.slice(0, 16) + '…' : item.fileName;
  return {
    icon: '📥',
    label: `刚下载《${shortName}》· 总结或发微信`,
    prompt: `请先快速总结我刚下载的文件「${item.filePath}」的核心要点，并询问我是否需要通过微信或飞书转发给指定联系人。`
  };
}
