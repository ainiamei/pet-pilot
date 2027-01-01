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
  fieldHints?: string[];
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
  attachmentId?: string;
  revisedFrom?: {
    messageId: string;
    file: string;
    slide: number;
    slides?: number[];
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
  geometry?: 'rect' | 'ellipse' | 'chevron';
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
  kind: 'column' | 'line' | 'pie';
  name: string;
  labels: string[];
  values: number[];
  format: string;
}

export interface SlideChart extends SlideSeries {
  primary?: string;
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
  verifiedCharts?: SlideSeries[][];
  chartIssue?: string;
  chart?: SlideChart;
  background: string;
  blocks: SlideBlock[];
  paragraphs: string[];
  notes: string;
  textOnly: boolean;
  editing?: {
    title?: number;
    paragraphs: number[];
    native: boolean;
    tables: SlideTable[];
    groups: SlideGroup[];
  };
}

export interface SlideDeck {
  aspect: number;
  slides: SlideContent[];
}

export type PresentationPreview = { ok: true; deck: SlideDeck } | { ok: false; message: string };
export interface PresentationTarget {
  sessionId: string;
  messageId: string;
  file: string;
}
