import { createCapabilityToken, definePlugin, type PageRef } from '@embedpdf/core';
import type { ChangeOp, PageTextSnapshot, TextLayout } from '@embedpdf/engine-core';
import { boundaryTextOffset, buildSnippet } from '@embedpdf/engine-core/runtime';
import type { Annotation } from '@embedpdf/react/annotation';

type PageContext = { layout: TextLayout; text: PageTextSnapshot };
type Point = { x: number; y: number };
type Box = { x: number; y: number; width: number; height: number };

export const commentContext = createCapabilityToken<{
  readLayout(page: PageRef): Promise<TextLayout | undefined>;
  readPage(page: PageRef): Promise<PageContext | undefined>;
  deleteComments(ops: readonly ChangeOp[]): Promise<void>;
}>('pdfutl.commentContext');

export const commentContextPlugin = definePlugin({
  id: 'pdfutl-comment-context', scope: 'document', token: commentContext,
  create: context => {
    const readLayout = async (page: PageRef) => {
      if (context.allows('doc.text.select')) return context.doc.page(page).text.layout();
    };
    return { api: {
      readLayout,
      async readPage(page: PageRef) {
        if (!context.allows('doc.text.copy') || !context.allows('doc.text.select')) return;
        const [layout, text] = await Promise.all([readLayout(page), context.doc.page(page).text.get()]);
        if (layout) return { layout, text };
      },
      async deleteComments(ops: readonly ChangeOp[]) {
        await context.changes.stage({ label: { key: 'pdfutl.comments.deleteAll' }, ops }).result;
      },
    } };
  },
});

function contains(points: Point[], point: Point) {
  const sides = points.map((a, index) => {
    const b = points[(index + 1) % points.length];
    return (b.x - a.x) * (point.y - a.y) - (b.y - a.y) * (point.x - a.x);
  });
  return sides.every(side => side >= 0) || sides.every(side => side <= 0);
}

function intersects(a: Box, b: Box) {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

export function commentSnippet(root: Annotation, context: PageContext) {
  if (!('quadPoints' in root) || !root.quadPoints?.length) return;
  const quads = root.quadPoints.map(q => [q.upperLeft, q.upperRight, q.lowerRight, q.lowerLeft]).filter(points => {
    const [a, b, , d] = points;
    return (b.x - a.x) * (d.y - a.y) !== (b.y - a.y) * (d.x - a.x);
  });
  const { layout, text } = context;
  let first = Infinity;
  let last = -1;
  for (const run of layout.runs) {
    if (!intersects(root.rect, run.rect)) continue;
    for (let offset = 0; offset < run.glyphs.length; offset++) {
      if (run.glyphs[offset].empty) continue;
      const index = run.start + offset;
      const cell = layout.charQuad(index);
      if (!cell) continue;
      const center = { x: (cell.upperLeft.x + cell.lowerRight.x) / 2, y: (cell.upperLeft.y + cell.lowerRight.y) / 2 };
      if (!quads.some(quad => contains(quad, center))) continue;
      first = Math.min(first, index);
      last = Math.max(last, index);
    }
  }
  if (last < 0) return;
  const start = boundaryTextOffset(text, first);
  const end = boundaryTextOffset(text, last + 1);
  const snippet = buildSnippet(text.text, { start, count: end - start });
  if (snippet.match.trim()) return snippet;
}
