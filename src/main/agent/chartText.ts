import { createHash } from 'node:crypto';

import type { ChartSource, ChartTextEdit, SlideDeck } from '../../shared/presentation';
import { presentationLines } from '../export/presentationLines';
import { ChartCorrectionIssue } from './chartCorrections';
import type { chartOutline } from './presentationTables';
import { rewriteFacts } from './rewriteIntegrity';

export interface ChartTextRevision {
  sourceId: string;
  edits: ChartTextEdit[];
  load: () => Promise<SlideDeck>;
}

type ChartDraft = ReturnType<typeof chartOutline>;

// Keep dates, units and identifiers in the template. Only unambiguous values in
// generated sentences (e.g. "成本合计 288万元") are safe to refresh in place.
const amount = /(?<![\p{L}\p{N}.,+\-])[+-]?\d+(?:\.\d+)?%?(?![\d.,%年月日季度])/gu;

function hash(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

function values(text: string) {
  return Array.from(text.matchAll(amount), (match) => match[0]);
}

function fingerprints(text: string) {
  return {
    original: hash(text),
    template: hash(text.replace(amount, '\0')),
    numbers: hash(JSON.stringify(rewriteFacts(text).filter((fact) => /\d/u.test(fact))))
  };
}

/** Repeated edits retain the original generated baseline. Undo removes the binding. */
export function revisedChartSource(source: ChartSource, deck: SlideDeck, expected: string[][]): ChartSource {
  const edits = new Map((source.textEdits ?? []).map((edit) => [edit.slide + ':' + edit.paragraph, edit]));
  for (const [i, page] of deck.slides.entries()) {
    for (const [j, before] of page.paragraphs.entries()) {
      const after = expected[i][j];
      if (before === after) continue;
      const slide = i + 1;
      const paragraph = j + 1;
      const key = slide + ':' + paragraph;
      const base = edits.get(key) ?? { slide, paragraph, ...fingerprints(before) };
      const revised = hash(after);
      if (base.original === revised) edits.delete(key);
      else edits.set(key, { ...base, revised });
    }
  }
  return { ...source, textEdits: edits.size ? [...edits.values()] : undefined };
}

// Match charts by metric and part, never by the previous page number. Summary
// and closing pages are anchored to opposite ends of the chart section.
function destination(deck: SlideDeck, slide: number, draft: ChartDraft) {
  if (slide === 1) return 1;
  const old = deck.slides[slide - 1];
  if (old?.chart) {
    const metric = old.chart.name;
    const before = deck.slides.filter((s) => s.chart?.name === metric);
    const after = draft.slides.filter((s) => s.chart?.name === metric);
    if (before.length !== after.length) return;
    return draft.slides.indexOf(after[before.indexOf(old)]) + 2;
  }
  const closing = !deck.slides.slice(slide).some((s) => s.chart);
  const index = closing ? draft.slides.length - (deck.slides.length - slide) - 1 : slide - 2;
  if (!draft.slides[index] || draft.slides[index].chart) return;
  if (closing !== !draft.slides.slice(index + 1).some((s) => s.chart)) return;
  return index + 2;
}

function merge(edit: ChartTextEdit, revised: string, fresh: string) {
  if (hash(revised) !== edit.revised) return;
  if (revised === fresh) return revised;
  const next = fingerprints(fresh);
  // A hand-edited amount or currency could contradict a linked chart even
  // when this request only changes its type. Titles are user-defined labels.
  if (edit.original === next.original && edit.paragraph === 1) return revised;
  if (edit.numbers !== fingerprints(revised).numbers) return;
  if (edit.original === next.original) return revised;
  if (edit.template !== next.template) return;
  const numbers = values(fresh);
  const before = values(revised);
  if (!numbers.length || numbers.length !== before.length) return;
  // Reordered identical values cannot be mapped safely once they diverge.
  if (before.some((value, i) => numbers[before.indexOf(value)] !== numbers[i])) return;
  let index = 0;
  const result = revised.replace(amount, () => numbers[index++]);
  return fingerprints(result).numbers === next.numbers ? result : undefined;
}

/** Resolve custom text from the pinned copy, before any file is written. */
export async function restoreChartText(revision: ChartTextRevision, draft: ChartDraft) {
  const deck = await revision.load();
  const retained: ChartTextEdit[] = [];
  for (const edit of revision.edits) {
    const conflict = new ChartCorrectionIssue(
      revision.sourceId,
      '第 ' + edit.slide + ' 页的手动修改与新图表或数据冲突。',
      '如需放弃全部手改文字，请在原指令前加「恢复自动文案，」重试。'
    );
    const source = deck.slides[edit.slide - 1];
    const revised = source?.paragraphs[edit.paragraph - 1];
    if (!source?.editing?.native || !revised || source.editing.title !== 1) throw conflict;
    const slide = destination(deck, edit.slide, draft);
    if (!slide) throw conflict;
    const page = draft.slides[slide - 2];
    const heading = edit.paragraph === 1;
    const line = edit.paragraph - 2;
    // Never guess a bullet position across hard-wrapped paragraphs. Chart
    // annotations, footers and slide numbers are not editable fields.
    if (
      !heading &&
      (source.chart ||
        (slide === 1
          ? line !== 0
          : page.bullets.some((bullet) => presentationLines(bullet).length !== 1) ||
            presentationLines(revised).length !== 1))
    )
      throw conflict;
    const fresh =
      slide === 1 ? (heading ? draft.title : draft.subtitle) : heading ? page.title : page.bullets[line];
    if (!fresh) throw conflict;
    const text = merge(edit, revised, fresh);
    if (!text) throw conflict;
    if (text === fresh) continue;
    if (slide === 1) {
      if (heading) draft.title = text;
      else draft.subtitle = text;
    } else if (heading) page.title = text;
    else page.bullets[line] = text;
    retained.push({ slide, paragraph: edit.paragraph, ...fingerprints(fresh), revised: hash(text) });
  }
  return retained;
}
