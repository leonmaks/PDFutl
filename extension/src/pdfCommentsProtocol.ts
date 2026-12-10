export interface PdfCommentRow {
  key: string;
  page: number;
  author: string;
  text: string;
  created: string;
  edited: string;
}

export interface PdfCommentsState {
  rows: readonly PdfCommentRow[];
  cardOpen: boolean;
  activeKey?: string;
}

export type PdfCommentsRequest =
  | { type: 'pdfutl.commentsSync'; active: boolean }
  | { type: 'pdfutl.dismissComment' }
  | { type: 'pdfutl.commentSelect'; key: string };

export type PdfCommentsMessage =
  | { type: 'pdfutl.openComments' }
  | { type: 'pdfutl.commentsReady' }
  | { type: 'pdfutl.commentsState'; state: PdfCommentsState };
