import type { FileVersionGuard } from './fileReview';

/** A page selection refers to the original bytes, even across relaunches and follow-up turns. */
export interface PresentationFile {
  file: string;
  version: FileVersionGuard;
  slide?: number;
  provisional?: boolean;
  revisedFrom?: { messageId: string; file: string; slide: number };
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
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SlideContent {
  chart?: SlideChart;
  background: string;
  blocks: SlideBlock[];
  paragraphs: string[];
  notes: string;
  textOnly: boolean;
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
