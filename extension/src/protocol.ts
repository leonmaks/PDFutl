import type { PdfCommentsMessage, PdfCommentsRequest, PdfDocumentCommentRow, PdfThreadRequest, PdfThreadMessage } from './pdfCommentsProtocol';
import type { PdfOutlineRequest, PdfOutlineResponse } from './outlineProtocol';
import type { PdfSearchMessage, PdfSearchRequest } from './pdfSearchProtocol';
import type { PdfZoomCommand, PdfStatusState } from './pdfStatusProtocol';
import type { PdfAnnotationActivity, PdfAnnotationUndo, PdfFragment, PdfReadingPosition, SavedThreadEntry, SavedPdfCommentEdit, SavedPdfHighlight } from './pdfAnnotationActivity';

export type ViewerMessage =
  | { type: 'ready' | 'openAnotherPdf' | 'saveAnnotatedCopy' | 'requestReadingHint' }
  | { type: 'opened' }
  | { type: 'toggleFullscreen' }
  | { type: 'exitFullscreen' }
  | { type: 'toggleCleanReading' }
  | PdfThreadMessage
  | PdfCommentsMessage
  | PdfSearchMessage
  | PdfStatusState
  | { type: 'exportComments'; rows: readonly PdfDocumentCommentRow[] }
  | { type: 'annotationSaved'; id: string; activity: PdfAnnotationActivity | PdfAnnotationUndo;
      commentBatch?: { edits: readonly Omit<SavedPdfCommentEdit, 'editor'>[]; entries: readonly SavedThreadEntry[] };
      threadEntry?: SavedThreadEntry; highlights?: readonly SavedPdfHighlight[]; updatesHighlight?: true; commentEdit?: Omit<SavedPdfCommentEdit, 'editor'> }
  | { type: 'readingPosition'; position: PdfReadingPosition }
  | PdfOutlineResponse
  | { type: 'openError'; message: string }
  | { type: 'exportedPdf'; requestId: string; bytes: ArrayBuffer }
  | { type: 'exportFailed'; requestId: string; message: string };

export type PdfViewCommand =
  | { type: 'focusFind' | 'openDocumentComments' | 'toggleResolvedComments' | 'togglePageComments' | 'undoAnnotation' | 'addComment' | 'highlightSelection' }
  | { type: 'moveSearch'; direction: 1 | -1 }
  | PdfZoomCommand;

export type HostMessage =
  | { type: 'pdfutl.targetScroll'; id: number; x: number; y: number }
  | { type: 'open'; nativeThreads?: boolean; threadEntries?: readonly SavedThreadEntry[]; name: string; bytes: ArrayBuffer; user: string; highlights: readonly SavedPdfHighlight[]; commentEdits: readonly SavedPdfCommentEdit[] }
  | PdfOutlineRequest
  | { type: 'revealFragment'; fragment: PdfFragment }
  | PdfViewCommand
  | PdfThreadRequest
  | PdfCommentsRequest
  | PdfSearchRequest
  | { type: 'showReadingHint' }
  | { type: 'pdfutl.requestStatus' }
  | { type: 'pdfutl.goToPdfPage'; page: number }
  | { type: 'pdfutl.fullscreen'; active: boolean }
  | { type: 'pdfutl.cleanReading'; active: boolean }
  | { type: 'exportPdf'; requestId: string }
  | { type: 'annotationSaveResult'; id: string; showStorageHint?: boolean; deleted?: boolean; deletedCount?: number; error?: string }
  | { type: 'error'; message: string; name?: string; retryable?: boolean }
  | { type: 'saved'; name: string };
