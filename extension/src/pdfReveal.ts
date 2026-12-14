import { useCallback, useLayoutEffect, useRef } from 'react';
import { StageToken, type StageHostCapability, type ViewportRect } from '@embedpdf/plugin-stage/contract/host';
import { useCapability } from '@embedpdf/react/runtime';
import { annotationKey, type Annotation } from '@embedpdf/react/annotation';
import type { PdfRevealTarget } from './pdfSearchProtocol';
import type { HostMessage } from './protocol';

type Destination = Parameters<StageHostCapability['pageRectToViewport']>;
export type RevealTarget = (...args: [...Destination, comment?: Annotation]) => boolean;

function includeMarker(box: ViewportRect, root: Annotation, stage: StageHostCapability, view: DOMRect) {
  const key = CSS.escape(annotationKey(root.ref));
  const icon = document.querySelector(`.annotation-marker[data-key="${key}"] svg`)?.getBoundingClientRect();
  // Pages outside the rendered range don't have a marker node yet. Reserve
  // space for either orientation of the bubble around the last text quad.
  const end = 'quadPoints' in root && root.quadPoints?.at(-1);
  const top = stage.pageToViewport(root.page, end ? end.upperRight : { x: root.rect.x + root.rect.width, y: root.rect.y });
  const bottom = stage.pageToViewport(root.page, end ? end.lowerRight :
    { x: root.rect.x + root.rect.width, y: root.rect.y + root.rect.height });
  const marker = icon?.width ? { x: icon.left - view.left, y: icon.top - view.top, width: icon.width, height: icon.height }
    : top && bottom && { x: Math.min(top.x, bottom.x) - 15, y: Math.min(top.y, bottom.y) - 16,
      width: Math.abs(top.x - bottom.x) + 30, height: Math.abs(top.y - bottom.y) + 32 };
  if (!marker) return box;
  const x = Math.min(box.x, marker.x), y = Math.min(box.y, marker.y);
  return { x, y, width: Math.max(box.x + box.width, marker.x + marker.width) - x,
    height: Math.max(box.y + box.height, marker.y + marker.height) - y };
}

export function usePdfReveal(enabled: boolean, post: (message: PdfRevealTarget) => void): RevealTarget {
  const stage = useCapability(StageToken);
  const sequence = useRef(0);
  const pending = useRef<{ id: number; apply(x: number, y: number): void }>(undefined);
  useLayoutEffect(() => {
    function receive({ data }: MessageEvent<HostMessage>) {
      if (data?.type !== 'pdfutl.targetScroll' || pending.current?.id !== data.id) return;
      const request = pending.current;
      pending.current = undefined;
      request.apply(data.x, data.y);
    }
    window.addEventListener('message', receive);
    return () => { window.removeEventListener('message', receive); pending.current = undefined; };
  }, []);

  return useCallback<RevealTarget>((page, rect, comment) => {
    pending.current = undefined;
    if (!enabled) return false;
    const surface = document.querySelector('.stage');
    const box = stage.pageRectToViewport(page, rect);
    if (!surface || !box) return false;
    const view = surface.getBoundingClientRect();
    const metrics = stage.getScrollMetrics();
    const { scrollLeft, scrollTop, scrollWidth, scrollHeight, clientWidth, clientHeight } = metrics;
    const width = view.width - (surface.querySelector('.pdf-scrollbar[data-axis="y"]')?.getBoundingClientRect().width ?? 0);
    const height = view.height - (surface.querySelector('.pdf-scrollbar[data-axis="x"]')?.getBoundingClientRect().height ?? 0);
    if (width <= 0 || height <= 0) return false;
    const id = ++sequence.current;
    pending.current = { id, apply(x, y) {
      // Ignore superseded results and manual zoom/pan while the host was calculating.
      const current = stage.pageRectToViewport(page, rect);
      if (!current || Math.abs(current.x - box.x) > 1 || Math.abs(current.y - box.y) > 1 ||
          Math.abs(current.width - box.width) > 1) return;
      if (x || y) stage.scrollBy({ left: x, top: y, behavior: 'instant' });
      stage.reveal(page, { rect, align: { x: 'keep', y: 'keep' }, behavior: 'instant' });
    } };
    post({ type: 'pdfutl.revealTarget', id, viewport: { x: view.x, y: view.y, width, height },
      fragment: comment ? includeMarker(box, comment, stage, view) : box, comment: !!comment,
      travel: { x: -scrollLeft, y: -scrollTop, width: Math.max(0, scrollWidth - clientWidth),
        height: Math.max(0, scrollHeight - clientHeight) } });
    return true;
  }, [enabled, post, stage]);
}
