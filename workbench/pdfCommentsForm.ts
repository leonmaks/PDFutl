import { createPdfToolForm } from './pdfToolForm.js';
import type { PdfCommentsState, PdfCommentsRequest } from './pdfCommentsProtocol.js';

export function createPdfCommentsForm(container: HTMLElement, send: (message: PdfCommentsRequest) => void, close: () => void) {
  const shell = createPdfToolForm(container, 'Comments in', 'comments', close);
  const { element } = shell;
  const list = element('ol', 'pdf-find-results pdf-comment-results');
  list.setAttribute('aria-label', 'Document comments');
  const status = element('div', 'pdf-find-status');
  status.setAttribute('role', 'status');
  shell.body.append(status, list);
  let cardOpen = false;
  const buttons = new Map<string, HTMLButtonElement>();
  let activeKey: string | undefined;

  function select(button: HTMLButtonElement) {
    cardOpen = true;
    send({ type: 'pdfutl.commentSelect', key: button.dataset.key! });
  }
  list.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return;
    const row = (event.target as HTMLElement).closest('li');
    if (row?.parentElement !== list) return;
    event.preventDefault();
    event.stopPropagation();
    const next = event.shiftKey ? row.previousElementSibling ?? list.lastElementChild : row.nextElementSibling ?? list.firstElementChild;
    const button = next?.querySelector('button');
    if (button) {
      button.focus({ preventScroll: true });
      button.scrollIntoView({ block: 'nearest' });
      select(button);
    }
  });
  container.ownerDocument.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    if (event.repeat) return;
    if (cardOpen) send({ type: 'pdfutl.dismissComment' });
    else close();
  });

  function update(state: PdfCommentsState) {
    cardOpen = state.cardOpen;
    const keys = new Set(state.rows.map(row => row.key));
    for (const [key, button] of buttons) {
      if (keys.has(key)) continue;
      button.parentElement!.remove();
      buttons.delete(key);
    }
    state.rows.forEach((row, index) => {
      let button = buttons.get(row.key);
      if (!button) {
        button = element('button', 'pdf-find-result pdf-comment-result');
        button.dataset.key = row.key;
        button.append(element('strong', 'pdf-comment-summary'), element('span', 'pdf-find-page'),
          element('span', 'pdf-comment-author'), element('small', 'pdf-comment-dates'));
        button.addEventListener('click', event => select(event.currentTarget as HTMLButtonElement));
        element('li').append(button);
        buttons.set(row.key, button);
      }
      const item = button.parentElement!;
      const current = list.children.item(index);
      if (current !== item) list.insertBefore(item, current);
      const labels = [row.resolved ? '✓ ' + row.text : row.text, 'Page ' + row.page, row.author, 'created: ' + row.created + ' · edited: ' + row.edited];
      labels.forEach((label, i) => {
        if (button.children[i].textContent !== label) button.children[i].textContent = label;
      });
      button.classList.toggle('pdf-comment-resolved', !!row.resolved);
      button.title = row.resolved ? 'Resolved · ' + row.text : row.text;
    });
    status.textContent = state.rows.length ? '' : 'No comments in this document.';
    if (activeKey !== state.activeKey) {
      if (activeKey) buttons.get(activeKey)?.removeAttribute('aria-current');
      activeKey = state.activeKey;
      const selected = activeKey && buttons.get(activeKey);
      if (selected) {
        selected.setAttribute('aria-current', 'true');
        selected.scrollIntoView({ block: 'nearest' });
      }
    }
  }
  return {
    ...shell, update,
    focus() { ((activeKey && buttons.get(activeKey)) || list.querySelector('button') || shell.closeButton).focus(); },
    setDocument(target?: { name: string; path: string }) {
      cardOpen = false;
      activeKey = undefined;
      buttons.clear();
      shell.setTitle(target);
      list.replaceChildren();
      status.textContent = target ? 'Loading comments…' : 'No PDF selected';
    },
  };
}
