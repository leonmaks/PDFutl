import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import { StageToken } from '@embedpdf/plugin-stage/contract/host';
import { useCapability, usePageList } from '@embedpdf/react/runtime';
import { useSearch, useSearchHits, useSearchState, type SearchHit } from '@embedpdf/react/search';
import { useSelection } from '@embedpdf/react/selection';
import { useStageState } from '@embedpdf/react/stage';
import type { PdfStatusState } from './pdfStatusProtocol';
import type { RevealTarget } from './pdfReveal';

import type { PdfSearchDraft, PdfSearchMessage, PdfSearchRequest, PdfSearchStep } from './pdfSearchProtocol';

type SearchRun = { running: boolean; revealed: boolean; moves: PdfSearchStep[] };

export type PdfSearchHandle = { open(): void; move(direction: 1 | -1): void; toggleComments(): void };

export function PdfSearch({ ref, children, fullscreen, pageComments, onToggleComments, revealTarget,
  postSearch, postStatus }: {
  ref: Ref<PdfSearchHandle>; children: ReactNode; fullscreen: boolean;
  revealTarget: RevealTarget;
  pageComments?: ReactNode; onToggleComments: () => void;
  postSearch: (message: PdfSearchMessage) => void;
  postStatus: (message: PdfStatusState) => void;
}) {
  const search = useSearch();
  const selection = useSelection();
  const stage = useCapability(StageToken);
  const pages = usePageList();
  const hits = useSearchHits();
  const active = useSearchState(state => state.activeHitIndex);
  const status = useSearchState(state => state.status);
  const preview = useRef<HTMLDivElement>(null);
  const selectionRequest = useRef(0);
  const navigation = useRef<SearchRun>({ running: false, revealed: false, moves: [] });
  const [connection, setConnection] = useState({ active: false });
  const [revision, setRevision] = useState(0);
  const [draft, setDraft] = useState<PdfSearchDraft>({ query: '', matchCase: false, wholeWord: false, regex: false });
  const { query, matchCase, wholeWord, regex } = draft;
  const [error, setError] = useState('');
  const [hasText, setHasText] = useState<boolean>();

  const goToResult = useCallback((hit: SearchHit, index: number) => {
    if (hit.bounds && revealTarget(hit.page, hit.bounds)) {
      if (search.goToHit(index, { align: { x: 'keep', y: 'keep' } })) navigation.current.revealed = true;
      return;
    }
    const bounds = hit.bounds && stage.pageRectToViewport(hit.page, hit.bounds);
    const { width, height } = stage.getViewportSize();
    // Omitted axes use the stage's nearest alignment instead of the search plugin's default arrival point.
    const reveal = bounds ? { align: {
      x: bounds.x >= 0 && bounds.x + bounds.width <= width ? 'keep' : undefined,
      y: bounds.y >= 0 && bounds.y + bounds.height <= height ? 'keep' : undefined,
    } } as const : undefined;
    if (search.goToHit(index, reveal)) navigation.current.revealed = true;
  }, [search, stage, revealTarget]);

  const drainMoves = useCallback(() => {
    const run = navigation.current;
    while (run.moves.length) {
      const results = search.listHits();
      const count = results.length;
      const step = run.moves[0];
      // EmbedPDF highlights the first hit as soon as it finds one, before revealing it.
      const firstEnter = !run.revealed && step === 'enter';
      const currentPage = stage.getCurrentPageIndex();
      const index = firstEnter ? results.findIndex(hit => hit.pageIndex >= currentPage)
        : search.getActiveHitIndex() + (step === 'enter' ? 1 : step);
      if (run.running && (index < 0 || index >= count)) return;
      run.moves.shift();
      if (count) {
        const wrapped = firstEnter && index < 0 ? 0 : (index % count + count) % count;
        goToResult(results[wrapped], wrapped);
      }
    }
  }, [goToResult, search, stage]);

  const move = useCallback((step: PdfSearchStep) => {
    if (!query) return;
    navigation.current.moves.push(step);
    drainMoves();
  }, [drainMoves, query]);

  useLayoutEffect(() => {
    const run: SearchRun = { running: Boolean(query), revealed: false, moves: [] };
    navigation.current = run;
    search.clear();
    setError('');
    if (!query) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void search.search({ text: query, matchCase, wholeWord, regex }, { signal: controller.signal, from: 0 })
        .catch(reason => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason)); })
        .finally(() => {
          if (controller.signal.aborted) return;
          run.running = false;
          drainMoves();
        });
    }, 130);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [search, query, matchCase, wholeWord, regex, drainMoves]);

  useLayoutEffect(() => { drainMoves(); }, [hits, drainMoves]);

  useEffect(() => {
    if (hasText !== undefined || status !== 'complete' || !pages.length) return;
    if (hits.length) {
      setHasText(true);
      return;
    }
    const controller = new AbortController();
    async function checkText() {
      for (const { ref: page } of pages) {
        const text = await selection.readTextInRange({
          start: { page, index: 0 }, end: { page, index: Number.MAX_SAFE_INTEGER },
        }, { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (text.trim()) {
          setHasText(true);
          return;
        }
      }
      if (!controller.signal.aborted) setHasText(false);
    }
    void checkText().catch(() => { /* An unreadable layer cannot be classified as empty. */ });
    return () => controller.abort();
  }, [hasText, hits.length, pages, selection, status]);

  const matches = useMemo(() => hits.map(hit => ({
    page: pages.length > 1 ? hit.pageIndex + 1 : undefined,
    snippet: hit.snippet,
  })), [hits, pages.length]);
  const searchStatus = error || (status === 'searching' ? 'Searching…'
    : status === 'complete' && !hits.length ? (hasText === false ? 'No text layer. Scanned pages require OCR.' : 'No matches') : '');

  useEffect(() => {
    if (connection.active) postSearch({ type: 'pdfutl.searchState', state: { draft, revision, active, status: searchStatus, matches } });
  }, [active, connection, draft, matches, postSearch, revision, searchStatus]);

  const open = useCallback(() => {
    const request = ++selectionRequest.current;
    postSearch({ type: 'pdfutl.openSearch' });
    if (selection.hasSelection()) {
      void selection.readText().then(text => {
        const selected = text.trim().replace(/\s+/gu, ' ');
        if (!selected || selectionRequest.current !== request) return;
        setDraft(current => ({ ...current, query: selected, regex: false }));
      }).catch(() => { /* Keep the existing query if the selection cannot be read. */ });
    }
  }, [postSearch, selection]);

  useImperativeHandle(ref, () => ({
    open,
    move: direction => query ? move(direction) : open(),
    toggleComments: onToggleComments,
  }), [move, onToggleComments, open, query]);

  useEffect(() => {
    function receive(event: MessageEvent<PdfSearchRequest>) {
      const message = event.data;
      if (message?.type === 'pdfutl.searchSync') {
        setConnection({ active: message.active });
        if (!message.active || message.edit) ++selectionRequest.current;
        if (message.edit) {
          setRevision(message.edit.revision);
          setDraft(message.edit.draft);
        }
      } else if (message?.type === 'pdfutl.searchEdit') {
        ++selectionRequest.current;
        setRevision(message.revision);
        setDraft(message.draft);
      } else if (message?.type === 'pdfutl.searchMove') {
        move(message.step);
      } else if (message?.type === 'pdfutl.searchSelect' && message.revision === revision) {
        const hit = search.listHits()[message.index];
        if (hit) {
          navigation.current.moves.length = 0;
          goToResult(hit, message.index);
        }
      }
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.metaKey) return;
      if (event.code === 'KeyF' && event.ctrlKey && !event.shiftKey) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!event.repeat) open();
      } else if (event.code === 'KeyM' && event.ctrlKey && event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) onToggleComments();
      } else if (event.key === 'F3' && query && !event.ctrlKey) {
        event.preventDefault();
        event.stopPropagation();
        move(event.shiftKey ? -1 : 1);
      }
    }
    window.addEventListener('message', receive);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('message', receive);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [goToResult, move, onToggleComments, open, query, revision, search]);

  useEffect(() => { postSearch({ type: 'pdfutl.searchReady' }); }, [postSearch]);

  const percent = Math.round(useStageState(state => state.zoomLevel) * 100);
  const page = useStageState(state => state.currentPageIndex) + 1;
  useLayoutEffect(() => {
    function report() {
      postStatus({ type: 'pdfutl.status', percent, page, pages: pages.length });
    }
    function onStatusRequest(event: MessageEvent<{ type: string }>) {
      if (event.data?.type === 'pdfutl.requestStatus') report();
    }
    window.addEventListener('message', onStatusRequest);
    report();
    return () => window.removeEventListener('message', onStatusRequest);
  }, [page, pages.length, percent, postStatus]);

  return <div className="preview" ref={preview} tabIndex={-1} data-fullscreen={fullscreen}
    data-current-page={page} data-zoom-percent={percent}>
    {children}
    {pageComments}
  </div>;
}
