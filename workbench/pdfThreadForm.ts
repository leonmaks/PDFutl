import { createPdfToolForm } from './pdfToolForm.js';
import type { PdfThreadMessage, PdfThreadRequest, PdfThreadState } from './pdfCommentsProtocol.js';

export type ThreadUpdate = Extract<PdfThreadMessage, { type: 'pdfutl.threadState' }>['state'];

export function createPdfThreadForm(container: HTMLElement, send: (message: PdfThreadRequest) => void, close: () => void, fit: (height: number) => void) {
  const shell = createPdfToolForm(container, 'Comment in', 'comment', close);
  const { element, button } = shell;
  const win = container.ownerDocument.defaultView!;
  shell.pane.setAttribute('role', 'region');
  shell.pane.setAttribute('aria-label', 'Comment card');
  shell.closeButton.setAttribute('aria-label', 'Close comment card');
  const content = element('div', 'pdf-thread-content');
  const messages = element('div', 'pdf-thread-messages');
  const label = element('label', 'pdf-thread-user');
  const input = element('textarea', 'pdf-thread-input');
  input.id = label.htmlFor = 'pdf-thread-composer';
  input.rows = 1;
  const submit = button('pdf-thread-submit', 'Reply', 'Reply');
  const cancel = button('', 'Cancel', 'Cancel editing');
  const actions = element('div', 'pdf-thread-actions');
  const error = element('div', 'pdf-thread-error');
  error.setAttribute('role', 'alert');
  actions.append(cancel, submit);
  content.append(messages, label, input, actions, error);
  shell.body.classList.add('pdf-thread-body');
  shell.body.append(content);
  let state: PdfThreadState | undefined;
  const editor = element('textarea', 'pdf-thread-input');
  editor.rows = 1;
  editor.setAttribute('aria-label', 'Comment text');
  const saveEdit = button('pdf-thread-submit', 'Save comment', 'Save comment');
  const cancelEdit = button('', 'Cancel', 'Cancel editing');
  const editActions = element('div', 'pdf-thread-actions');
  editActions.append(cancelEdit, saveEdit);

  let editing: string | undefined;
  let pending: { id: string; action: 'edit' | 'reply' | 'resolve' | 'reopen'; key: string } | undefined;
  let signature = '';

  function refreshControls() {
    const adding = !state?.rows.length;
    const caption = adding ? 'Add comment' : 'Reply';
    label.textContent = state?.user ?? '';
    submit.textContent = submit.title = caption;
    submit.setAttribute('aria-label', caption);
    input.setAttribute('aria-label', adding ? 'Comment text' : 'Reply text');
    input.placeholder = adding ? 'Write a comment…' : 'Write a reply…';
    input.readOnly = pending?.action === 'reply';
    input.disabled = !state?.canReply;
    submit.disabled = input.disabled || !!pending || !!state?.busy || !input.value.trim();
    cancel.hidden = !adding;
    editor.readOnly = !!pending;
    saveEdit.disabled = !!pending || !!state?.busy || !editor.value.trim();
    cancelEdit.disabled = !!pending;
  }
  function apply(action: 'reply' | 'edit' | 'resolve' | 'reopen', key: string, text = '') {
    if (!state || pending || state.busy) return;
    pending = { id: win.crypto.randomUUID(), action, key };
    send({ type: 'pdfutl.threadAction', root: state.key, key, action, text, requestId: pending.id });
    refreshControls();
  }
  submit.onclick = () => { if (state) apply('reply', state.key, input.value); };
  saveEdit.onclick = () => { if (editing) apply('edit', editing, editor.value); };
  cancel.onclick = close;
  cancelEdit.onclick = () => finishEditing(true);

  function bindTextField(field: HTMLTextAreaElement, submitButton: HTMLButtonElement) {
    // Only an edit that adds or removes a visual line may resize the native window.
    let heightBeforeInput: number | undefined;
    field.onbeforeinput = () => { heightBeforeInput = field.offsetHeight; };
    field.oninput = () => {
      refreshControls();
      const previous = heightBeforeInput;
      heightBeforeInput = undefined;
      if (previous === undefined || previous === field.offsetHeight) return;
      const style = win.getComputedStyle(shell.body);
      fit(Math.ceil(shell.header.offsetHeight + content.offsetHeight +
        parseFloat(style.paddingTop) + parseFloat(style.paddingBottom) + 2));
    };
    field.onkeydown = event => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
        event.preventDefault();
        submitButton.click();
      }
    };
  }
  bindTextField(input, submit);
  bindTextField(editor, saveEdit);
  container.ownerDocument.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing) { event.preventDefault(); close(); }
  });

  type Row = PdfThreadState['rows'][number];
  function createRow(key: string) {
    const article = element('article', 'pdf-thread-message');
    article.dataset.key = key;
    const heading = element('div', 'pdf-thread-heading');
    const author = element('strong');
    const resolve = button('pdf-thread-resolve', 'Resolve', 'Resolve');
    resolve.onclick = () => apply(state?.resolved ? 'reopen' : 'resolve', key);
    heading.append(author, resolve);
    const dates = element('small', 'pdf-comment-dates');
    const created = element('span');
    const edited = element('span');
    dates.append(created, element('span', '', ' · '), edited);
    const text = element('p', 'pdf-thread-text');
    const attribution = element('small', 'pdf-comment-dates');
    const commands = element('div');
    const edit = button('comment-edit', 'Edit', 'Edit comment');
    const remove = button('comment-delete', 'Delete', 'Delete comment');
    commands.append(edit, remove);
    article.append(heading, dates, text, attribution, commands);

    edit.onclick = () => {
      if (pending || state?.busy) return;
      finishEditing(false);
      editing = key;
      editor.value = text.textContent ?? '';
      text.replaceWith(editor);
      commands.replaceWith(editActions);
      refreshControls();
      editor.focus({ preventScroll: true });
    };
    remove.onclick = () => apply('edit', key);
    return {
      article, text, commands, edit,
      update(row: Row, thread: PdfThreadState, first: boolean) {
        author.textContent = row.author;
        resolve.hidden = !first || !thread.canResolve || (!row.text && thread.rows.length < 2);
        resolve.textContent = resolve.title = thread.resolved ? 'Reopen' : 'Resolve';
        resolve.setAttribute('aria-label', resolve.title);
        created.textContent = 'created: ' + row.created;
        edited.textContent = 'edited: ' + row.edited;
        text.textContent = row.text;
        attribution.textContent = row.editor && row.editor !== row.author ? 'Edited by ' + row.editor : '';
        attribution.hidden = !attribution.textContent;
        commands.hidden = !row.editable;
        edit.textContent = row.text ? 'Edit' : 'Add comment';
        edit.title = row.text ? 'Edit comment' : 'Add comment';
        edit.setAttribute('aria-label', edit.title);
        remove.hidden = !row.text;
        article.toggleAttribute('data-selected', thread.selected === key);
      },
    };
  }
  const rows = new Map<string, ReturnType<typeof createRow>>();

  function finishEditing(restoreFocus: boolean) {
    const row = editing && rows.get(editing);
    editing = undefined;
    if (!row) return;
    editor.replaceWith(row.text);
    editActions.replaceWith(row.commands);
    if (restoreFocus) row.edit.focus({ preventScroll: true });
  }
  function renderRows(thread: PdfThreadState) {
    const keys = new Set(thread.rows.map(row => row.key));
    for (const [key, row] of rows) {
      if (keys.has(key)) continue;
      if (editing === key) finishEditing(false);
      row.article.remove();
      rows.delete(key);
    }
    thread.rows.forEach((data, index) => {
      const row = rows.get(data.key) ?? createRow(data.key);
      rows.set(data.key, row);
      if (editing === data.key && !data.editable) finishEditing(false);
      row.update(data, thread, index === 0);
      const current = messages.children.item(index);
      if (current !== row.article) messages.insertBefore(row.article, current);
    });
  }
  return {
    ...shell,
    focus() { (editing ? editor : input).focus({ preventScroll: true }); },
    update(update: ThreadUpdate) {
      const next = update.thread;
      if (!next) { close(); return; }
      const changed = state?.key !== next.key;
      const selectionChanged = state?.selected !== next.selected;
      if (changed) {
        finishEditing(false);
        pending = undefined;
        input.value = '';
      }
      if (pending && pending.id === update.saved) {
        if (pending.action === 'reply') input.value = '';
        if (pending.action === 'edit' && editing === pending.key) finishEditing(true);
        pending = undefined;
      } else if (next.error && !next.busy) pending = undefined;
      state = next;
      const nextSignature = JSON.stringify([next.rows, next.selected, next.resolved, next.canResolve]);
      if (changed || signature !== nextSignature) {
        signature = nextSignature;
        renderRows(next);
        if (selectionChanged) messages.querySelector('[data-selected]')?.scrollIntoView({ block: 'nearest' });
      }
      error.textContent = next.error;
      refreshControls();
    },
  };
}
