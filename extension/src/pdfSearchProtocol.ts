export interface PdfSearchDraft {
  readonly query: string;
  readonly matchCase: boolean;
  readonly wholeWord: boolean;
  readonly regex: boolean;
}

export type PdfSearchStep = 'enter' | -1 | 1;

export interface PdfTextSnippet {
  readonly before: string;
  readonly match: string;
  readonly after: string;
}

export interface PdfSearchMatch {
  readonly page?: number;
  readonly snippet?: PdfTextSnippet;
}

export interface PdfSearchState {
  readonly draft: PdfSearchDraft;
  readonly revision: number;
  readonly active: number;
  readonly status: string;
  readonly matches: readonly PdfSearchMatch[];
}

export type PdfSearchEdit = Pick<PdfSearchState, 'draft' | 'revision'>;

type Box = { x: number; y: number; width: number; height: number };
export type PdfRevealTarget = {
  type: 'pdfutl.revealTarget'; id: number; comment: boolean;
  viewport: Box; fragment: Box; travel: Box;
};

export type PdfSearchRequest =
  | { type: 'pdfutl.searchSync'; active: boolean; edit?: PdfSearchEdit }
  | ({ type: 'pdfutl.searchEdit' } & PdfSearchEdit)
  | { type: 'pdfutl.searchMove'; step: PdfSearchStep }
  | { type: 'pdfutl.searchSelect'; index: number; revision: number };

export type PdfSearchMessage =
  | PdfRevealTarget
  | { type: 'pdfutl.openSearch' }
  | { type: 'pdfutl.searchReady' }
  | { type: 'pdfutl.searchState'; state: PdfSearchState };
