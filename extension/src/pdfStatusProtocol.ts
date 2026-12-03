export const minPdfZoom = 25;
export const maxPdfZoom = 4000;

export type PdfZoomCommand =
  | { type: 'zoomPdf'; action: 'in' | 'out' | 'actualSize' | 'fitPage' }
  | { type: 'zoomPdf'; action: 'custom'; percent: number };

export type PdfStatusState = { type: 'pdfutl.status'; percent: number; page: number; pages: number };

export function clampPdfZoom(percent: number): number {
  return Math.min(maxPdfZoom, Math.max(minPdfZoom, percent));
}
