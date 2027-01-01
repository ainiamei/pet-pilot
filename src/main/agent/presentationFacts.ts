import { measurements } from './rewriteIntegrity';

interface Fact {
  owner: string;
  metric: string;
  figure: string;
  qualifier: string;
  label: string;
}

// Prefer a full label to a word overlap. "华北预算" and "华东预算" share a
// metric, just as "华东预算" and "华东实际支出" share an owner.
export const metricAtEnd =
  /(?:成交额|销售额|营业额|销售收入|营业收入|生产成本|净利润|毛利润|总预算|采购量|毛利率|净利率|合格率|通过率|转化率|营收|收入|支出|预算|成本|利润|销量|产量|库存|订单量|交付量|交付|出货|发货|采购|生产|用户数|人数|数量|金额|经费|费用|增长率|增幅|降幅)$/u;
const increase = /增长(?!率)|上涨|增加|上升|提高|提升|上调|增幅|增至/u;
const decrease = /下降|下滑|减少|降低|下调|降幅|跌至|降至/u;
const plan = /计划|拟于|拟将|预计|预估|预测|估算|目标|打算|拟(?=交付|发货|采购|生产)/u;
const done = /已经|实际|已完成|已(?=交付|发货|采购|生产)/u;
const negative = /尚未|还未|并未|未能|没有|仍未|未(?!来)|待(?=验收|审批|交付|上线)/u;

function subject(prefix: string) {
  return prefix
    .toLowerCase()
    .replace(/[\s“”「」《》*：:]/gu, '')
    .replace(/^.*(?:演示文稿|幻灯片|pptx?|汇报如下|内容包括|原始数据|数据如下|保留|写明|注明|其中|包括)/u, '')
    .replace(
      /(?:分别|合计|总计|共计|累计|本次|区域|地区|方面|同比|环比|相较去年|达到|实现|录得|完成|的|了)/gu,
      ''
    )
    .replace(/(?<!华)(?:为|是)$/u, '')
    .replace(/营业收入|营收/gu, '收入')
    .replace(/(?:共|达|约|至|有|将|共计)$/u, '');
}

function* facts(text: string): Generator<Fact> {
  for (const { prefix, figure, limit } of measurements(text)) {
    const movement = increase.test(prefix) ? '上升' : decrease.test(prefix) ? '下降' : '';
    const direction = movement && /(?:至|到)\s*$/u.test(prefix) ? movement + '至' : movement;
    const comparison = prefix.match(/同比|环比/u)?.[0] ?? '';
    const stage = negative.test(prefix) ? '未' : plan.test(prefix) ? '计划' : done.test(prefix) ? '实际' : '';
    const key = subject(
      prefix
        .replace(increase, '')
        .replace(decrease, '')
        .replace(plan, '')
        .replace(done, '')
        .replace(negative, '')
        .replace(
          /(?:不得超过|不超过|不高于|最多|至多|上限|不低于|至少|不少于|下限|超过|高于|低于|少于|[<>≤≥=])/gu,
          ''
        )
    );
    const metric = key.match(metricAtEnd)?.[0] ?? '';
    const owner = metric ? key.slice(0, -metric.length) : key;
    const qualifier = [stage, comparison, direction, limit === '预估' ? '' : limit].join('/');
    yield { owner, metric, figure, qualifier, label: prefix.trim().slice(-32) + figure };
  }

  // A completed or pending action is a fact even without a figure. Only
  // protect explicit statements, not conditional advice or questions.
  for (const raw of text.normalize('NFKC').split(/[,;。!、\n]/u)) {
    const clause = raw
      .replace(/\s+/gu, '')
      .replace(/(验收|审批|审核)(尚未|仍未|未|已)通过$/u, '$2通过$1')
      .replace(/(验收|审批|审核)通过$/u, '已通过$1');
    const match =
      /^(.+?)(已经|已|尚未|仍未|还未|未能|未|没有|计划|预计|等待|待)(通过验收|验收|通过审批|通过审核|交付|上线|发货|签署|付款|完成)$/u.exec(
        clause
      );
    if (!match || /如果|若|假如|确认|核对|检查|是否|确保|应当|需要|必须|一旦/u.test(match[1])) continue;
    const owner = subject(match[1]);
    if (!owner) continue;
    const metric = match[3].replace(/^通过/u, '');
    const qualifier = /未|没有|待/u.test(match[2]) ? '未' : plan.test(match[2]) ? '计划' : '实际';
    yield { owner, metric, figure: '', qualifier, label: clause.slice(-32) };
  }
}

function aligned(expected: Fact, actual: Fact, title: string) {
  if (expected.qualifier !== actual.qualifier) return false;
  const label = actual.owner + actual.metric;
  // An unambiguous heading may supply a missing label. It must never
  // override a different region, team or metric stated on the line itself.
  if (expected.owner && !(actual.owner || title).includes(expected.owner)) return false;
  if (
    expected.metric &&
    !label.includes(expected.metric) &&
    (actual.metric || !title.includes(expected.metric))
  )
    return false;
  return true;
}

export function hasPresentationFact(text: string) {
  return !facts(text).next().done;
}

interface Context {
  heading?: string;
  notes?: boolean;
  verbatim?: boolean;
  sourceFigures?: ReadonlySet<string>;
}

/** Track the explicit claims in one brief. Only slide text can satisfy a
 * requirement. Notes and local rewrites must agree, but never add coverage. */
export function presentationFacts(brief: string) {
  const claims = [...facts(brief.replace(/[\p{L}\p{N}_.-]+\.pptx\b/giu, ''))];
  const required = claims.filter((item) => item.owner || item.metric);
  const figures = new Set(claims.map((item) => item.figure));
  const seen = new Set<Fact>();
  const message = (item: Fact) => '请在正文单独保留「' + item.label + '」，核对对象、指标、数值和状态。';

  function check(text: string, { heading = '', notes, verbatim, sourceFigures }: Context = {}) {
    if (!required.length) return;
    if (!verbatim && !sourceFigures) {
      // Budgets and targets alone cannot prove execution or sign-off.
      for (const clause of text.split(/[，,。；;\n]/u)) {
        if (/是否|若|如果|假如|一旦|能否|有待|如何|尚需|[?？]/u.test(clause)) continue;
        const conclusion =
          /(?:实际(?:收入|支出|交付|完成|执行)|执行进度|项目进度|执行情况).{0,12}(?:持平|一致|正常|达标|符合预期|符合计划|超出预期|低于预期|好于预期)|(?:没有|无|不存在)(?:任何)?(?:超支|结余|延期|偏差)|(?:均已|已经|全部|均)(?:达标|按期完成|如期完成)/u.exec(
            clause
          )?.[0];
        if (conclusion && !brief.includes(conclusion))
          return '缺少实际执行结果，请改为说明需要查阅哪些记录。';
      }
    }
    const title = subject(heading);
    for (const item of facts(text)) {
      const peers = required.filter((fact) =>
        item.figure ? fact.figure === item.figure : !fact.figure && fact.metric === item.metric
      );
      if (!peers.length) {
        if (!verbatim && item.figure && !figures.has(item.figure) && !sourceFigures?.has(item.figure))
          return '存在资料未提供的数量或单位，请仅使用原始数据。';
        continue;
      }
      const matches = peers.filter((fact) => aligned(fact, item, title));
      if (!matches.length) return message(peers[0]);
      if (!notes) {
        // A single mention cannot satisfy two owners with the same value.
        const best = matches.sort((a, b) => b.owner.length - a.owner.length)[0];
        for (const fact of matches)
          if (fact.owner === best.owner && fact.metric === best.metric) seen.add(fact);
      }
    }
  }

  // Only apply to generated prose. A contrast in the input does not identify
  // its cause or the system the numbers came from.
  const provided = brief.normalize('NFKC').replace(/\s/gu, '');
  function qualify(line: string) {
    if (!required.length) return line;
    const compact = line.normalize('NFKC').replace(/\s/gu, '');
    if (/可能|或许|推测|猜测|需核|待核|假设|拟从|建议|有待|核对|验证|是否|如何|如果|\?/u.test(compact))
      return line;
    const source =
      /(?:数据|数字|结果|记录|统计|结论)(?:均|主要|全部)?(?:来自|来源于|取自|出自|采集自|源自)[^,。;]+/u.exec(
        compact
      )?.[0];
    if (source && !provided.includes(source)) return '待核实来源 · ' + line;
    const cause =
      /(?:得益于|归因于|成因是|原因(?:是|在于|为)|源于|源自|缘于|取决于|依赖于?|依靠|致使|导致|引发|促成|带动|拉动|驱动|(?:增长|下降|下滑|提升|增量|贡献|差距|差异)(?:主要|均)?来自|受[^,。;]{1,24}影响|由[^,。;]{1,24}(?:带动|推动|引起|造成|驱动))[^,。;]*/u.exec(
        compact
      )?.[0];
    if (cause && !provided.includes(cause)) return '待验证假设 · ' + line;
    // A change in one measure does not establish a change in another. Keep
    // the user's data intact even if a sentence also states a new trend.
    for (const clause of compact.split(/[,。;!]/u)) {
      if (
        !clause ||
        provided.includes(clause) ||
        /跟踪|调查|分析|评估|检查|关注|若|计划|目标|预期|^需/u.test(clause)
      )
        continue;
      if (!measurements(clause).next().done) continue;
      if (
        /.{2,}(?:增长|下降|下滑|上升|回升|增加|减少|加剧|改善|提升|增强|减弱|扩大|收窄|恶化|好转|持平|走高|走低|趋稳|保持稳定)(?:显著|明显|迅速|较快|缓慢|较大|了)?$/u.test(
          clause
        )
      )
        return '待核实趋势 · ' + line;
    }
    return line;
  }

  return {
    check,
    qualify,
    missing() {
      const absent = required.find((fact) => !seen.has(fact));
      return absent && message(absent);
    }
  };
}
