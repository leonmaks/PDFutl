import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createCapabilityToken, definePlugin, type PageRef } from '@embedpdf/core';
import { StageToken } from '@embedpdf/plugin-stage/contract/host';
import { useCapability, usePage } from '@embedpdf/react/runtime';
import { annotationKey } from '@embedpdf/react/annotation';
import { authorOf, CommentIcon, hasComment, isResolved, type CommentThread, type PdfAnnotations } from './pdfAnnotations';

type Box = { x: number; y: number; width: number; height: number };
const textBoxes = createCapabilityToken<{ read(page: PageRef): Promise<readonly Box[]> }>('pdfutl.commentTextBoxes');
export const commentPlacementPlugin = definePlugin({
  id: 'pdfutl-comment-placement', scope: 'document', token: textBoxes,
  create: context => ({ api: {
    async read(page: PageRef) {
      if (!context.allows('doc.text.select')) return [];
      const layout = await context.doc.page(page).text.layout();
      return layout.runs.map(run => run.rect);
    },
  } }),
});

function overlaps(a: Box, b: Box) {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

function selectionQuads({ root }: CommentThread) {
  if ('quadPoints' in root && root.quadPoints?.length) return root.quadPoints;
  const { x, y, width, height } = root.rect;
  return [{ upperLeft: { x, y }, upperRight: { x: x + width, y },
    lowerRight: { x: x + width, y: y + height }, lowerLeft: { x, y: y + height } }];
}

type Marker = { box: Box; roomy: boolean; flipX: boolean; flipY: boolean; tipX: number; threads: CommentThread[] };
function placeMarkers(threads: CommentThread[], runs: readonly Box[], scale: number, width: number, height: number) {
  const markers: Marker[] = [];
  const sharedEnds = new Map<string, Marker>();
  const text = runs.map(r => ({ x: r.x * scale, y: r.y * scale, width: r.width * scale, height: r.height * scale }));
  for (const thread of threads) {
    const { upperRight, lowerRight } = selectionQuads(thread).at(-1)!;
    const end = [upperRight.x, upperRight.y, lowerRight.x, lowerRight.y].join(',');
    const shared = sharedEnds.get(end);
    if (shared) { shared.threads.push(thread); continue; }

    // The speech bubble's tip is at (3, 16). Mirror around the endpoint
    // when the page edge or another annotation leaves more room on the other side.
    const corners = [
      { point: upperRight, flipY: false }, { point: lowerRight, flipY: true },
      { point: upperRight, flipY: true }, { point: lowerRight, flipY: false },
    ];
    const candidates = corners.flatMap(({ point, flipY }) => [false, true].map(flipX => {
      const box = { x: point.x * scale - (flipX ? 15 : 3), y: point.y * scale - (flipY ? 0 : 16), width: 18, height: 16 };
      const clipped = box.x < 0 || box.y < 0 || box.x + 18 > width || box.y + 16 > height;
      const crowded = markers.some(m => overlaps(m.box, box));
      const ink = text.reduce((area, r) => area +
        Math.max(0, Math.min(box.x + 18, r.x + r.width) - Math.max(box.x, r.x)) *
        Math.max(0, Math.min(box.y + 16, r.y + r.height) - Math.max(box.y, r.y)), 0);
      return { box, flipX, flipY, clipped, crowded, ink };
    }));
    candidates.sort((a, b) => Number(a.clipped) - Number(b.clipped) || Number(a.crowded) - Number(b.crowded) || a.ink - b.ink);
    const { box, flipX, flipY } = candidates[0];
    const left = Math.max(0, Math.min(box.x, width - box.width));
    const offset = box.x - left;
    const tipX = flipX ? 3 - offset : 3 + offset;
    box.x = left;
    const hit = { x: box.x - 3, y: box.y - 4, width: 24, height: 24 };
    const marker = { box, flipX, flipY, tipX, threads: [thread], roomy: !text.some(r => overlaps(hit, r)) };
    sharedEnds.set(end, marker);
    markers.push(marker);
  }
  for (const marker of markers) {
    const hit = { x: marker.box.x - 3, y: marker.box.y - 4, width: 24, height: 24 };
    marker.roomy &&= !markers.some(m => m !== marker && overlaps(hit, { x: m.box.x - 3, y: m.box.y - 4, width: 24, height: 24 }));
  }
  return markers;
}

function messageOfThread(thread: CommentThread) {
  return [thread.root, ...thread.replies].find(item => item.contents?.trim()) ?? thread.root;
}

export function PageCommentMarkers({ threads, annotations }: { threads: CommentThread[]; annotations: PdfAnnotations }) {
  const page = usePage();
  const geometry = useCapability(textBoxes);
  const stage = useCapability(StageToken);
  const number = page.ref.objectNumber;
  const items = useMemo(() => threads.filter(t => t.root.page.objectNumber === number && hasComment(t)), [threads, number]);
  const needed = items.length > 0;
  const [lines, setLines] = useState<readonly Box[]>([]);
  useEffect(() => {
    if (!needed) return;
    let live = true;
    geometry.read({ kind: 'objectNumber', objectNumber: number }).then(r => { if (live) setLines(r); }, () => { if (live) setLines([]); });
    return () => { live = false; };
  }, [number, geometry, needed]);
  const { viewScale, contentWidth, contentHeight } = page.transform;
  const markers = useMemo(() => placeMarkers(items, lines, viewScale, contentWidth, contentHeight),
    [items, lines, viewScale, contentWidth, contentHeight]);
  const [group, setGroup] = useState<{ key: string; left: number; width: number; above: boolean }>();
  const root = useRef<HTMLDivElement>(null);
  const origin = useRef<string>(undefined);
  const previousCard = useRef(false);
  useLayoutEffect(() => {
    if (previousCard.current && !annotations.card && origin.current && document.hasFocus()) {
      root.current?.querySelector<HTMLButtonElement>('[data-key="' + CSS.escape(origin.current) + '"]')?.focus({ preventScroll: true });
      origin.current = undefined;
    }
    previousCard.current = Boolean(annotations.card);
  }, [annotations.card]);
  useLayoutEffect(() => {
    if (group) root.current?.querySelector<HTMLButtonElement>('.marker-group button')?.focus({ preventScroll: true });
  }, [group]);
  const activeKey = annotations.card && 'ref' in annotations.card ? annotationKey(annotations.card.ref) : undefined;
  const active = activeKey && items.find(t => [t.root, ...t.replies].some(a => annotationKey(a.ref) === activeKey));
  if (!needed) return null;
  const open = (thread: CommentThread, key: string, keyboard: boolean) => {
    origin.current = key;
    setGroup(undefined);
    annotations.open(messageOfThread(thread), keyboard);
    if (keyboard) requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('.annotation-card-heading button')?.focus({ preventScroll: true }));
  };
  function revealFocusedMarker(button: HTMLButtonElement) {
    const view = button.closest('.preview')?.getBoundingClientRect();
    if (!view) return;
    const rect = button.getBoundingClientRect();
    const left = Math.min(0, rect.left - view.left - 4) + Math.max(0, rect.right - view.right + 4);
    const top = Math.min(0, rect.top - view.top - 4) + Math.max(0, rect.bottom - view.bottom + 4);
    if (left || top) stage.scrollBy({ left, top, behavior: 'instant' });
  }
  function toggleGroup(key: string, button: HTMLButtonElement) {
    const view = button.closest('.preview')?.getBoundingClientRect();
    if (group?.key === key || !view) { setGroup(undefined); return; }
    const rect = button.getBoundingClientRect();
    const width = Math.min(230, view.width);
    setGroup({ key, width, left: Math.max(view.left - rect.left, Math.min(0, view.right - rect.left - width)),
      above: view.bottom - rect.bottom < 132 && rect.top - view.top > view.bottom - rect.bottom });
  }
  return <div className="comment-markers" ref={root} onPointerDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}
    onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setGroup(undefined); }}>
    {active && <svg className="active-comment-fragment" aria-hidden="true">
      {selectionQuads(active).map((quad, i) => <polygon key={i} points={
        [quad.upperLeft, quad.upperRight, quad.lowerRight, quad.lowerLeft].map(point => {
          const { x, y } = page.transform.toPixels(point);
          return x + ',' + y;
        }).join(' ')} />)}
    </svg>}
    {markers.map(marker => {
      const first = marker.threads[0], key = annotationKey(first.root.ref), item = messageOfThread(first);
      const count = marker.threads.length;
      const current = Boolean(active && marker.threads.includes(active));
      const label = count > 1 ? count + ' comments' : (isResolved(first) ? 'Resolved comment · ' : 'Open comment · ') + authorOf(item) + ' · ' + (item.contents ?? '').slice(0, 100);
      return <div className="marker-slot" data-current={current || undefined} style={{ left: marker.box.x, top: marker.box.y }} key={key}>
        <button className="annotation-marker" data-resolved={marker.threads.every(isResolved) || undefined} data-key={key} data-roomy={marker.roomy} aria-current={current || undefined}
          onFocus={e => revealFocusedMarker(e.currentTarget)}
          aria-expanded={count > 1 ? group?.key === key : undefined} aria-label={label} title={count > 1 ? label : authorOf(item) + '\n' + item.contents}
          onClick={e => count === 1 ? open(first, key, e.detail === 0) : toggleGroup(key, e.currentTarget)}>
          <CommentIcon tipX={marker.tipX} flipX={marker.flipX} flipY={marker.flipY} />{count > 1 && <span>{count}</span>}
        </button>
        {group?.key === key && count > 1 && <div className="annotation-chrome marker-group" role="group" aria-label="Nearby comments"
          style={{ left: group.left, width: group.width, ...(group.above ? { bottom: 18 } : { top: 18 }) }}
          onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); setGroup(undefined);
            root.current?.querySelector<HTMLButtonElement>('[data-key="' + CSS.escape(key) + '"]')?.focus(); } }}>
          {marker.threads.map(t => { const m = messageOfThread(t); return <button key={annotationKey(t.root.ref)} aria-current={t === active || undefined} onClick={e => open(t, key, e.detail === 0)}>
            <strong>{isResolved(t) ? 'Resolved · ' : ''}{authorOf(m)}</strong> {m.contents}</button>; })}
        </div>}
      </div>;
    })}
  </div>;
}
