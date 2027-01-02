import type { FileVersionGuard } from './fileReview';

export interface WordChange {
  /** Only a uniquely identified, single-paragraph table cell can omit its old value. */
  from?: string;
  to: string;
  all?: boolean;
  occurrence?: number;
  scope?:
    | { kind: 'paragraph'; number: number }
    | { kind: 'cell'; row: string; column: string }
    | { kind: 'label'; label: string };
}
export interface WordSource {
  file: string;
  version: FileVersionGuard;
  attachmentId?: string;
}
export interface WordQuestion {
  source: WordSource;
  changes: WordChange[];
  index: number;
  choices: string[];
  filename?: string;
}
