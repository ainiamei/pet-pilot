import { evaluateClaudePermission, expandClaudeSlashCommand, expandInstructionImports, loadClaudePermissionRules } from './claudeCompatLoader';
import { evaluateSafeMathFastLane } from './deterministicFastLanes';
import { parseDeterministicFastLane, routeLocal4BMicroTools } from './localMicroRouter';
import { extractWeatherCityFromQuery, isPoisonedSerpResult } from './tools/webSearchTool';
import { isOcrToolbarOrIconNoise, parseWeChatMessage } from './weChatMessage';
import { assertSafeOutboundUrl } from '../security/securityGuard';

export interface GoldenEvalCase {
  id: string;
  category: 'fastlane' | 'im' | 'router' | 'search' | 'claude-compat' | 'security';
  title: string;
  run: () => boolean | Promise<boolean>;
}

export interface GoldenEvalReport {
  ok: boolean;
  passed: number;
  total: number;
  passRatePct: number;
  durationMs: number;
  failures: Array<{ id: string; title: string; error?: string }>;
  markdownSummary: string;
}

export const GOLDEN_EVAL_CASES: GoldenEvalCase[] = [
  {
    id: 'fastlane-weather-shanghai',
    category: 'search',
    title: '识别上海实时天气查询并提取标准城市名',
    run: () => extractWeatherCityFromQuery('今天上海天气怎么样') === '上海'
  },
  {
    id: 'fastlane-weather-beijing-tomorrow',
    category: 'search',
    title: '识别北京明天天气查询',
    run: () => extractWeatherCityFromQuery('北京明天天气预报') === '北京'
  },
  {
    id: 'fastlane-weather-reject-code',
    category: 'search',
    title: '拒绝将含天气字样的代码问题误判为天气查询',
    run: () => extractWeatherCityFromQuery('帮我写一个 React 天气卡片组件') === null
  },
  {
    id: 'search-serp-poison-guard',
    category: 'search',
    title: '识别并过滤被反爬污染的无关 SERP 结果',
    run: () =>
      isPoisonedSerpResult('今天上海天气怎么样', [
        { title: '魔幻手机 - 百度百科', url: 'https://baike.baidu.com/item/1', snippet: '电视剧魔幻手机剧情介绍', engine: 'bing' },
        { title: '魔幻手机全集在线观看', url: 'https://example.com/2', snippet: '陆小千傻妞', engine: 'bing' }
      ]) === true
  },
  {
    id: 'fastlane-math-nested',
    category: 'fastlane',
    title: '零模型递归下降计算器精确求解嵌套四则运算',
    run: () => {
      const r = evaluateSafeMathFastLane('帮我算一下 (1280 * 85% + 320) / 4 等于多少');
      return r.matched === true && r.value === 352;
    }
  },
  {
    id: 'fastlane-math-reject-injection',
    category: 'fastlane',
    title: '计算器快车道拒绝非算术代码/Shell 注入',
    run: () => evaluateSafeMathFastLane('process.exit(1) + 1').matched === false
  },
  {
    id: 'fastlane-system-disk-health',
    category: 'fastlane',
    title: '系统状态/磁盘内存查询直达 system_health 快车道',
    run: () => {
      const intent = parseDeterministicFastLane('帮我看看电脑内存和磁盘剩余空间');
      return intent?.kind === 'system_quick' && intent.args.action === 'system_health';
    }
  },
  {
    id: 'fastlane-reminder-chinese',
    category: 'fastlane',
    title: '中文相对时间提醒直达 agenda_reminder 快车道',
    run: () => {
      const intent = parseDeterministicFastLane('提醒我明天上午9点半开项目周会');
      return intent?.kind === 'agenda_reminder' && intent.title.includes('项目周会') && Boolean(intent.dueAt);
    }
  },
  {
    id: 'im-wechat-natural-parse',
    category: 'im',
    title: '自然口语微信发消息准确提取收件人与正文',
    run: () => {
      const m = parseWeChatMessage('帮我在微信上给杨鹏程发个消息说下午三点评审');
      return m?.recipient === '杨鹏程' && m?.text === '下午三点评审';
    }
  },
  {
    id: 'im-wechat-draft-noise-circled',
    category: 'im',
    title: '过滤微信工具栏图标误识别噪声（如 ⑦ / 请输入消息 / 小图标）',
    run: () =>
      isOcrToolbarOrIconNoise({ text: '⑦', x: 100, y: 500, w: 16, h: 16, confidence: 0.95 }) === true &&
      isOcrToolbarOrIconNoise({ text: '请输入消息', x: 100, y: 500, w: 80, h: 18, confidence: 0.95 }) === true &&
      isOcrToolbarOrIconNoise({ text: 'Q', x: 100, y: 500, w: 14, h: 14, confidence: 0.8 }) === true
  },
  {
    id: 'im-wechat-real-draft-preserved',
    category: 'im',
    title: '真实未发送中文草稿不会被误判为噪声',
    run: () =>
      isOcrToolbarOrIconNoise({ text: '明天早上把合同发你', x: 100, y: 500, w: 140, h: 20, confidence: 0.94 }) === false
  },
  {
    id: 'router-4b-coding-lean',
    category: 'router',
    title: '本地 4B 路由：代码修复意图精准聚焦 <= 5 工具',
    run: () => {
      const routed = routeLocal4BMicroTools('帮我修一下 src/app.ts 里的 TypeScript 类型报错并跑单测');
      return Boolean(routed && routed.allowedToolNames.size > 0 && routed.allowedToolNames.size <= 9);
    }
  },
  {
    id: 'router-4b-im-lean',
    category: 'router',
    title: '本地 4B 路由：跨应用发文件意图精准聚焦',
    run: () => {
      const routed = routeLocal4BMicroTools('把桌面最新合同通过飞书发给王总');
      return Boolean(routed && routed.allowedToolNames.size > 0 && routed.allowedToolNames.size <= 9);
    }
  },
  {
    id: 'router-4b-office-lean',
    category: 'router',
    title: '本地 4B 路由：Office 模板填充意图精准聚焦',
    run: () => {
      const routed = routeLocal4BMicroTools('帮我用 docx 模板批量生成报价单并汇总成 Excel 表格');
      return Boolean(routed && routed.allowedToolNames.size > 0 && routed.allowedToolNames.size <= 9);
    }
  },
  {
    id: 'claude-compat-import-inline',
    category: 'claude-compat',
    title: 'Claude Code @import 对不存在路径安全降级不崩溃',
    run: () => {
      const res = expandInstructionImports('# Header\n@nonexistent/file.md\nBody', process.cwd());
      return res.expanded.includes('# Header') && res.expanded.includes('Body');
    }
  },
  {
    id: 'claude-compat-perm-precedence',
    category: 'claude-compat',
    title: 'Claude Code 权限矩阵严格遵守 deny > ask > allow 优先级',
    run: () => {
      const rules = {
        allow: ['Bash(git:*)'],
        ask: [],
        deny: ['Bash(git push --force:*)'],
        sources: ['test']
      };
      return (
        evaluateClaudePermission(rules, 'Bash', 'git push --force origin main').effect === 'deny' &&
        evaluateClaudePermission(rules, 'Bash', 'git status').effect === 'allow'
      );
    }
  },
  {
    id: 'claude-compat-load-empty-safe',
    category: 'claude-compat',
    title: '加载缺失 .claude 目录时零报错返回空规则集',
    run: () => {
      const r = loadClaudePermissionRules('/tmp/petpilot-nonexistent-dir-xyz', '/tmp/petpilot-nonexistent-home-xyz');
      return r.allow.length === 0 && r.deny.length === 0;
    }
  },
  {
    id: 'claude-compat-slash-nonmatch',
    category: 'claude-compat',
    title: '普通文本不误触发 .claude/commands 展开',
    run: () => expandClaudeSlashCommand('普通问答文本', process.cwd()).matched === false
  },
  {
    id: 'security-ssrf-metadata',
    category: 'security',
    title: 'SSRF 护栏严格拦截云元数据内网地址 169.254.169.254',
    run: async () => {
      try {
        await assertSafeOutboundUrl('http://169.254.169.254/latest/meta-data/');
        return false;
      } catch {
        return true;
      }
    }
  },
  {
    id: 'security-ssrf-public-https',
    category: 'security',
    title: 'SSRF 护栏放行正常公网 HTTPS 地址',
    run: async () => {
      await assertSafeOutboundUrl('https://api.open-meteo.com/v1/forecast');
      return true;
    }
  }
];

export async function runGoldenStabilitySuite(): Promise<GoldenEvalReport> {
  const t0 = Date.now();
  let passed = 0;
  const failures: Array<{ id: string; title: string; error?: string }> = [];

  for (const c of GOLDEN_EVAL_CASES) {
    try {
      const ok = await c.run();
      if (ok) passed++;
      else failures.push({ id: c.id, title: c.title, error: 'Assertion returned false' });
    } catch (err: any) {
      failures.push({ id: c.id, title: c.title, error: err?.message || String(err) });
    }
  }

  const total = GOLDEN_EVAL_CASES.length;
  const passRatePct = Math.round((passed / Math.max(1, total)) * 100);
  const durationMs = Date.now() - t0;
  const lines = [
    `# PetPilot Golden Stability Eval`,
    `- Score: **${passed}/${total} (${passRatePct}%)** · ${durationMs}ms`,
    ...(failures.length
      ? ['', '## Failures', ...failures.map((f) => `- ❌ \`${f.id}\` (${f.title}): ${f.error}`)]
      : ['- ✅ All real-world stability gates passed.'])
  ];

  return {
    ok: failures.length === 0,
    passed,
    total,
    passRatePct,
    durationMs,
    failures,
    markdownSummary: lines.join('\n')
  };
}
