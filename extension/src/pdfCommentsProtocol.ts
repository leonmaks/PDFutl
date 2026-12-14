import type { PdfTextSnippet } from './pdfSearchProtocol.js';

export interface PdfCommentRow {
  key: string;
  page: number;
  author: string;
  text: string;
  created: string;
  edited: string;
  resolved?: boolean;
}

export interface PdfDocumentCommentRow extends PdfCommentRow {
  threadKey: string;
  createdAt: string | null;
  editedAt: string | null;
  snippet?: PdfTextSnippet;
}

export interface PdfCommentsState {
  rows: readonly PdfDocumentCommentRow[];
  total: number;
  busy: boolean;
  exportReady: boolean;
  error?: string;
  cardOpen: boolean;
  activeKey?: string;
}

export interface PdfThreadState {
  key: string;
  selected: string;
  user: string;
  rows: (PdfCommentRow & { editable: boolean; editor?: string | null })[];
  resolved: boolean;
  canReply: boolean;
  canResolve: boolean;
  busy: boolean;
  error: string;
}
export type PdfThreadRequest =
  | { type: 'pdfutl.threadSync'; active: boolean }
  | { type: 'pdfutl.threadAction'; root: string; key: string; action: 'edit' | 'reply' | 'resolve' | 'reopen'; text: string; requestId: string };
export type PdfThreadMessage =
  | { type: 'pdfutl.openThread'; fromList: boolean }
  | { type: 'pdfutl.threadReady' }
  | { type: 'pdfutl.threadState'; state: { thread?: PdfThreadState; saved?: string } };

export type PdfCommentsRequest =
  | { type: 'pdfutl.commentsSync'; active: boolean }
  | { type: 'pdfutl.dismissComment' }
  | { type: 'pdfutl.deleteAllComments' | 'pdfutl.exportComments' }
  | { type: 'pdfutl.commentSelect'; key: string };

export type PdfCommentsMessage =
  | { type: 'pdfutl.openComments' }
  | { type: 'pdfutl.commentsReady' }
  | { type: 'pdfutl.commentsState'; state: PdfCommentsState };
