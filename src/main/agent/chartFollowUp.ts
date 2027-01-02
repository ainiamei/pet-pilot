import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import path from 'node:path';

import type { ChartSource, ChartWindow, SlideSeries } from '../../shared/presentation';
import type { AgentSession } from '../../shared/types';
import { readPresentation } from '../office/officeFile';
import { presentationSnapshot } from '../office/presentationFiles';
import { companionPrompt, pdfFor, singleDeck } from './presentationPdf';
import { matchesFileVersion } from '../store/fileVersionGuard';
import { chartCorrection, ChartCorrectionIssue, chartFields, refersToChart } from './chartCorrections';
import { metricNames } from './chartSelectionIntent';
import { chartWindow } from './chartWindow';
import { tableSource as answerTable } from './chatTableExport';
import { chatTableInput, type PresentationSources, type SourceRequest } from './presentationSources';
import { pageCount } from './presentationTurn';
import { chartNoteHistory } from './chartNarration';
import { assertTaskPath } from './taskPath';

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

export function rememberChart(
  materials: PresentationSources | undefined,
  messageId: string,
  pages?: number,
  design?: ChartSource['design']
): ChartSource | undefined {
  if (!materials?.singleTable || !materials.series?.length) return;
  const { chart, sheet, selection, window, locks, title, chat, revision } = materials.request;
  if (!chart) return;
  let origin = revision?.origin;
  if (revision?.refresh) {
    const version = materials.tableVersion;
    if (!version?.exists) return;
    origin = { messageId: revision.origin.messageId, version };
  }
  if (!origin) {
    if (chat) {
      origin =
        typeof chat === 'string'
          ? { messageId, role: 'user', digest: digest(chat) }
          : { messageId: chat.id, role: 'assistant', digest: digest(answerTable(chat)) };
    } else {
      const version = materials.tableVersion;
      if (!version?.exists) return;
      origin = { messageId, version };
    }
  }
  const review = materials.request.review;
  const instruction = revision
    ? revision.instruction
    : review && materials.prompt
      ? { messageId, digest: digest(materials.prompt) }
      : undefined;
  const corrections = materials.request.corrections?.history.map((item) => item.ref);
  if (corrections && materials.correctedCells?.length && materials.prompt)
    corrections.push({ messageId, digest: digest(materials.prompt), addresses: materials.correctedCells });
  return {
    origin,
    design,
    chart,
    sheet,
    selection,
    window,
    locks,
    title,
    pages,
    review,
    instruction,
    corrections,
    textEdits: materials.textEdits,
    noteEdits: materials.noteEdits ?? [],
    pageOrder: materials.pageOrder,
    tableBinding: materials.tableBinding,
    fieldHints: chartFields(materials.series)
  };
}

interface Edit {
  count?: number;
  chart?: SlideSeries['kind'];
  window?: ChartWindow | null;
  metrics?: string[];
}

/** Require a complete edit request. No file paths, unrelated actions, or values from slide prose. */
function chartEdit(prompt: string) {
  if (
    prompt.length > 300 ||
    /[?？\n\r/\\]|不要|不能|禁止|如何|怎么|能否|可不可以|发送|发给|另存|覆盖|上传|导出|筛选|排序|删除|添加|生成|提交|预测|计算/u.test(
      prompt
    )
  )
    return;
  const text = prompt
    .normalize('NFKC')
    .trim()
    .replace(/[。!]+$/u, '')
    .replace(/^(?:请你?|麻烦你?)?(?:帮我|给我)?\s*/u, '');
  const edit: Edit = {};
  for (const term of text.split(/\s*[,;]\s*/u)) {
    const pages =
      /^(?:(?:把|将)?(?:这份|整份)?(?:PPTX?|演示文稿|幻灯片)(?:的页数)?|页数)?(?:改成|改为|调整为|调整到|扩展到|缩减到|压缩到)(?:共)?(?:\d{1,3}|[一二两三四五六七八九]|[一二三]?十[一二三四五六七八九]?)页(?:含封面)?$/iu.exec(
        term.replace(/[ \t]/gu, '')
      );
    if (pages) {
      if (edit.count !== undefined) return;
      edit.count = pageCount(pages[0]);
      continue;
    }
    const type =
      /^(?:把|将)?(?:图表?|图表类型)?\s*(?:改成|换成|改用|改为|换为|换用|用)\s*(折线|曲线|柱状|柱形|饼状?)图$/u.exec(
        term
      );
    if (type) {
      if (edit.chart) return;
      edit.chart = type[1].startsWith('柱') ? 'column' : type[1].startsWith('饼') ? 'pie' : 'line';
      continue;
    }
    if (/^(?:恢复|改回|显示|展示)(?:全部|所有)(?:月份|数据|行|时间段)$/u.test(term)) {
      if (edit.window !== undefined) return;
      edit.window = null;
      continue;
    }
    const marker =
      /^(?:(?:把|将)?(?:指标|纵轴|数值列|数据系列))?(?:改成|改为|改用|换成|换用|换为)?\s*(?:(?:只|仅)(?:展示|显示|看|保留|选取|取|用))?\s*/u.exec(
        term
      )?.[0];
    if (!marker?.trim()) return;
    const tail = term.slice(marker.length);
    const window = chartWindow(tail);
    if (window) {
      if (edit.window !== undefined) return;
      edit.window = window;
      continue;
    }
    if (
      edit.metrics ||
      (!/^[「《“"]/u.test(tail) && !/指标|纵轴|数值列|系列|只看|仅看|只展示|只显示/u.test(marker))
    )
      return;
    const fields = metricNames(tail);
    if (!fields || fields.rest.trim()) return;
    edit.metrics = fields.names;
  }
  return edit;
}

// A reset only applies to a complete chart command and never alters earlier copies.
function chartCommand(prompt: string) {
  return prompt.replace(/^(?:\s*(?:恢复自动文案|移除冲突备注)\s*[,，]\s*){1,2}/u, '');
}

/** Only follow a contiguous chain of grounded replies in this chat. An
 * unrelated assistant turn, tool result, attachment or fork ends the chain. */
export function chartDelivery(session: AgentSession) {
  const reply = session.messages.at(-1);
  if (reply?.role !== 'assistant' || reply.inherited) return;
  const id = reply.chartEvidence?.messageId ?? reply.chartCorrectionFor ?? reply.slidePdf?.sourceId;
  let last = reply;
  if (id) {
    const index = session.messages.findIndex((m) => m.id === id);
    if (index < 0) return;
    last = session.messages[index];
    const digest = last.presentationFiles?.[0]?.version.digest;
    for (const item of session.messages.slice(index + 1)) {
      if (pdfFor(item, last)) continue;
      if (item.inherited || item.attachments?.length || item.artifacts?.length) return;
      if (item.role === 'user') continue;
      if (item.role !== 'assistant' || item.runStatus !== 'answered') return;
      if (item.chartCorrectionFor === id) continue;
      if (!digest || item.chartEvidence?.messageId !== id || item.chartEvidence.digest !== digest) return;
    }
  }
  if (last.runStatus !== 'completed') return;
  const deck = singleDeck(last);
  const prior = deck?.chartSource;
  if (!prior || deck.provisional) return;
  return { last, deck, prior, focus: reply.chartEvidence };
}

/** A new file version requires an explicit, self-contained request to use the saved data. */
function refreshRequest(prompt: string) {
  if (prompt.length > 160 || /[\r\n]/u.test(prompt)) return;
  let text = prompt
    .normalize('NFKC')
    .replace(/[ \t]/gu, '')
    .replace(/[。!]+$/u, '');
  const reset = /^(?:数据)?以(?:最新)?原表为准[,。]/u.test(text);
  if (reset) text = text.slice(text.search(/[,。]/u) + 1);
  const saved =
    /^(?:我(?:刚刚?|已经|又)?(?:更新|修改|改|保存)了(?:原表|表格|数据|Excel)|(?:原表|表格|数据|Excel)(?:已|已经)?(?:更新|修改|保存)了?)[,。]/iu.exec(
      text
    );
  text = text
    .slice(saved?.[0].length ?? 0)
    .replace(/^(?:请你?|麻烦你?)?(?:帮我|给我)?/u, '')
    .replace(
      /[,。](?:请)?保留(?:原来的?|原有的?)?(?:标题|备注|讲稿|格式|页序)(?:(?:、|和|与|及)(?:标题|备注|讲稿|格式|页序))*$/u,
      ''
    );
  const target =
    /(?:刚才的|上一份|上次的|这份|原来的)?(?:PPTX?|演示文稿|幻灯片|图表)(?:中的数据|的数据)?$/iu.exec(text);
  if (!target) return;
  const command = text.slice(0, target.index);
  const action = /(?:来)?(?:刷新|更新|同步|重新生成|重做)(?:一下|一版|一份|到)?$/u.exec(command);
  if (!action) return;
  const prefix = command.slice(0, action.index);
  if (!prefix && (saved || reset)) return { reset };
  const source = prefix.replace(/^(?:按照?|用|根据|基于|把|将)/u, '');
  if (source === prefix) return;
  if (
    /^(?:刚刚?(?:更新|保存|修改)的|更新后的?|修改后的?|最新的?|新版的?)?(?:原表|源表|表格|Excel|工作簿|附件|CSV|TSV)(?:中?的?数据)?$/iu.test(
      source
    ) ||
    /^(?:最新的?|更新后的?|修改后的?)数据$/u.test(source)
  )
    return { reset };
}

export function chartFollowUp(session: AgentSession, prompt: string) {
  const delivery = chartDelivery(session);
  if (!delivery) return;
  const { last, deck, prior } = delivery;
  const command = chartCommand(prompt);
  const prefix = prompt.slice(0, prompt.length - command.length);
  const resetText = prefix.includes('恢复自动文案');
  const dropNotes = prefix.includes('移除冲突备注');
  if ((resetText && !prior.textEdits?.length) || (dropNotes && prior.noteEdits?.length === 0)) return;
  const refresh = refreshRequest(command);
  const current = refresh ? undefined : chartCorrection(command);
  if (
    current &&
    prior.fieldHints &&
    !/PPT|图表|演示文稿/iu.test(prompt) &&
    !refersToChart(current, prior.fieldHints)
  )
    return;
  const edit: Edit | undefined = current || refresh ? {} : chartEdit(command);
  if (!edit) return;

  // Run file checks only inside the task's error boundary, after tool access has been checked.
  return () => {
    const { origin, chart, sheet, selection, window, title, locks } = prior;
    const message = session.messages.find((m) => m.id === origin.messageId);
    const stale = '原表已变更或找不到原始数据，请重新添加表格。';
    if (!message || message.inherited) throw Error(stale);
    if (refresh && (!('version' in origin) || !prior.tableBinding))
      throw new ChartCorrectionIssue(
        last.id,
        '这份演示文稿缺少可核对的原表关联。',
        '请添加最新的 XLSX、CSV 或 TSV 后重新制图。'
      );
    if (refresh && !refresh.reset && prior.corrections?.length)
      throw new ChartCorrectionIssue(
        last.id,
        '当前演示文稿包含对话中更正的数值，可能与最新原表冲突。',
        '如需放弃这些更正，请说「以原表为准，按最新原表刷新 PPT」。'
      );
    const instruction = prior.instruction;
    const history = (refresh ? [] : (prior.corrections ?? [])).map((ref) => {
      const turn = session.messages.find((m) => m.id === ref.messageId);
      const edit =
        turn?.role === 'user' && !turn.inherited
          ? chartCorrection(chartCommand(companionPrompt(turn.content, true) ?? turn.content))
          : undefined;
      if (!edit || edit.changes.length !== ref.addresses.length)
        throw Error('历史更正记录已变更，请重新提供数据。');
      return { edit, ref };
    });
    const verify = () => {
      for (const { ref } of history) {
        const turn = session.messages.find((m) => m.id === ref.messageId);
        if (turn?.role !== 'user' || turn.inherited || digest(turn.content) !== ref.digest)
          throw Error('历史更正记录已变更，请重新提供数据。');
      }
      if (instruction) {
        const brief = session.messages.find((m) => m.id === instruction.messageId);
        if (brief?.role !== 'user' || brief.inherited || digest(brief.content) !== instruction.digest)
          throw Error('原表或原始制图要求已变更，请重新确认指标和公式。');
      }
      assertTaskPath(session.workspaceDir, deck.file);
      if (
        'version' in origin &&
        (message.attachments?.length !== 1 || path.resolve(message.attachments[0]) !== sources.files[0])
      )
        throw Error(stale);
      const info = lstatSync(deck.file, { throwIfNoEntry: false });
      if (!info?.isFile() || info.size !== deck.version.size || !matchesFileVersion(deck.file, deck.version))
        throw Error('上一份演示文稿已移动或发生变化，请核对后再修改。');
    };
    if (edit.count !== undefined && (edit.count < 2 || edit.count > 32)) {
      throw new ChartCorrectionIssue(last.id, '图表演示文稿支持 2 到 32 页，含封面。', '请调整页数后重试。');
    }
    const sources: SourceRequest = {
      files: [],
      chart: edit.chart ?? chart,
      review: prior.review,
      chartText:
        refresh || prior.pageOrder || (prior.textEdits?.length && !resetText) || prior.noteEdits?.length !== 0
          ? {
              sourceId: last.id,
              edits: resetText ? [] : (prior.textEdits ?? []),
              notes: (contents) => chartNoteHistory(session, deck, contents),
              dropNotes,
              pageOrder: prior.pageOrder,
              load: () => readPresentation(deck.file, presentationSnapshot(session, deck))
            }
          : undefined,
      corrections: current || history.length ? { sourceId: last.id, current, history } : undefined,
      sheet,
      selection: edit.metrics ? { ...selection, metrics: edit.metrics } : selection,
      window: edit.window === null ? undefined : (edit.window ?? window),
      title,
      locks,
      localOnly: true,
      revision: { origin, instruction, resizeFrom: edit.count === undefined ? undefined : last.id, verify }
    };
    if ('version' in origin) {
      const file = message.attachments?.[0];
      if (
        message.role !== 'user' ||
        message.attachments?.length !== 1 ||
        !file ||
        !path.isAbsolute(file) ||
        !/\.(?:xlsx|csv|tsv|md|markdown)$/iu.test(file)
      )
        throw Error(stale);
      const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (!info?.isFile() || info.nlink !== 1n) throw Error(stale);
      if (prior.tableBinding && sources.revision) {
        sources.revision.tableId = last.id;
        if (refresh)
          sources.revision.refresh = {
            sourceId: last.id,
            binding: prior.tableBinding,
            expected: info,
            reset: Boolean(prior.corrections?.length)
          };
      } else if (info.size !== BigInt(origin.version.size ?? -1)) throw Error(stale);
      sources.files = [path.resolve(file)];
    } else {
      if (message.role !== origin.role) throw Error(stale);
      const input =
        message.role === 'user'
          ? chatTableInput(companionPrompt(message.content) ?? message.content)
          : undefined;
      const body = message.role === 'user' ? input?.chat : answerTable(message);
      if (typeof body !== 'string' || digest(body) !== origin.digest) throw Error(stale);
      sources.chat = message.role === 'user' ? body : message;
      sources.figures = input?.figures;
    }
    verify();
    return {
      prompt,
      current: false,
      query: undefined,
      file: undefined,
      count: edit.count ?? prior.pages,
      design: prior.design ?? 'night',
      sources
    };
  };
}
