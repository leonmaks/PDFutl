import { createPdfToolForm, setPdfSnippet } from './pdfToolForm.js';
import type { PdfCommentsState, PdfCommentsRequest } from './pdfCommentsProtocol.js';

export function createPdfCommentsForm(
  container: HTMLElement, send: (message: PdfCommentsRequest) => void, close: () => void,
  showExtendedFragment: boolean, saveShowExtendedFragment: (checked: boolean) => void,
) {
  const shell = createPdfToolForm(container, 'Comments in', 'comments', close);
  const { element, button } = shell;
  const list = element('ol', 'pdf-find-results pdf-comment-results');
  list.setAttribute('aria-label', 'Document comments');
  const status = element('div', 'pdf-find-status');
  status.setAttribute('role', 'status');
  shell.body.classList.add('pdf-comments-body');
  shell.body.append(status, list);
  const footer = element('footer', 'pdf-comments-footer');
  const remove = button('pdf-comments-danger', 'Удалить все комментарии', 'Удалить все комментарии');
  const exportComments = button('', 'Выгрузить комментарии в файл', 'Выгрузить комментарии в файл');
  const contextLabel = element('label', 'pdf-comments-context');
  const showContext = element('input');
  showContext.type = 'checkbox';
  showContext.checked = showExtendedFragment;
  list.toggleAttribute('data-hide-context', !showContext.checked);
  contextLabel.append(showContext, 'Показывать расширенный фрагмент');
  showContext.addEventListener('change', () => {
    list.toggleAttribute('data-hide-context', !showContext.checked);
    saveShowExtendedFragment(showContext.checked);
  });
  const closeWindow = button('', 'Закрыть окно', 'Закрыть окно');
  footer.append(remove, exportComments, contextLabel, closeWindow);
  const confirmation = element('dialog', 'pdf-comments-confirm');
  const confirmText = element('p');
  confirmText.id = 'pdf-comments-confirm-text';
  confirmation.setAttribute('aria-labelledby', confirmText.id);
  const confirmActions = element('div', 'pdf-comments-confirm-actions');
  const cancel = button('', 'Отмена', 'Отмена');
  const confirm = button('pdf-comments-danger', 'Удалить', 'Удалить');
  confirmActions.append(cancel, confirm);
  confirmation.append(confirmText, confirmActions);
  shell.pane.append(footer, confirmation);
  let total = 0;
  remove.disabled = exportComments.disabled = true;
  remove.addEventListener('click', () => {
    confirmText.textContent = `Удалить все комментарии и ответы в этом документе, включая решённые (${total})?`;
    confirmation.showModal();
    cancel.focus();
  });
  cancel.addEventListener('click', () => confirmation.close());
  confirm.addEventListener('click', () => {
    confirmation.close();
    send({ type: 'pdfutl.deleteAllComments' });
  });
  exportComments.addEventListener('click', () => send({ type: 'pdfutl.exportComments' }));
  closeWindow.addEventListener('click', close);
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
    if (event.key !== 'Escape' || confirmation.open || event.isComposing || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    if (event.repeat) return;
    if (cardOpen) send({ type: 'pdfutl.dismissComment' });
    else close();
  });

  function update(state: PdfCommentsState) {
    cardOpen = state.cardOpen;
    total = state.total;
    remove.disabled = !total || state.busy;
    exportComments.disabled = !total || state.busy || !state.exportReady;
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
        const meta = element('small', 'pdf-comment-meta');
        meta.append(element('span', 'pdf-comment-author'), element('span'), element('span'));
        button.append(element('span', 'pdf-comment-snippet'), element('span', 'pdf-find-page'),
          element('strong', 'pdf-comment-summary'), meta);
        button.addEventListener('click', event => select(event.currentTarget as HTMLButtonElement));
        element('li').append(button);
        buttons.set(row.key, button);
      }
      const item = button.parentElement!;
      const current = list.children.item(index);
      if (current !== item) list.insertBefore(item, current);
      const snippet = button.querySelector<HTMLElement>('.pdf-comment-snippet')!;
      const signature = JSON.stringify(row.snippet) ?? '';
      // Keep the previous snippet while the PDF text is being refreshed.
      if (state.exportReady && snippet.dataset.source !== signature) {
        setPdfSnippet(snippet, row.snippet, 'No anchored text');
        snippet.dataset.source = signature;
      }
      const labels = ['Page ' + row.page, row.resolved ? '✓ ' + row.text : row.text,
        row.author, 'created: ' + row.created, 'edited: ' + row.edited];
      const fields = [button.children[1], button.children[2], ...button.children[3].children];
      labels.forEach((label, i) => {
        if (fields[i].textContent !== label) fields[i].textContent = label;
      });
      button.classList.toggle('pdf-comment-resolved', !!row.resolved);
      button.title = row.resolved ? 'Resolved · ' + row.text : row.text;
    });
    status.classList.toggle('pdf-comments-error', !!state.error);
    status.textContent = state.error || (state.rows.length ? '' : total ? 'No visible comments.' : 'No comments in this document.');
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
      if (confirmation.open) confirmation.close();
      total = 0;
      remove.disabled = exportComments.disabled = true;
      status.classList.remove('pdf-comments-error');
      activeKey = undefined;
      buttons.clear();
      shell.setTitle(target);
      list.replaceChildren();
      status.textContent = target ? 'Loading comments…' : 'No PDF selected';
    },
  };
}
