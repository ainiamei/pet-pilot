import type { FileVersionGuard } from './fileReview';

export type PresentationDesign = 'night' | 'minimal' | 'guide' | 'report';

export interface ChartSelection {
  range?: string;
  category?: string;
  metrics?: string[];
}

export interface ChartWindow {
  direction: 'first' | 'last';
  count: number;
  unit: 'rows' | 'months';
}

export interface MetricCalculation {
  name: string;
  left: string;
  right: string;
  operator: '+' | '-' | '÷';
}

export interface ChartReview {
  total: boolean;
  actions: boolean;
  requested?: string;
  calculations?: MetricCalculation[];
  totals?: string[];
  overall?: string[];
  invalidCalculation?: boolean;
}

/** A read-only answer points to the existing delivery and its one-based source pages. */
export interface ChartEvidence {
  messageId: string;
  digest: string;
  pages: number[];
  metric?: string;
  category?: string;
  attachment?: { fields: string[]; page?: number; pending?: string; match?: ChartMatch };
  /** Only coordinates and routing fingerprints persist. Re-read values from the pinned deck. */
  table?: {
    matches: SlideTableMatch[];
    /** The file was verified, but its data did not support this calculation. */
    blocked?: boolean;
    scope?: { page?: number; number?: number; rows?: string[] };
    pending?: { requestId: string; binding: string };
  };
}

export interface SlideTableMatch {
  page: number;
  table: number;
  range: string;
}

/** Zero-based indices in the selected page's verified chart series. */
export interface ChartMatch {
  chart: number;
  series: number;
  rows: number[];
}

export interface ChartCorrectionRef {
  messageId: string;
  digest: string;
  addresses: string[];
}

/** One-based locations in a verified revision. Store fingerprints, never a copy of slide text. */
export interface ChartTextEdit {
  slide: number;
  paragraph: number;
  original: string;
  template: string;
  numbers: string;
  revised: string;
}

/** The actual text stays in the pinned PPTX. Entries for one page are in
 * speaker-notes order, newest first, before the automatic source references. */
export interface ChartNoteEdit {
  slide: number;
  digest: string;
  kind: 'literal' | 'script';
}

/** Keep the input identity, never a second copy of a private table or a path from model text. */
export interface ChartSource {
  design?: PresentationDesign;
  origin:
    | { messageId: string; version: FileVersionGuard }
    | { messageId: string; digest: string; role: 'user' | 'assistant' };
  chart: SlideSeries['kind'] | 'auto';
  review?: ChartReview;
  instruction?: { messageId: string; digest: string };
  corrections?: ChartCorrectionRef[];
  textEdits?: ChartTextEdit[];
  noteEdits?: ChartNoteEdit[];
  /** Original one-based chart deck pages, in the user's current order. */
  pageOrder?: number[];
  fieldHints?: string[];
  /** Fingerprints of the selected schema and ordered category keys, without cell contents. */
  tableBinding?: { schema: string; keys: string; rows: number };
  sheet?: string;
  selection?: ChartSelection;
  window?: ChartWindow;
  pages?: number;
  locks: string[];
  title?: string;
}

/** A page selection refers to the original bytes, even across relaunches and follow-up turns. */
export interface PresentationFile {
  file: string;
  version: FileVersionGuard;
  slide?: number;
  provisional?: boolean;
  chartSource?: ChartSource;
  tableHints?: string[];
  attachmentId?: string;
  revisedFrom?: {
    messageId: string;
    file: string;
    slide: number;
    slides?: number[];
    /** Previous one-based page at each position in this revision. */
    pageOrder?: number[];
    design?: PresentationDesign;
  };
}

/** Only an immediately following user reply can resolve this selection. */
export interface PresentationQuestion {
  requestId: string;
  binding: string;
  choices: string[];
}

export interface SlideBlock {
  geometry?: 'rect' | 'ellipse' | 'chevron' | 'roundRect';
  /** Display-only DrawingML metadata for file previews. No external resources. */
  picture?: { url: string; alt: string; crop?: { x: number; y: number; width: number; height: number } };
  rotation?: number;
  padding?: number[];
  clipText?: boolean;
  border?: { color: string; width: number };
  italic?: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  background?: string;
  text: string;
  size: number;
  color: string;
  bold: boolean;
  align: 'left' | 'center' | 'right';
  vertical: 'start' | 'center' | 'end';
}

export interface SlideSeries {
  primary?: string;
  kind: 'column' | 'line' | 'pie';
  name: string;
  labels: string[];
  values: number[];
  format: string;
}

export interface SlideChart extends SlideSeries {
  beforeBlock?: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Every member of a merged rectangle points to the same one-based top-left cell. */
export interface SlideMerge {
  row: number;
  column: number;
  rows: number;
  columns: number;
}

/** One-based paragraph positions refer to DrawingML order on this slide only. */
export interface SlideCell {
  paragraphs: number[];
  editable: boolean;
  merge?: SlideMerge;
}
export interface SlideTable {
  rows: SlideCell[][];
  available: boolean;
  invalidMerge?: boolean;
}
export interface SlideGroup {
  name: string;
  paragraphs: number[];
}

export interface SlideContent {
  numbering?: { index: number; segments: string[] }[];
  verifiedCharts?: SlideSeries[][];
  chartIssue?: string;
  chart?: SlideChart;
  background: string;
  blocks: SlideBlock[];
  table?: string[][];
  tablePart?: string;
  paragraphs: string[];
  notes: string;
  textOnly: boolean;
  editing?: {
    title?: number;
    paragraphs: number[];
    native: boolean;
    cover?: boolean;
    tables: SlideTable[];
    groups: SlideGroup[];
  };
}

export interface SlideDeck {
  aspect: number;
  slides: SlideContent[];
}

/** Compare each page with its own source, not the one that previously
 * occupied the destination. Only the generated folio changes its text. */
export function matchesSlideOrder(deck: SlideDeck, copy: SlideDeck, order: readonly number[]) {
  if (
    !Array.isArray(order) ||
    order.length !== deck.slides.length ||
    copy.slides.length !== order.length ||
    new Set(order).size !== order.length ||
    copy.aspect !== deck.aspect
  )
    return false;
  return copy.slides.every((slide, i) => {
    const n = order[i];
    const original = deck.slides[n - 1];
    if (!Number.isInteger(n) || !original) return false;
    const paragraphs = [...original.paragraphs];
    for (const { index, segments } of original.numbering ?? [])
      paragraphs[index] = segments.join(String(i + 1));
    const label = String(n).padStart(2, '0');
    if (
      original.editing?.native &&
      paragraphs.at(-1) === label &&
      original.blocks.some((b) => b.x > 0.85 && b.y > 0.89 && b.text === label)
    )
      paragraphs[paragraphs.length - 1] = String(i + 1).padStart(2, '0');
    return (
      slide.notes === original.notes &&
      slide.tablePart === original.tablePart &&
      slide.background === original.background &&
      JSON.stringify(slide.numbering) === JSON.stringify(original.numbering) &&
      JSON.stringify(slide.chart) === JSON.stringify(original.chart) &&
      JSON.stringify(slide.editing) === JSON.stringify(original.editing) &&
      JSON.stringify(slide.paragraphs) === JSON.stringify(paragraphs)
    );
  });
}

export type PresentationPreview = { ok: true; deck: SlideDeck } | { ok: false; message: string };
export interface PresentationTarget {
  sessionId: string;
  messageId: string;
  file: string;
}
