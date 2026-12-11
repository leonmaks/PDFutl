import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { annotationKey } from '@embedpdf/react/annotation';
import { authorOf, formatCommentDate, isResolved, type PdfAnnotations } from './pdfAnnotations';
import type { PdfThreadMessage } from './pdfCommentsProtocol';
import type { HostMessage } from './protocol';

export function usePdfThreadWindow(annotations: PdfAnnotations, nativeThreads: boolean, post: (message: PdfThreadMessage) => void) {
  const { threads, datesFor, clearCard, user } = annotations;
  const activeKey = annotations.card && 'ref' in annotations.card ? annotationKey(annotations.card.ref) : undefined;
  const [threadSubscribed, setThreadSubscribed] = useState(false);
  const [savedRequest, setSavedRequest] = useState('');
  const selectedThread = activeKey && threads.find(t => [t.root, ...t.replies].some(a => annotationKey(a.ref) === activeKey));
  const draftKey = annotations.card && 'anchor' in annotations.card ? annotations.card.id : undefined;
  const threadKey = selectedThread ? annotationKey(selectedThread.root.ref) : draftKey;
  useEffect(() => {
    if (nativeThreads && threadKey) post({ type: 'pdfutl.openThread', fromList: !!(annotations.card && 'ref' in annotations.card && annotations.card.fromList) });
  }, [nativeThreads, threadKey, annotations.card, post]);
  useLayoutEffect(() => {
    if (!nativeThreads) return;
    function receive(event: MessageEvent<HostMessage>) {
      const m = event.data;
      if (m?.type === 'pdfutl.threadSync') {
        setThreadSubscribed(m.active);
        if (!m.active) clearCard();
      } else if (m?.type === 'pdfutl.threadAction' && m.root === threadKey) {
        const { action, text, key, requestId } = m;
        const item = selectedThread && [selectedThread.root, ...selectedThread.replies].find(a => annotationKey(a.ref) === key);
        const operation = draftKey ? annotations.add(text.trim()) : !selectedThread ? undefined :
          action === 'edit' ? item && annotations.edit(item, text.trim()) : annotations.changeThread(selectedThread.root, action, text);
        if (operation) void operation.then(ok => { if (ok) setSavedRequest(requestId); });
      }
    }
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  });
  const publishedThread = useRef('');
  useEffect(() => {
    if (!threadSubscribed) { publishedThread.current = ''; return; }
    if (annotations.busy && !threadKey) return;
    const items = selectedThread ? [selectedThread.root, ...selectedThread.replies] : [];
    const state = { saved: savedRequest, thread: threadKey ? {
      key: threadKey, selected: activeKey || '', user,
      rows: items.map(item => {
        const dates = datesFor(item);
        return { key: annotationKey(item.ref), page: selectedThread ? selectedThread.pageIndex + 1 : 0,
          author: authorOf(item), editor: annotations.editor(item), text: item.contents || '', created: formatCommentDate(dates.created),
          edited: formatCommentDate(dates.edited), editable: annotations.canEdit(item) };
      }), resolved: !!selectedThread && isResolved(selectedThread), canReply: selectedThread ? annotations.canReply(selectedThread.root) : annotations.canAdd,
      canResolve: !!selectedThread && annotations.canResolve(selectedThread.root), busy: annotations.busy, error: annotations.error,
    } : undefined };
    const signature = JSON.stringify(state);
    if (publishedThread.current !== signature) {
      publishedThread.current = signature;
      post({ type: 'pdfutl.threadState', state });
    }
  });
}
