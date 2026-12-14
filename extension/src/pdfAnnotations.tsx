import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Anchored, useProjectorBinding, type AnchorTarget } from '@embedpdf/react/anchored';
import {
  annotationKey, useAnnotation, useAnnotationAnchor, useAnnotationState, useCommentThreads,
  type Annotation, type AnnotationBundle, type AnnotationRef,
} from '@embedpdf/react/annotation';
import { useCapability, usePageList } from '@embedpdf/react/runtime';
import type { ChangeOp } from '@embedpdf/engine-core';
import { useHistory } from '@embedpdf/react/history';
import { SelectionMenu, useSelection } from '@embedpdf/react/selection';
import { useStage, useStageState } from '@embedpdf/react/stage';
import { formatPdfTimelineDate } from './pdfTimelineDate';
import type { PdfDocumentCommentRow } from './pdfCommentsProtocol';
import { commentContext } from './pdfCommentContext';
import { pdfCommentKey, type CommentDates, type SavedPdfCommentEdit, type SavedPdfHighlight, type SavedThreadEntry } from './pdfAnnotationActivity';
import type { ViewerMessage } from './protocol';
import type { RevealTarget } from './pdfReveal';

const colors = [
  { name: 'Yellow', value: '#ffe066' },
  { name: 'Blue', value: '#79cbff' },
  { name: 'Pink', value: '#ffa2bb' },
  { name: 'Purple', value: '#c4a4ff' },
] as const;
type Markup = Extract<Annotation, { subtype: 'highlight' }>;
type Card = { anchor: AnchorTarget; id: string } | { ref: AnnotationRef; fromList?: boolean };
type AnnotationMessage = Extract<ViewerMessage, { type: 'annotationSaved' }>;
type UndoEntry = { id: string; previousEditor?: { key: string; name?: string; dates?: CommentDates; child?: SavedThreadEntry; refKey?: string } };
export type CommentThread = ReturnType<typeof useCommentThreads>[number];
export const isResolved = (thread: Pick<CommentThread, 'review'>) => thread.review.lastChange?.state === 'completed';
const markKey = (page: number, name: string) => `${page}:${name}`;
const hasText = (item: Annotation) => Boolean(item.contents?.trim());
export const hasComment = (thread: Pick<CommentThread, 'root' | 'replies'>) => hasText(thread.root) || thread.replies.some(hasText);
export const authorOf = (item: Annotation) => item.author || item.createdBy || 'Unknown author';

export function formatCommentDate(value: string | null) {
  const time = value ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? formatPdfTimelineDate(time) : '—';
}

function isolateCardWheel(card: HTMLElement | null) {
  if (!card) return;
  const stop = (event: WheelEvent) => event.stopPropagation();
  card.addEventListener('wheel', stop, { passive: true });
  return () => card.removeEventListener('wheel', stop);
}

function saveHighlight(item: Markup): SavedPdfHighlight {
  return {
    pageObjectNumber: item.page.objectNumber, name: item.nm!, quadPoints: item.quadPoints,
    color: item.color ?? colors[0].value, opacity: item.opacity ?? 1, contents: item.contents ?? null,
    attribution: {
      author: item.author, createdAt: item.createdAt, modifiedAt: item.modifiedAt,
      userId: item.userId, createdBy: item.createdBy, modifiedBy: item.modifiedBy,
    },
  };
}

function highlightBundle(highlights: readonly SavedPdfHighlight[], pages: ReturnType<typeof usePageList>): AnnotationBundle {
  const pageMap = new Map(pages.map(page => [Number(page.ref.objectNumber), page]));
  const used = new Map<number, AnnotationBundle['pages'][number]>();
  const items = highlights.flatMap((item, baseIndex) => {
    const page = pageMap.get(item.pageObjectNumber);
    if (!page) return [];
    used.set(item.pageObjectNumber, { page: page.ref, position: page.index, size: page.size });
    const points = item.quadPoints.flatMap(quad => [quad.upperLeft, quad.upperRight, quad.lowerLeft, quad.lowerRight]);
    const xs = points.map(point => point.x);
    const ys = points.map(point => point.y);
    const x = Math.min(...xs), y = Math.min(...ys);
    const data: Markup = {
      subtype: 'highlight', page: page.ref, ref: { kind: 'baseIndex', page: page.ref, baseIndex },
      nm: item.name, contents: item.contents, quadPoints: item.quadPoints, color: item.color, opacity: item.opacity,
      rect: { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y },
      hasAppearance: false, structurePosition: null, appearanceState: null, popup: null, actions: null,
      author: null, createdAt: null, modifiedAt: null, userId: null, createdBy: null, modifiedBy: null, importedBy: null,
      richText: null, subject: null, blendMode: 'multiply', reply: null, groupId: null,
      invisible: false, hidden: false, print: true, noZoom: false, noRotate: false, noView: false,
      readOnly: false, locked: false, toggleNoView: false, lockedContents: false,
      ...item.attribution,
    };
    return [{ data, resources: {} }];
  });
  return { format: 'embedpdf/annotations', version: 1, pages: [...used.values()].sort((a, b) => a.position - b.position), items, resources: {} };
}

function stepAnnotationHistory(history: ReturnType<typeof useHistory>, direction: 'undo' | 'redo'): Promise<void> {
  return new Promise((resolve, reject) => {
    const redo = direction === 'redo';
    if (!(redo ? history.canRedo() : history.canUndo())) {
      reject(new Error('This annotation change is no longer available in the undo history.'));
      return;
    }
    const stopDone = history.onUndone(event => {
      if (event.redo !== redo) return;
      finish(event.skipped ? new Error('The PDF engine could only apply part of this annotation change.') : undefined);
    });
    const stopFailed = history.onUndoFailed(event => {
      if (event.redo === redo) finish(event.error);
    });
    function finish(error?: unknown) {
      stopDone();
      stopFailed();
      if (error) reject(error);
      else resolve();
    }
    try {
      history[direction]();
    } catch (error) {
      finish(error);
    }
  });
}

export function usePdfAnnotations(
  user: string, highlights: readonly SavedPdfHighlight[], edits: readonly SavedPdfCommentEdit[],
  unrestored: readonly SavedPdfCommentEdit[], entries: readonly SavedThreadEntry[], revealTarget: RevealTarget,
  post: (message: AnnotationMessage) => Promise<void>,
) {
  const stage = useStage();
  const pages = usePageList();
  const selection = useSelection();
  const annotation = useAnnotation();
  const context = useCapability(commentContext);
  const history = useHistory();
  const status = useAnnotationState(state => state.status);
  const allThreads = useCommentThreads();
  const [showResolved, setShowResolved] = useState(false);
  const threads = useMemo(() => showResolved ? allThreads : allThreads.filter(thread => !isResolved(thread)), [allThreads, showResolved]);
  const renderers = useMemo(() => {
    if (showResolved) return [];
    const hidden = new Set(allThreads.filter(isResolved).map(t => annotationKey(t.root.ref)));
    return [{ id: 'pdfutl-resolved', for: (item: Annotation) => hidden.has(annotationKey(item.ref)), component: () => null }];
  }, [showResolved, allThreads]);
  const savedChildren = useRef(new Map<string, SavedThreadEntry>());
  const profileMarks = useRef(new Set(highlights.map(item => markKey(item.pageObjectNumber, item.name))));
  const [lastEditors, setLastEditors] = useState(() => new Map(edits.map(edit => [pdfCommentKey(edit.ref), edit.editor])));
  const [dates, setDates] = useState(() => {
    const saved = new Map<string, CommentDates>();
    for (const mark of highlights) if (mark.commentDates) saved.set(markKey(mark.pageObjectNumber, mark.name), mark.commentDates);
    for (const edit of edits) if (edit.commentDates) saved.set(pdfCommentKey(edit.ref), edit.commentDates);
    return saved;
  });
  const dateKey = useCallback((item: Annotation) => item.nm && profileMarks.current.has(markKey(item.page.objectNumber, item.nm))
    ? markKey(item.page.objectNumber, item.nm) : pdfCommentKey(item.ref), []);
  const datesFor = useCallback((item: Annotation): CommentDates => {
    const child = savedChildren.current.get(annotationKey(item.ref))?.data;
    const saved = dates.get(dateKey(item));
    if (child && !saved) return { created: child.createdAt, edited: child.modifiedAt === child.createdAt ? null : child.modifiedAt };
    return {
      created: saved?.created ?? item.createdAt,
      edited: saved ? saved.edited : item.modifiedAt !== item.createdAt ? item.modifiedAt : null,
    };
  }, [dates, dateKey]);
  const [restoring, setRestoring] = useState(highlights.length > 0 || unrestored.length > 0 || entries.length > 0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [card, setCard] = useState<Card>();
  const draftSelection = useRef<ReturnType<typeof selection.getSnapshot>['pages']>([]);
  const lastColor = useRef<string>(colors[0].value);
  const pending = useRef<Promise<unknown> | undefined>(undefined);
  const undoEntries = useRef<UndoEntry[]>([]);
  const clearCard = useCallback(() => {
    if (!pending.current) { setCard(undefined); setError(''); }
  }, []);

  useLayoutEffect(() => {
    if (!card) return;
    function dismiss(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing ||
          event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
      if (event.target instanceof Element && event.target.closest('#pdf-page-comments')) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      clearCard();
    }
    window.addEventListener('keydown', dismiss, true);
    return () => window.removeEventListener('keydown', dismiss, true);
  }, [card, clearCard]);

  useEffect(() => {
    if (!restoring || status === 'loading' || !pages.length) return;
    if (status !== 'ready') { setRestoring(false); return; }
    const controller = new AbortController();
    const { signal } = controller;
    async function restore() {
      const imported = new Set(annotation.list().map(item => markKey(item.page.objectNumber, item.nm ?? '')));
      const bundle = highlightBundle(highlights.filter(item => !imported.has(markKey(item.pageObjectNumber, item.name))), pages);
      const roots = new Map(bundle.items.map(({ data }) => [markKey(data.page.objectNumber, data.nm!), data]));
      const items = [...bundle.items];
      const byName = new Map<string, SavedThreadEntry>();
      for (const entry of entries) {
        const root = roots.get(entry.root);
        if (!root) continue;
        const ref = { kind: 'baseIndex', page: root.page, baseIndex: items.length } as const;
        items.push({ data: { ...entry.data, page: root.page, ref, nm: entry.name, reply: { to: root.ref, type: 'reply' } }, resources: {} });
        byName.set(markKey(root.page.objectNumber, entry.name), entry);
      }
      if (items.length) {
        const result = await annotation.import({ ...bundle, items }, { attribution: 'restore', history: false, signal });
        for (const item of result.annotations) {
          const entry = item.nm && byName.get(markKey(item.page.objectNumber, item.nm));
          if (entry) savedChildren.current.set(annotationKey(item.ref), entry);
        }
      }
      for (const entry of entries) {
        if (roots.has(entry.root)) continue;
        const root = annotation.list().find(item => dateKey(item) === entry.root);
        const page = pages.find(page => page.ref.objectNumber === root?.page.objectNumber);
        if (!root || !page) continue;
        // Restore attribution from the saved PDF annotation, then link it to the
        // live root. A bundle cannot reference an existing, external annotation.
        const imported = await annotation.import({
          format: 'embedpdf/annotations', version: 1, resources: {},
          pages: [{ page: page.ref, size: page.size, position: page.index }],
          items: [{ data: { ...entry.data, nm: entry.name, reply: null }, resources: {} }],
        }, { attribution: 'restore', history: false, signal });
        const child = imported.annotations[0] ?? annotation.list().find(item => item.page.objectNumber === page.ref.objectNumber && item.nm === entry.name);
        if (!child) throw new Error('Could not restore a saved reply.');
        await annotation.update(child.ref, { subtype: 'text', reply: { to: root.ref } }, undefined, { signal });
        savedChildren.current.set(annotationKey(child.ref), entry);
      }
      for (const edit of unrestored) {
        if (signal.aborted) return;
        if (!annotation.get(edit.ref)) continue;
        if (edit.removed) await annotation.comments.delete(edit.ref, { signal });
        else await annotation.comments.setText(edit.ref, edit.contents, { signal });
      }
    }
    void restore().catch(reason => {
      if (!signal.aborted) setError(`Could not restore saved annotations. ${messageOf(reason)}`);
    }).finally(() => {
      if (signal.aborted) return;
      history.clear();
      setRestoring(false);
    });
    return () => controller.abort();
  }, [annotation, highlights, history, pages, restoring, status, unrestored, entries, dateKey]);

  function fragmentFor(item: Annotation) {
    const page = pages.find(page => page.ref.objectNumber === item.page.objectNumber);
    return page && { pageIndex: page.index, pageObjectNumber: page.ref.objectNumber, rect: item.rect };
  }

  function runChange<T>(work: () => Promise<T>): Promise<T> {
    setBusy(true);
    const operation = (pending.current?.catch(() => {}) ?? Promise.resolve()).then(work);
    pending.current = operation;
    return operation.finally(() => {
      if (pending.current !== operation) return;
      pending.current = undefined;
      setBusy(false);
    });
  }

  async function saveChange(change: Omit<AnnotationMessage, 'type' | 'id'>, previousEditor?: UndoEntry['previousEditor']) {
    const id = crypto.randomUUID();
    try {
      await post({ type: 'annotationSaved', id, ...change });
    } catch (error) {
      await stepAnnotationHistory(history, 'undo');
      throw error;
    }
    const entries = undoEntries.current;
    entries.push({ id, previousEditor });
    const limit = Math.max(1, history.getSettings().limit);
    if (entries.length > limit) entries.splice(0, entries.length - limit);
  }

  async function add(color: string, comment: string): Promise<boolean> {
    if (pending.current || restoring) return false;
    const selectedPages = (card && 'anchor' in card ? draftSelection.current : selection.getSnapshot().pages).filter(entry => entry.segments.length);
    if (!selectedPages.length) return false;
    return runChange(async () => {
      setError('');
      try {
        const draft = selectedPages.map(entry => ({
          pageObjectNumber: entry.page.objectNumber, name: crypto.randomUUID(),
          quadPoints: entry.segments.map(segment => segment.quad), color, opacity: 0.45, contents: comment || null,
        }));
        // Import the whole selection as one engine change, including selections across pages.
        const result = await annotation.import(highlightBundle(draft, pages), { attribution: 'stamp' });
        const created = result.annotations.filter((item): item is Markup => item.subtype === 'highlight');
        const first = created[0];
        const fragment = first && fragmentFor(first);
        if (!fragment) throw new Error('Could not mark the selected PDF text.');
        const marks = created.map(saveHighlight);
        await saveChange({ highlights: marks,
          activity: comment ? { kind: 'comment', comment, fragment } : { kind: 'highlight', fragment } });
        for (const mark of marks) profileMarks.current.add(markKey(mark.pageObjectNumber, mark.name));
        lastColor.current = color;
        selection.clear();
        setCard(comment ? { ref: first.ref } : undefined);
        return true;
      } catch (reason) {
        setError(messageOf(reason));
        return false;
      }
    });
  }

  async function edit(item: Annotation, comment: string): Promise<boolean> {
    const fragment = fragmentFor(annotation.comments.getThread(item.ref)?.root ?? item);
    if (!fragment || pending.current || restoring || !annotation.comments.canSetText(item.ref)) return false;
    if (item.contents === comment) return true;
    return runChange(async () => {
      setError('');
      try {
        // A standalone sticky note has no visual markup to retain. Keep geometry and replies on all other annotations.
        const removed = !comment && item.subtype === 'text' && !annotation.comments.getThread(item.ref)?.replies.length &&
          annotation.comments.canDelete(item.ref);
        if (removed) await annotation.comments.delete(item.ref);
        else await annotation.comments.setText(item.ref, comment);
        const current = annotation.get(item.ref);
        const activity = { kind: !comment ? 'commentDeleted' : hasText(item) ? 'commentEdited' : 'comment',
          comment: comment || item.contents!, fragment } as const;
        const key = dateKey(item);
        const now = new Date().toISOString();
        const commentDates = hasText(item) ? { created: datesFor(item).created, edited: now } : { created: now, edited: null };
        const refKey = annotationKey(item.ref);
        const child = savedChildren.current.get(refKey);
        const before = { key, name: lastEditors.get(key), dates: datesFor(item), child, refKey };
        if (child) {
          const threadEntry = { ...child, removed, data: { ...child.data, contents: comment, modifiedAt: now, modifiedBy: user } };
          await saveChange({ activity, threadEntry }, before);
          savedChildren.current.set(annotationKey(item.ref), threadEntry);
        } else if (current?.subtype === 'highlight' && current.nm && profileMarks.current.has(markKey(current.page.objectNumber, current.nm))) {
          await saveChange({ activity, highlights: [{ ...saveHighlight(current), commentDates }], updatesHighlight: true }, before);
        } else {
          await saveChange({ activity, commentEdit: { ref: item.ref, contents: comment, commentDates, removed: removed || undefined } }, before);
          setLastEditors(editors => new Map(editors).set(key, user));
        }
        setDates(previous => new Map(previous).set(key, commentDates));
        if (!comment) setCard(undefined);
        return true;
      } catch (reason) {
        setError(messageOf(reason));
        return false;
      }
    });
  }

  async function changeThread(root: Annotation, action: 'reply' | 'resolve' | 'reopen', text: string) {
    const fragment = fragmentFor(root);
    if (!fragment || pending.current || restoring) return false;
    return runChange(async () => {
      setError('');
      try {
        let child: Annotation | undefined;
        if (action === 'reply') {
          if (!text.trim() || !annotation.comments.canReply(root.ref)) return false;
          child = (await annotation.comments.reply(root.ref, text.trim())).annotation;
        } else {
          if (!annotation.comments.canSetStatus(root.ref)) return false;
          await annotation.comments.setStatus(root.ref, action === 'resolve' ? 'completed' : 'none');
          const ref = annotation.comments.getThread(root.ref)?.review.mine?.ref;
          child = ref ? annotation.get(ref) ?? undefined : undefined;
        }
        if (child?.subtype !== 'text') throw new Error('Could not read the new PDF annotation.');
        const entry = { root: dateKey(root), name: child.nm || crypto.randomUUID(), data: child };
        const kind = action === 'reply' ? 'commentReply' : action === 'resolve' ? 'commentResolved' : 'commentReopened';
        await saveChange({ activity: { kind, fragment, comment: text.trim() || root.contents || 'Comment' }, threadEntry: entry });
        savedChildren.current.set(annotationKey(child.ref), entry);
        if (action === 'resolve') setCard(undefined);
        return true;
      } catch (reason) { setError(messageOf(reason)); return false; }
    });
  }

  async function deleteAllComments() {
    if (pending.current || restoring) return;
    const commented = annotation.comments.listThreads().filter(hasComment);
    const count = commented.reduce((total, thread) => total + [thread.root, ...thread.replies].filter(hasText).length, 0);
    const first = commented[0]?.root;
    const fragment = first && fragmentFor(first);
    if (!fragment) return;
    return runChange(async () => {
      const removals = new Map<string, Annotation>();
      const clears: Annotation[] = [];
      const highlights: SavedPdfHighlight[] = [];
      const edits: Omit<SavedPdfCommentEdit, 'editor'>[] = [];
      const entries: SavedThreadEntry[] = [];
      const ops: ChangeOp[] = [];
      for (const { root, groupedParts, replies, review } of commented) {
        for (const item of replies) removals.set(annotationKey(item.ref), item);
        for (const ref of review.statusRefs) {
          const item = annotation.get(ref);
          if (item) removals.set(annotationKey(ref), item);
        }
        if (root.subtype === 'text' && !groupedParts.length) removals.set(annotationKey(root.ref), root);
        else if (hasText(root)) clears.push(root);
      }
      for (const item of removals.values()) {
        const child = savedChildren.current.get(annotationKey(item.ref));
        if (child) entries.push({ ...child, removed: true });
        else edits.push({ ref: item.ref, contents: '', removed: true });
        // Deleting an ancestor in the PDF also removes its replies and review states.
        if (item.reply && removals.has(annotationKey(item.reply.to))) continue;
        ops.push({ type: 'annotations.delete', ref: item.ref });
      }
      for (const item of clears) {
        if (!annotation.comments.canSetText(item.ref)) throw new Error('В документе есть защищённые комментарии.');
        ops.push({ type: 'annotations.update', ref: item.ref, patch: { contents: '' } });
        if (item.subtype === 'highlight' && item.nm && profileMarks.current.has(markKey(item.page.objectNumber, item.nm))) {
          highlights.push({ ...saveHighlight(item), contents: null });
        } else edits.push({ ref: item.ref, contents: '' });
      }
      await context.deleteComments(ops);
      await saveChange({
        activity: { kind: 'commentsDeleted', count, fragment: {
          ...fragment, rect: { ...fragment.rect, width: Math.max(1, fragment.rect.width), height: Math.max(1, fragment.rect.height) },
        } },
        commentBatch: { edits, entries }, highlights, updatesHighlight: true,
      });
      setCard(undefined);
    });
  }

  function undo(expectedId?: string) {
    if (restoring || (!pending.current && !undoEntries.current.length)) return;
    void runChange(async () => {
      const entry = undoEntries.current.at(-1);
      if (!entry || (expectedId && expectedId !== entry.id) || !history.canUndo()) return;
      setError('');
      try {
        await stepAnnotationHistory(history, 'undo');
        try {
          await post({ type: 'annotationSaved', id: crypto.randomUUID(), activity: { kind: 'undo', operationId: entry.id } });
        } catch (error) {
          await stepAnnotationHistory(history, 'redo');
          throw error;
        }
        undoEntries.current.pop();
        if (entry.previousEditor) {
          const { key, name, dates, child, refKey } = entry.previousEditor;
          if (child && refKey) savedChildren.current.set(refKey, child);
          setDates(current => {
            const previous = new Map(current);
            if (dates) previous.set(key, dates);
            else previous.delete(key);
            return previous;
          });
          setLastEditors(editors => {
            const previous = new Map(editors);
            if (name === undefined) previous.delete(key);
            else previous.set(key, name);
            return previous;
          });
        }
        setCard(undefined);
      } catch (reason) {
        setError(messageOf(reason));
      }
    });
  }

  const open = useCallback((item: Annotation, reveal = false, fromList = false) => {
    const root = annotation.comments.getThread(item.ref)?.root ?? item;
    if (!revealTarget(root.page, root.rect, root)) {
      const bounds = stage.pageRectToViewport(root.page, root.rect);
      const { width, height } = stage.getViewportSize();
      if (reveal || !bounds || bounds.x + bounds.width <= 0 || bounds.y + bounds.height <= 0 || bounds.x >= width || bounds.y >= height) {
        stage.reveal(root.page, { rect: root.rect, behavior: 'instant' });
      }
    }
    setError('');
    setCard({ ref: item.ref, fromList });
  }, [annotation, stage, revealTarget]);

  function openAt(point: { x: number; y: number }) {
    if (busy || selection.hasSelection()) return;
    const target = stage.getPageAt(point);
    if (!target) { clearCard(); return; }
    const item = annotation.getAt(target.ref, target.point);
    if (item?.subtype === 'highlight') {
      const thread = annotation.comments.getThread(item.ref);
      if (!thread || showResolved || !isResolved(thread)) { open(thread?.root ?? item); return; }
    }
    clearCard();
  }

  function startComment() {
    const anchor = selection.getAnchor();
    if (!anchor) return false;
    setError('');
    draftSelection.current = selection.getSnapshot().pages;
    setCard({ anchor, id: crypto.randomUUID() });
    return true;
  }

  return {
    user, restoring, busy, error, threads, allThreads, showResolved, renderers, card, open, changeThread, setShowResolved, deleteAllComments,
    canReply: (item: Annotation) => annotation.comments.canReply(item.ref),
    canResolve: (item: Annotation) => annotation.comments.canSetStatus(item.ref),
    openAt, startComment, edit, undo, datesFor,
    hasSelection: () => selection.hasSelection(),
    clearCard, lastColor: lastColor.current,
    add: (comment: string, color = lastColor.current) => add(color, comment),
    canAdd: !restoring && !busy && annotation.canCreate(),
    canEdit: (item: Annotation) => !restoring && annotation.comments.canSetText(item.ref),
    editor: (item: Annotation) => savedChildren.current.get(annotationKey(item.ref))?.data.modifiedBy ?? lastEditors.get(pdfCommentKey(item.ref)) ?? item.modifiedBy,
  };
}

export type PdfAnnotations = ReturnType<typeof usePdfAnnotations>;

export function documentCommentRows(threads: PdfAnnotations['threads'], datesFor: PdfAnnotations['datesFor']): PdfDocumentCommentRow[] {
  return threads.flatMap(thread => [thread.root, ...thread.replies].filter(hasText).map(item => {
    const dates = datesFor(item);
    return { key: annotationKey(item.ref), threadKey: annotationKey(thread.root.ref), resolved: isResolved(thread),
      page: thread.pageIndex + 1, author: authorOf(item), text: item.contents!, createdAt: dates.created, editedAt: dates.edited,
      created: formatCommentDate(dates.created), edited: formatCommentDate(dates.edited) };
  }));
}

function messageOf(reason: unknown): string {
  return reason && typeof reason === 'object' && 'message' in reason ? String(reason.message) : String(reason);
}

export function CommentIcon({ add = false, flipX = false, flipY = false, tipX = 3 }: { add?: boolean; flipX?: boolean; flipY?: boolean; tipX?: number }) {
  return <svg viewBox="0 0 18 16" width="18" height="16" aria-hidden="true" style={{ transform: "scale(" + (flipX ? -1 : 1) + "," + (flipY ? -1 : 1) + ")" }}>
    <path d={`M3 1h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H7L${tipX} 16 3 13a2 2 0 0 1-2-2V3a2 2 0 0 1 2-2Z`}
      fill="var(--pdf-comment-blue, #007acc)" stroke="white" strokeWidth=".8" />
    <path d={add ? 'M6 7h6M9 4v6' : 'M5 5h8M5 8h6'} stroke="white" strokeWidth="1.5" />
  </svg>;
}

function CommentCard({ thread, selected, anchor, annotations }: { selected?: Annotation; thread?: CommentThread; anchor?: AnchorTarget | null; annotations: PdfAnnotations }) {
  const item = selected ?? thread?.root;
  const itemAnchor = useAnnotationAnchor(thread?.root.ref ?? null);
  const { projector } = useProjectorBinding();
  const target = itemAnchor ?? anchor ?? null;
  const box = target && projector.toScreen(target.page, target.bounds);
  const view = projector.view();
  const width = view && Math.min(300, view.width - 16);
  const fitsBeside = box && view && width &&
    Math.max(box.x - view.x, view.x + view.width - box.x - box.width) >= width + 16;
  const [draft, setDraft] = useState<string | null>(() => thread && hasComment(thread) ? null : '');
  const author = item ? authorOf(item) : annotations.user;
  const editor = item && annotations.editor(item);
  const existing = item?.contents?.trim();

  async function save(event: FormEvent) {
    event.preventDefault();
    const comment = draft?.trim();
    if (!comment) return;
    if (item ? await annotations.edit(item, comment) : await annotations.add(comment)) setDraft(null);
  }

  return <Anchored anchor={target} placement={fitsBeside ? 'right' : 'bottom'}>
    <section ref={isolateCardWheel} className="annotation-chrome annotation-card" aria-label="Comment card">
      <div className="annotation-card-heading">
        <strong>{author}</strong>
        <button type="button" className="annotation-badge" aria-label="Close comment card" onClick={annotations.clearCard}>×</button>
      </div>
      {editor && editor !== author && <span className="muted">Edited by {editor}</span>}
      {item && existing && <div className="muted annotation-dates">
        <span>created: {formatCommentDate(annotations.datesFor(item).created)}</span>
        <span>edited: {formatCommentDate(annotations.datesFor(item).edited)}</span>
      </div>}
      {draft === null ? <>
        {existing && <p className="annotation-comment-text">{item?.contents}</p>}
        {thread && [thread.root, ...thread.replies].filter(reply => reply !== item && hasText(reply)).map(reply => <div key={annotationKey(reply.ref)}>
          <button onClick={() => annotations.open(reply)}>{authorOf(reply)}</button><p className="annotation-comment-text">{reply.contents}</p>
        </div>)}
        {item && annotations.canEdit(item) &&
          <div className="annotation-card-actions">
            <button className="comment-edit" disabled={annotations.busy} onClick={() => setDraft(item.contents ?? '')}>{existing ? 'Edit comment' : 'Add comment'}</button>
            {existing && <button className="comment-delete" aria-label="Delete comment" title="Delete comment" disabled={annotations.busy} onClick={() => void annotations.edit(item, '')}>
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><path d="M2 4h12M6 4V2h4v2M4 5l1 9h6l1-9M7 6v6m2-6v6" /></svg>
            </button>}
          </div>}
      </> : <form onSubmit={event => void save(event)}>
        <textarea aria-label="Comment text" rows={3} value={draft} onChange={event => setDraft(event.target.value)} />
        <div className="annotation-card-actions">
          <button type="button" onClick={() => thread && hasComment(thread) ? setDraft(null) : annotations.clearCard()}>Cancel</button>
          <button type="submit" disabled={!draft.trim() || annotations.busy || (item ? !annotations.canEdit(item) : !annotations.canAdd)}>
            {existing ? 'Save comment' : 'Add comment'}
          </button>
        </div>
      </form>}
    </section>
  </Anchored>;
}

export function PageComments({ annotations, close }: { annotations: PdfAnnotations; close: () => void }) {
  const pageIndex = useStageState(state => state.currentPageIndex);
  const closeButton = useRef<HTMLButtonElement>(null);
  const threads = annotations.threads.filter(thread => thread.pageIndex === pageIndex && hasComment(thread));

  useLayoutEffect(() => closeButton.current?.focus({ preventScroll: true }), []);

  return <section id="pdf-page-comments" className="annotation-chrome page-comments-panel" aria-label="Comments on current page"
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    }}>
    <div className="annotation-card-heading">
      <strong>Comments · Page {pageIndex + 1}</strong>
      <button ref={closeButton} className="annotation-badge" aria-label="Close page comments" onClick={close}>×</button>
    </div>
    {threads.length ? <ol className="page-comments-list" aria-label="Page comments">
      {threads.map(thread => <li key={annotationKey(thread.root.ref)}>
        <button className="page-comment-item" onClick={() => { close(); annotations.open(thread.root, true); }}>
          {[thread.root, ...thread.replies].filter(hasText).map(item => <span className="page-comment-message" key={annotationKey(item.ref)}>
            <strong>{authorOf(item)}</strong>
            <span className="annotation-comment-text">{item.contents}</span>
          </span>)}
        </button>
      </li>)}
    </ol> : <p className="page-comments-empty muted">No comments on this page.</p>}
  </section>;
}

export function PdfAnnotationOverlay({ annotations, nativeThreads }: { annotations: PdfAnnotations; nativeThreads: boolean }) {
  const { card } = annotations;
  const selectedKey = card && 'ref' in card ? annotationKey(card.ref) : undefined;
  const thread = selectedKey && annotations.threads.find(view => annotationKey(view.root.ref) === selectedKey ||
    view.replies.some(reply => annotationKey(reply.ref) === selectedKey));
  const selected = thread ? [thread.root, ...thread.replies].find(item => annotationKey(item.ref) === selectedKey) : undefined;
  return <>
    {(!card || (nativeThreads && 'ref' in card)) && annotations.canAdd && <SelectionMenu>
      <div className="annotation-chrome annotation-palette" role="toolbar" aria-label="Highlight palette">
        {colors.map(color => <button key={color.name} className="annotation-swatch" aria-label={`Highlight ${color.name.toLowerCase()}`}
          title={color.name} aria-pressed={annotations.lastColor === color.value} onClick={() => void annotations.add('', color.value)}>
          <span style={{ background: color.value }}>{annotations.lastColor === color.value ? '✓' : ''}</span>
        </button>)}
        <button className="annotation-badge" aria-label="Comment on selection" title="Add comment"
          onClick={annotations.startComment}><CommentIcon add /></button>
      </div>
    </SelectionMenu>}
    {thread ? !nativeThreads && <CommentCard key={selectedKey} selected={selected} thread={thread} annotations={annotations} /> :
      !nativeThreads && card && 'anchor' in card ? <CommentCard anchor={card.anchor} annotations={annotations} /> : null}
  </>;
}
