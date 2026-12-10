import { createPdfToolForm } from './pdfToolForm.js';
import type { PdfCommentsState, PdfCommentsRequest } from './pdfCommentsProtocol.js';

export function createPdfCommentsForm(container: HTMLElement, send: (message: PdfCommentsRequest) => void, close: () => void) {
  const shell = createPdfToolForm(container, 'Comments in', 'comments', close);
  const { element } = shell;
  const list = element('ol', 'pdf-find-results');
  list.setAttribute('aria-label', 'Document comments');
  const status = element('div', 'pdf-find-status');
  status.setAttribute('role', 'status');
  shell.body.append(status, list);
  let cardOpen = false;
  container.ownerDocument.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    if (event.repeat) return;
    if (cardOpen) send({ type: 'pdfutl.dismissComment' });
    else close();
  });

  function update(state: PdfCommentsState) {
    cardOpen = state.cardOpen;
    const rows = state.rows;
    const focused = list.querySelector<HTMLButtonElement>('button:focus')?.dataset.key;
    const items = rows.map(row => {
      const item = element('li');
      const button = element('button', 'pdf-find-result pdf-comment-result');
      button.dataset.key = row.key;
      button.append(element('strong', '', row.author), element('span', 'pdf-find-page', 'Page ' + row.page),
        element('span', 'pdf-comment-body', row.text),
        element('small', 'pdf-comment-dates', 'created: ' + row.created + ' · edited: ' + row.edited));
      button.addEventListener('click', () => {
        cardOpen = true;
        send({ type: 'pdfutl.commentSelect', key: row.key });
      });
      item.append(button);
      return item;
    });
    status.textContent = rows.length ? '' : 'No comments in this document.';
    list.replaceChildren(...items);
    if (focused) list.querySelector<HTMLButtonElement>('button[data-key="' + CSS.escape(focused) + '"]')?.focus({ preventScroll: true });
  }
  return {
    ...shell, update,
    focus() { (list.querySelector('button') ?? shell.closeButton).focus(); },
    setDocument(target?: { name: string; path: string }) {
      cardOpen = false;
      shell.setTitle(target);
      list.replaceChildren();
      status.textContent = target ? 'Loading comments…' : 'No PDF selected';
    },
  };
}
