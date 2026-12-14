import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { localEngine } from '@embedpdf/engine';
import { deletedAnnotationsOf } from '@embedpdf/engine-core/runtime';
import { StageToken, ZoomMode, type StageViewState } from '@embedpdf/plugin-stage/contract/host';
import { DocumentGate, Viewer, useCapability, useDocumentId, useDocuments, usePageList, type InitialDocument } from '@embedpdf/react/runtime';
import { Scrollbar, Stage, stagePlugin, useStage } from '@embedpdf/react/stage';
import { RenderLayer, renderPlugin } from '@embedpdf/react/render';
import { SearchLayer, searchPlugin } from '@embedpdf/react/search';
import { SelectionClipboard, SelectionLayer, selectionPlugin } from '@embedpdf/react/selection';
import { annotationKey, AnnotationLayer, annotationPlugin } from '@embedpdf/react/annotation';
import { historyPlugin } from '@embedpdf/react/history';
import { interactionPlugin } from '@embedpdf/react/interaction';
import { outlinePlugin, useOutline } from '@embedpdf/react/outline';
import type { PdfBookmark } from './outlineProtocol';
import type { PdfFragment, PdfReadingPosition, SavedPdfCommentEdit, SavedThreadEntry, SavedPdfHighlight } from './pdfAnnotationActivity';
import type { HostMessage, ViewerMessage } from './protocol';
import type { PdfSearchMessage } from './pdfSearchProtocol';
import { clampPdfZoom, type PdfStatusState } from './pdfStatusProtocol';
import { PdfSearch, type PdfSearchHandle } from './pdfSearch';
import { usePdfReveal } from './pdfReveal';
import { usePdfThreadWindow } from './pdfThreadWindow';
import { documentCommentRows, hasComment, PageComments, PdfAnnotationOverlay, usePdfAnnotations } from './pdfAnnotations';
import { PageCommentMarkers } from './pdfCommentMarkers';
import { commentContext, commentContextPlugin, commentSnippet } from './pdfCommentContext';
import type { PdfTextSnippet } from './pdfSearchProtocol';
import './viewer.css';

type SavedPdfView = Pick<StageViewState, 'pageIndex' | 'anchor' | 'zoom'> & { version: 1; user?: string };

declare function acquireVsCodeApi(): {
  postMessage(message: ViewerMessage): void;
  getState(): unknown;
  setState(state: SavedPdfView): void;
};
const bridge = acquireVsCodeApi();
const mount = document.getElementById('app')!;
const plugins = [
  stagePlugin({ minZoom: 0.25, maxZoom: 40 }),
  renderPlugin(),
  interactionPlugin(),
  selectionPlugin(),
  searchPlugin({ reveal: { behavior: 'instant' } }),
  annotationPlugin(),
  historyPlugin(),
  commentContextPlugin,
  outlinePlugin(),
];

async function localAsset(url: string): Promise<Response> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not load a PDF engine asset (${response.status}).`);
  return response;
}

async function createPdfEngine() {
  const [workerSource, wasm] = await Promise.all([
    localAsset(mount.dataset.worker!).then(response => response.text()),
    localAsset(mount.dataset.wasm!).then(response => response.arrayBuffer()),
  ]);
  return localEngine({
    wasmBinary: wasm,
    encoderWorker: false,
    defaultFallbackFonts: false,
    worker: () => {
      const url = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
      const worker = new Worker(url, { type: 'module', name: 'pdfutl-pdfium' });
      URL.revokeObjectURL(url);
      return worker;
    },
  });
}

async function restoreOtherEditors(
  engine: Awaited<ReturnType<typeof createPdfEngine>>, source: ArrayBuffer, user: string,
  edits: readonly SavedPdfCommentEdit[],
) {
  const byEditor = new Map<string, SavedPdfCommentEdit[]>();
  for (const edit of edits) {
    if (edit.editor === user) continue;
    const group = byEditor.get(edit.editor) ?? [];
    group.push(edit);
    byEditor.set(edit.editor, group);
  }

  let bytes = source;
  const restored = new Set<SavedPdfCommentEdit>();
  const removed = new Set<string>();
  for (const [editor, group] of byEditor) {
    // Reapply edits of PDF-native notes as their recorded editor, in a local working copy.
    try {
      const document = await engine.open({ kind: 'bytes', bytes: bytes.slice(0) },
        { identity: { userId: editor, displayName: editor } });
      try {
        const deleted = new Set<string>();
        for (const edit of group) {
          const key = annotationKey(edit.ref);
          if (removed.has(key) || deleted.has(key)) continue;
          const annotations = document.page(edit.ref.page).annotations;
          if (edit.removed) {
            const result = await annotations.delete(edit.ref);
            for (const ref of deletedAnnotationsOf(result)) deleted.add(annotationKey(ref));
          }
          else await annotations.update(edit.ref, { contents: edit.contents });
        }
        bytes = Uint8Array.from(await document.download({ mode: 'incremental' })).buffer;
        for (const key of deleted) removed.add(key);
        for (const edit of group) restored.add(edit);
      } finally {
        await document.close();
      }
    } catch (reason) {
      console.warn('Could not reapply a saved PDF comment with its original attribution.', reason);
    }
  }
  return { bytes, unrestored: edits.filter(edit => !restored.has(edit)) };
}

function messageOf(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) return String(error.message);
  return String(error);
}

function readPdfView(): SavedPdfView | undefined {
  const state = bridge.getState() as SavedPdfView | null;
  if (state?.version !== 1 || !Number.isInteger(state.pageIndex) || state.pageIndex < 0) return;
  const { anchor, zoom } = state;
  if (!anchor || !Number.isInteger(anchor.pageIndex) || anchor.pageIndex < 0 ||
      !Number.isFinite(anchor.fractionX) || !Number.isFinite(anchor.fractionY)) return;
  if (!zoom || typeof zoom !== 'object') return;
  if ('mode' in zoom && Object.values(ZoomMode).includes(zoom.mode)) return state;
  if ('level' in zoom && Number.isFinite(zoom.level) && zoom.level > 0) return state;
}

function PdfViewPersistence({ user }: { user: string }) {
  const stage = useCapability(StageToken);

  useLayoutEffect(() => {
    const saved = readPdfView();
    let lastSaved = JSON.stringify(saved);
    let scheduled = false;
    let disposed = false;
    let lastPosition: PdfReadingPosition | undefined;
    let pendingPosition: PdfReadingPosition | undefined;
    let historyTimer: number | undefined;

    function publishView() {
      if (!pendingPosition) return;
      bridge.postMessage({ type: 'readingPosition', position: pendingPosition });
      pendingPosition = undefined;
    }

    const removeInitialView = stage.provideInitialView(0, () => {
      if (!saved) return null;
      const lastPage = stage.getPageCount() - 1;
      return {
        ...stage.getViewState(),
        pageIndex: Math.min(saved.pageIndex, lastPage),
        anchor: { ...saved.anchor, pageIndex: Math.min(saved.anchor.pageIndex, lastPage) },
        zoom: saved.zoom,
      };
    });

    function saveView() {
      if (scheduled) return;
      scheduled = true;
      // EmbedPDF may update the cursor and camera in separate steps of one move.
      queueMicrotask(() => {
        scheduled = false;
        if (disposed || !stage.getCurrentPage()) return;
        const { width, height } = stage.getViewportSize();
        if (width <= 0 || height <= 0) return;
        const { pageIndex, anchor, zoom } = stage.getViewState();
        const snapshot: SavedPdfView = { version: 1, pageIndex, anchor, zoom, user };
        const serialized = JSON.stringify(snapshot);
        if (serialized === lastSaved) return;
        // Code-OSS serializes each custom editor's webview state with its tab.
        bridge.setState(snapshot);
        lastSaved = serialized;
        const position = { pageIndex, anchor, zoomPercent: Math.round(stage.getZoomLevel() * 100) };
        if (lastPosition) {
          pendingPosition = position;
          window.clearTimeout(historyTimer);
          if (position.pageIndex !== lastPosition.pageIndex || position.zoomPercent !== lastPosition.zoomPercent) publishView();
          else historyTimer = window.setTimeout(publishView, 750);
        }
        lastPosition = position;
      });
    }

    const removeListeners = [
      stage.onCameraChanged(saveView), stage.onPageChanged(saveView), stage.onViewportChanged(saveView),
      stage.onSettingsChanged(({ changedKeys }) => { if (changedKeys.includes('zoom')) saveView(); }),
    ];
    return () => {
      disposed = true;
      window.clearTimeout(historyTimer);
      publishView();
      removeInitialView();
      for (const remove of removeListeners) remove();
    };
  }, [stage, user]);

  return null;
}

function usePublishOutline(bookmarks: readonly PdfBookmark[] | undefined) {
  useEffect(() => {
    if (!bookmarks) return;
    const publish = () => bridge.postMessage({ type: 'pdfutl.outline', bookmarks });
    const onMessage = (event: MessageEvent<HostMessage>) => {
      if (event.data?.type === 'pdfutl.requestOutline') publish();
    };
    window.addEventListener('message', onMessage);
    publish();
    return () => window.removeEventListener('message', onMessage);
  }, [bookmarks]);
}

const emptyOutline: readonly PdfBookmark[] = [];

function UnavailablePdfOutline() {
  usePublishOutline(emptyOutline);
  return null;
}

function PdfOutlineBridge() {
  const outline = useOutline();
  const stage = useStage();
  const [bookmarks, setBookmarks] = useState<readonly PdfBookmark[]>();
  usePublishOutline(bookmarks);

  useEffect(() => {
    const controller = new AbortController();
    void outline.ensureLoaded({ signal: controller.signal }).then(() => {
      if (controller.signal.aborted) return;
      setBookmarks(outline.list().map(item => ({
        id: item.ref.objectNumber,
        parentId: item.parent?.objectNumber ?? null,
        title: item.title,
        canNavigate: item.target?.kind === 'goto',
      })));
    }).catch(() => { if (!controller.signal.aborted) setBookmarks(emptyOutline); });

    const onMessage = (event: MessageEvent<HostMessage>) => {
      if (event.data?.type !== 'pdfutl.revealBookmark') return;
      const target = outline.get({ kind: 'objectNumber', objectNumber: event.data.id })?.target;
      if (target?.kind === 'goto') stage.goToDestination(target.destination, { behavior: 'instant' });
    };
    window.addEventListener('message', onMessage);
    return () => {
      controller.abort();
      window.removeEventListener('message', onMessage);
    };
  }, [outline, stage]);
  return null;
}

function PdfDocument({ name, user, nativeThreads, threadEntries, highlights, commentEdits, unrestored, fullscreen, cleanReading }: {
  name: string | undefined; nativeThreads: boolean; threadEntries: readonly SavedThreadEntry[]; user: string; highlights: readonly SavedPdfHighlight[];
  commentEdits: readonly SavedPdfCommentEdit[]; unrestored: readonly SavedPdfCommentEdit[];
  fullscreen: boolean; cleanReading: boolean;
}) {
  const documents = useDocuments();
  const id = useDocumentId();
  const search = useRef<PdfSearchHandle>(null);
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [exportRequest, setExportRequest] = useState<string>();
  const [hint, setHint] = useState<{ text: string; undoId?: string; export?: boolean }>();
  useEffect(() => {
    if (!hint) return;
    const timer = window.setTimeout(() => setHint(undefined), 9000);
    return () => clearTimeout(timer);
  }, [hint]);
  const [savedCopy, setSavedCopy] = useState('');
  const [notice, setNotice] = useState('');
  const [fragment, setFragment] = useState<PdfFragment>();
  const pendingAnnotation = useRef<{ id: string; resolve: () => void; reject: (reason: Error) => void } | undefined>(undefined);
  const pages = usePageList();
  const stage = useStage();
  const revealTarget = usePdfReveal(nativeThreads, bridge.postMessage);
  const annotations = usePdfAnnotations(user, highlights, commentEdits, unrestored, threadEntries, revealTarget, message => new Promise<void>((resolve, reject) => {
    pendingAnnotation.current = { id: message.id, resolve, reject };
    bridge.postMessage(message);
  }));
  const [commentsSubscription, setCommentsSubscription] = useState<{ active: boolean }>();
  const { threads, allThreads, showResolved, datesFor, restoring, busy, open: openComment, clearCard } = annotations;
  const context = useCapability(commentContext);
  const [commentError, setCommentError] = useState('');
  const [commentSnippets, setCommentSnippets] = useState<{ source: typeof allThreads; snippets: Map<string, PdfTextSnippet> }>();
  const commentsActive = !!commentsSubscription?.active;
  useEffect(() => {
    if (!commentsActive || restoring) return;
    let active = true;
    const commented = allThreads.filter(hasComment);
    const snippets = new Map<string, PdfTextSnippet>();
    async function readSnippets() {
      const byPage = Map.groupBy(commented, ({ root }) => root.page.objectNumber);
      const pages = Array.from(byPage.values());
      for (let offset = 0; active && offset < pages.length; offset += 4) {
        await Promise.all(pages.slice(offset, offset + 4).map(async group => {
          if (!group.some(({ root }) => 'quadPoints' in root && root.quadPoints?.length)) return;
          await context.readPage(group[0].root.page).then(page => {
            if (!page || !active) return;
            for (const { root } of group) {
              const snippet = commentSnippet(root, page);
              if (snippet) snippets.set(annotationKey(root.ref), snippet);
            }
          }).catch(() => { /* Keep the comment visible if its text layer is unavailable. */ });
        }));
      }
      if (active) setCommentSnippets({ source: allThreads, snippets });
    }
    void readSnippets();
    return () => { active = false; };
  }, [allThreads, commentsActive, context, restoring]);
  const cardOpen = Boolean(annotations.card);
  const activeKey = annotations.card && 'ref' in annotations.card ? annotationKey(annotations.card.ref) : undefined;
  usePdfThreadWindow(annotations, nativeThreads, bridge.postMessage);
  const exportReady = commentSnippets?.source === allThreads;
  const rows = useMemo(() => documentCommentRows(allThreads, datesFor).map(row => ({
    ...row, snippet: exportReady ? commentSnippets.snippets.get(row.threadKey) : undefined,
  })), [allThreads, datesFor, exportReady, commentSnippets]);
  useEffect(() => {
    if (commentsActive && !restoring) {
      bridge.postMessage({ type: 'pdfutl.commentsState', state: {
        rows: showResolved ? rows : rows.filter(row => !row.resolved), total: rows.length, busy, exportReady,
        error: commentError, cardOpen, activeKey,
      } });
    }
  }, [commentsSubscription, commentsActive, restoring, showResolved, rows, busy, exportReady, commentError, cardOpen, activeKey]);
  useLayoutEffect(() => {
    function select(event: MessageEvent<HostMessage>) {
      const message = event.data;
      if (message?.type === 'pdfutl.dismissComment') { clearCard(); return; }
      if (message?.type === 'pdfutl.deleteAllComments' && commentsActive) {
        setCommentError('');
        void annotations.deleteAllComments().catch(error => setCommentError(messageOf(error)));
        return;
      }
      if (message?.type === 'pdfutl.exportComments' && commentsActive && exportReady && !busy) {
        bridge.postMessage({ type: 'exportComments', rows });
        return;
      }
      if (message?.type !== 'pdfutl.commentSelect') return;
      for (const thread of threads) {
        const item = [thread.root, ...thread.replies].find(item => annotationKey(item.ref) === message.key);
        if (item?.contents?.trim()) { openComment(item, true, true); return; }
      }
    }
    window.addEventListener('message', select);
    return () => window.removeEventListener('message', select);
  });

  const toggleComments = useCallback(() => setCommentsOpen(value => !value), []);
  const closeComments = useCallback(() => setCommentsOpen(false), []);
  const postSearch = useCallback((message: PdfSearchMessage) => bridge.postMessage(message), []);
  const postStatus = useCallback((message: PdfStatusState) => bridge.postMessage(message), []);
  const fragmentPage = fragment && (pages.find(page => page.ref.objectNumber === fragment.pageObjectNumber) ?? pages[fragment.pageIndex]);

  useEffect(() => {
    const dispose = (event: MessageEvent<HostMessage>) => {
      switch (event.data?.type) {
        case 'toggleResolvedComments':
          annotations.setShowResolved(value => !value);
          clearCard();
          return;
        case 'openDocumentComments':
          bridge.postMessage({ type: 'pdfutl.openComments' });
          return;
        case 'pdfutl.commentsSync':
          setCommentsSubscription({ active: event.data.active });
          setCommentError('');
          return;
        case 'focusFind':
          window.focus();
          search.current?.open();
          return;
        case 'moveSearch':
          search.current?.move(event.data.direction);
          return;
        case 'togglePageComments':
          window.focus();
          search.current?.toggleComments();
          return;
        case 'revealFragment':
          setFragment(event.data.fragment);
          return;
        case 'annotationSaveResult': {
          const request = pendingAnnotation.current;
          if (request?.id !== event.data.id) return;
          pendingAnnotation.current = undefined;
          if (event.data.error) request.reject(new Error(event.data.error));
          else {
            const result = event.data;
            setHint(result.deletedCount ? { text: `Comments deleted (${result.deletedCount})`, undoId: result.id } :
              result.deleted ? { text: 'Comment deleted', undoId: result.id } : result.showStorageHint ?
              { text: 'Annotation saved to profile', export: true } : undefined);
            request.resolve();
          }
          return;
        }
        case 'exportPdf':
          setSavedCopy('');
          setNotice('');
          setExportRequest(event.data.requestId);
          return;
        case 'saved': setSavedCopy('Saved ' + event.data.name); break;
        case 'error': setNotice(event.data.message); break;
        default: return;
      }
    };
    window.addEventListener('message', dispose);
    function commentsShortcut(event: KeyboardEvent) {
      if (event.code !== 'KeyM' || !event.ctrlKey || !event.altKey || event.metaKey ||
          event.isComposing || event.getModifierState('AltGraph')) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.repeat) return;
      if (event.shiftKey) { annotations.setShowResolved(value => !value); clearCard(); }
      else bridge.postMessage({ type: 'pdfutl.openComments' });
    }
    window.addEventListener('keydown', commentsShortcut, true);
    bridge.postMessage({ type: 'pdfutl.threadReady' });
    bridge.postMessage({ type: 'pdfutl.commentsReady' });
    bridge.postMessage({ type: 'opened' });
    return () => {
      window.removeEventListener('message', dispose);
      window.removeEventListener('keydown', commentsShortcut, true);
      pendingAnnotation.current?.reject(new Error('The PDF view was closed.'));
      pendingAnnotation.current = undefined;
    };
  }, []);

  const { add, canAdd, hasSelection, startComment } = annotations;
  useLayoutEffect(() => {
    function onMenuCommand(event: MessageEvent<HostMessage>) {
      const message = event.data;
      if (message?.type === 'pdfutl.goToPdfPage' && Number.isInteger(message.page) &&
          message.page >= 1 && message.page <= stage.getPageCount()) {
        stage.goToPage(message.page - 1, { behavior: 'instant' });
      }
      if (message?.type === 'zoomPdf') {
        switch (message.action) {
          case 'in': stage.zoomIn(); break;
          case 'out': stage.zoomOut(); break;
          case 'actualSize': stage.zoomTo(1); break;
          case 'fitPage': stage.fitPage(); break;
          case 'custom':
            if (Number.isFinite(message.percent) && message.percent > 0) stage.zoomTo(clampPdfZoom(message.percent) / 100);
            break;
        }
      }
      if (message?.type !== 'addComment' && message?.type !== 'highlightSelection') return;
      if (!hasSelection()) {
        setNotice('Select text in the PDF first.');
        return;
      }
      if (!canAdd) return;
      setNotice('');
      if (message.type === 'addComment') {
        window.focus();
        startComment();
      } else {
        void add('');
      }
    }
    window.addEventListener('message', onMenuCommand);
    return () => window.removeEventListener('message', onMenuCommand);
  }, [add, canAdd, hasSelection, stage, startComment]);

  const undoAnnotation = annotations.undo;
  useLayoutEffect(() => {
    function undo() {
      const active = document.activeElement;
      if (active instanceof HTMLElement && (active.isContentEditable ||
          active.matches('textarea:not([readonly]), input:is([type=text], [type=search], :not([type])):not([readonly])'))) {
        document.execCommand('undo');
        return;
      }
      undoAnnotation();
    }
    function onKeyDown(event: KeyboardEvent) {
      if (!event.ctrlKey || event.shiftKey || event.altKey || event.metaKey || event.isComposing || event.code !== 'KeyZ') return;
      event.preventDefault();
      // The webview normally forwards Ctrl+Z to Code-OSS. Handle it once, where focus is known.
      event.stopImmediatePropagation();
      undo();
    }
    function onMessage(event: MessageEvent<HostMessage>) {
      if (event.data?.type === 'undoAnnotation') undo();
    }
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('message', onMessage);
    };
  }, [undoAnnotation]);

  useEffect(() => {
    if (!fragment || !fragmentPage) return;
    let revealed = false;
    const reveal = () => {
      const { width, height } = stage.getViewportSize();
      if (revealed || width <= 0 || height <= 0) return;
      revealed = true;
      stage.reveal(fragmentPage.ref, { rect: fragment.rect, align: { x: 'center', y: 'center' }, behavior: 'instant' });
    };
    const removeListener = stage.onViewportChanged(reveal);
    reveal();
    return removeListener;
  }, [fragment, fragmentPage, stage]);

  useEffect(() => {
    if (!exportRequest || annotations.restoring || annotations.busy) return;
    setExportRequest(undefined);
    void documents.download(id ?? undefined).then(bytes => {
      bridge.postMessage({ type: 'exportedPdf', requestId: exportRequest, bytes: new Uint8Array(bytes).buffer });
    }).catch(error => {
      bridge.postMessage({ type: 'exportFailed', requestId: exportRequest, message: messageOf(error) });
    });
  }, [annotations.busy, annotations.restoring, documents, exportRequest, id]);

  return <main className="viewer" aria-label={name} data-clean-reading={cleanReading}>
    <span role="status" className="pdf-announcement">{savedCopy}</span>
    {hint && <div className="pdf-notice" role="status">{hint.text}
      {hint.undoId && <button onClick={() => { annotations.undo(hint.undoId); setHint(undefined); }}>Undo</button>}
      {hint.export && <button onClick={() => { bridge.postMessage({ type: 'saveAnnotatedCopy' }); setHint(undefined); }}>Save PDF copy…</button>}
    </div>}
    {notice && <div className="status" role="status">{notice}</div>}
    {annotations.error && <div className="status" role="alert">{annotations.error}</div>}
    <div className="reading-area">
      <SelectionClipboard />
      <PdfViewPersistence user={user} />
      <PdfSearch ref={search} fullscreen={fullscreen} revealTarget={revealTarget}
        onToggleComments={toggleComments} postSearch={postSearch} postStatus={postStatus}
        pageComments={commentsOpen ? <PageComments annotations={annotations} close={closeComments} /> : undefined}>
        <Stage className="stage" overlay={<>
          {!cleanReading && <>
            <Scrollbar axis="y" autoHide={false} className="pdf-scrollbar" style={{ width: 10, bottom: 'var(--pdf-scrollbar-bottom, 0px)' }} />
            <Scrollbar axis="x" autoHide={false} className="pdf-scrollbar" style={{ height: 10, right: 'var(--pdf-scrollbar-right, 0px)' }} />
          </>}
          <PdfAnnotationOverlay annotations={annotations} nativeThreads={nativeThreads} />
        </>}>
          {page => <div className="page-paper" data-pdf-page={page.pageIndex + 1} onPointerDown={() => {
            setFragment(undefined);
          }} onClick={event => {
            const bounds = event.currentTarget.parentElement?.closest('.stage')?.getBoundingClientRect();
            if (bounds) annotations.openAt({ x: event.clientX - bounds.left, y: event.clientY - bounds.top });
          }}>
          <div className="search-background"><SearchLayer /></div>
          <div className="page-art"><RenderLayer /></div>
          <AnnotationLayer renderers={annotations.renderers} />
          <SelectionLayer />
          {!cleanReading && <PageCommentMarkers threads={threads} annotations={annotations} />}
          {fragment && page.ref.objectNumber === fragmentPage?.ref.objectNumber && <div className="timeline-fragment" aria-hidden="true" style={{
            left: fragment.rect.x * page.transform.viewScale, top: fragment.rect.y * page.transform.viewScale,
            width: fragment.rect.width * page.transform.viewScale, height: fragment.rect.height * page.transform.viewScale,
          }} />}
        </div>}</Stage>
      </PdfSearch>
      <PdfOutlineBridge />
    </div>
  </main>;
}

function App() {
  const [session, setSession] = useState<{
    engine: Awaited<ReturnType<typeof createPdfEngine>>; source: InitialDocument; nativeThreads: boolean; threadEntries: readonly SavedThreadEntry[]; user: string;
    highlights: readonly SavedPdfHighlight[]; commentEdits: readonly SavedPdfCommentEdit[]; unrestored: readonly SavedPdfCommentEdit[];
  }>();
  const [error, setError] = useState('');
  const [filename, setFilename] = useState('');
  const [retryable, setRetryable] = useState(false);
  const cleanReadingRef = useRef(false);
  const [showReadingHint, setShowReadingHint] = useState(false);
  useEffect(() => {
    if (!showReadingHint) return;
    const timer = setTimeout(() => setShowReadingHint(false), 3500);
    return () => clearTimeout(timer);
  }, [showReadingHint]);
  const [fullscreen, setFullscreen] = useState(false);
  const [cleanReading, setCleanReading] = useState(false);
  const fullscreenRef = useRef(false);

  useLayoutEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.isComposing || event.key !== 'F11' || event.altKey || event.metaKey) return;
      const clean = event.ctrlKey && event.shiftKey;
      if (!clean && (event.ctrlKey || event.shiftKey)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) bridge.postMessage({ type: clean ? 'toggleCleanReading' : 'toggleFullscreen' });
    }
    function onEscape(event: KeyboardEvent) {
      if (!fullscreenRef.current || event.key !== 'Escape' || event.defaultPrevented || event.isComposing ||
          event.ctrlKey || event.altKey || event.shiftKey || event.metaKey) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) bridge.postMessage({ type: 'exitFullscreen' });
    }
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keydown', onEscape);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keydown', onEscape);
    };
  }, []);

  useEffect(() => {
    async function receive(event: MessageEvent<HostMessage>) {
      const message = event.data;
      if (message?.type === 'pdfutl.fullscreen') {
        fullscreenRef.current = message.active;
        setFullscreen(message.active);
        return;
      }
      if (message?.type === 'pdfutl.cleanReading') {
        setCleanReading(message.active);
        if (message.active && !cleanReadingRef.current) bridge.postMessage({ type: 'requestReadingHint' });
        cleanReadingRef.current = message.active;
        if (!message.active) setShowReadingHint(false);
        return;
      }
      if (message?.type === 'showReadingHint') {
        setShowReadingHint(cleanReadingRef.current);
        return;
      }
      if (message?.type === 'error') { if (message.name) setFilename(message.name); setRetryable(Boolean(message.retryable)); setError(message.message); return; }
      if (message?.type !== 'open') return;
      setFilename(message.name);
      setError('');
      setRetryable(false);
      try {
        const engine = await createPdfEngine();
        const { bytes, unrestored } = await restoreOtherEditors(engine, message.bytes, message.user, message.commentEdits);
        setSession({ engine, source: { source: { kind: 'bytes', bytes }, name: message.name },
          nativeThreads: !!message.nativeThreads, threadEntries: message.threadEntries ?? [], user: message.user, highlights: message.highlights, commentEdits: message.commentEdits, unrestored });
      } catch (reason) {
        const details = messageOf(reason);
        setError(details);
        bridge.postMessage({ type: 'openError', message: details });
      }
    }
    window.addEventListener('message', receive);
    bridge.postMessage({ type: 'ready' });
    return () => window.removeEventListener('message', receive);
  }, []);

  const failed = (reason: string) => <div className="pdf-error"><UnavailablePdfOutline />
    <p role="alert"><strong>Could not open {filename || 'PDF'}.</strong></p>
    {reason.includes('password') && <p>This PDF requires a password.</p>}
    <button onClick={() => bridge.postMessage({ type: 'openAnotherPdf' })}>Open another PDF…</button>
    {retryable && <button onClick={() => { setError(''); bridge.postMessage({ type: 'ready' }); }}>Retry</button>}
    <details><summary>Technical details</summary>{reason}</details>
  </div>;
  if (error && !session) return failed(error);
  const opening = <p role="status" className="status">Opening PDF…</p>;
  if (!session) return opening;
  return <Viewer engine={session.engine} initialDocuments={[session.source]} plugins={plugins} fallback={opening}
    identity={{ userId: session.user, displayName: session.user }}
    renderError={reason => failed(messageOf(reason))}>
    <DocumentGate fallback={opening} error={pdf => failed(messageOf(pdf.error))}
      locked={() => failed('This PDF requires a password.')}>
      {showReadingHint && <div className="pdf-notice" role="status">Press Ctrl+Shift+F11 to return to the reading controls.</div>}
      <PdfDocument name={session.source.name} user={session.user} nativeThreads={session.nativeThreads} threadEntries={session.threadEntries} highlights={session.highlights} fullscreen={fullscreen}
        cleanReading={cleanReading}
        commentEdits={session.commentEdits} unrestored={session.unrestored} />
    </DocumentGate>
  </Viewer>;
}

createRoot(mount).render(<App />);
