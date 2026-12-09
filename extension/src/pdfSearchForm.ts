import type { PdfSearchEdit, PdfSearchRequest, PdfSearchState } from './pdfSearchProtocol.js';

export function createPdfSearchForm(container: HTMLElement, send: (message: PdfSearchRequest) => void, close: () => void) {
  const document = globalThis.document;
  function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text?: string) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }
  function button(className: string, text: string, label: string, title = label) {
    const node = element('button', className, text);
    node.type = 'button';
    node.title = title;
    node.setAttribute('aria-label', label);
    return node;
  }
  function checkbox(name: string, text: string) {
    const label = element('label');
    const input = element('input');
    input.type = 'checkbox';
    input.name = name;
    label.append(input, text);
    return { label, input };
  }

  const pane = element('main', 'pdf-search-window');
  const header = element('header', 'pdf-find-titlebar');
  const caption = element('span', 'pdf-find-document');
  const filename = element('span', 'pdf-find-filename');
  const closeButton = button('pdf-find-close', '×', 'Close search');
  const documentPath = element('span', 'pdf-find-path');
  documentPath.setAttribute('role', 'tooltip');
  documentPath.hidden = true;
  caption.append(element('span', '', 'Find in'), filename);
  header.append(caption, closeButton, documentPath);

  const body = element('div', 'pdf-find-body');
  const form = element('form', 'pdf-find-form');
  const label = element('label', '', 'Find text');
  const field = element('input');
  field.id = label.htmlFor = 'pdf-find-query';
  field.type = 'search';
  field.placeholder = 'Find in PDF';
  field.autocomplete = 'off';
  field.disabled = true;

  const actions = element('div', 'pdf-find-actions');
  const count = button('pdf-find-count', '', 'Search matches', 'Show or hide all matches');
  count.setAttribute('aria-controls', 'pdf-find-results');
  count.setAttribute('aria-expanded', 'true');
  const countText = element('span');
  const countArrow = element('span', '', '▾');
  countArrow.setAttribute('aria-hidden', 'true');
  count.append(countText, countArrow);
  const previous = button('pdf-find-previous', '↑', 'Previous match', 'Previous match (Shift+Enter)');
  const next = button('pdf-find-next', '↓', 'Next match', 'Next match (Enter)');
  const optionsToggle = button('pdf-find-options-toggle', '⋯', 'Search options');
  optionsToggle.setAttribute('aria-controls', 'pdf-find-options');
  optionsToggle.setAttribute('aria-expanded', 'false');
  actions.append(count, previous, next, optionsToggle);

  const caseOption = checkbox('matchCase', 'Match case');
  const wordOption = checkbox('wholeWord', 'Whole word');
  const regexOption = checkbox('regex', 'Regular expression');
  const { input: matchCase } = caseOption;
  const { input: wholeWord } = wordOption;
  const { input: regex } = regexOption;
  const options = element('div', 'pdf-find-options');
  options.id = 'pdf-find-options';
  options.hidden = true;
  options.setAttribute('role', 'group');
  options.setAttribute('aria-label', 'Search options');
  options.append(caseOption.label, wordOption.label, regexOption.label);

  form.append(label, field, actions, options);
  const status = element('div', 'pdf-find-status');
  status.setAttribute('role', 'status');
  const results = element('ol', 'pdf-find-results');
  results.id = 'pdf-find-results';
  results.setAttribute('aria-label', 'All matches');
  body.append(form, status, results);
  pane.append(header, body);
  container.append(pane);

  let revision = 0;
  let focusPending = false;
  let active: HTMLButtonElement | undefined;
  const rows: HTMLButtonElement[] = [];

  function focus() {
    focusPending = field.disabled;
    if (focusPending) return;
    field.focus();
    field.select();
  }

  function showResults(show: boolean) {
    results.hidden = !show;
    count.setAttribute('aria-expanded', String(show));
    if (show) active?.scrollIntoView({ block: 'nearest' });
  }

  function showOptions(show: boolean) {
    options.hidden = !show;
    optionsToggle.setAttribute('aria-expanded', String(show));
  }

  function clearResults() {
    results.replaceChildren();
    rows.length = 0;
    active = undefined;
    previous.disabled = next.disabled = count.disabled = true;
    countText.textContent = '0 of 0';
  }

  function readDraft() {
    return { query: field.value, matchCase: matchCase.checked, wholeWord: wholeWord.checked, regex: regex.checked };
  }

  function edit() {
    const draft = readDraft();
    clearResults();
    status.textContent = draft.query ? 'Searching…' : '';
    send({ type: 'pdfutl.searchEdit', draft, revision: ++revision });
  }

  function update(state: PdfSearchState) {
    if (state.revision < revision) return;
    const { draft, matches } = state;
    if (field.value !== draft.query || matchCase.checked !== draft.matchCase ||
        wholeWord.checked !== draft.wholeWord || regex.checked !== draft.regex || rows.length > matches.length) {
      clearResults();
    }
    revision = state.revision;
    field.disabled = false;
    optionsToggle.disabled = false;
    if (field.value !== draft.query) field.value = draft.query;
    if (focusPending) focus();
    matchCase.checked = draft.matchCase;
    wholeWord.checked = draft.wholeWord;
    regex.checked = draft.regex;
    optionsToggle.dataset.active = String(draft.matchCase || draft.wholeWord || draft.regex);
    previous.disabled = next.disabled = count.disabled = !matches.length;
    countText.textContent = `${state.active + 1} of ${matches.length}`;
    status.textContent = state.status;
    const added = document.createDocumentFragment();
    for (let index = rows.length; index < matches.length; index++) {
      const { page, snippet } = matches[index];
      const entry = document.createElement('li');
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'pdf-find-result';
      row.dataset.index = String(index);
      const text = document.createElement('span');
      if (snippet) {
        const mark = document.createElement('mark');
        mark.textContent = snippet.match;
        text.append(snippet.before, mark, snippet.after);
      } else {
        text.textContent = `Match ${index + 1}`;
      }
      row.append(text);
      if (page !== undefined) {
        const label = document.createElement('span');
        label.className = 'pdf-find-page';
        label.textContent = `Page ${page}`;
        row.append(label);
      }
      rows.push(row);
      entry.append(row);
      added.append(entry);
    }
    results.append(added);
    const current = rows[state.active];
    if (current !== active) {
      active?.removeAttribute('aria-current');
      active = current;
      active?.setAttribute('aria-current', 'true');
      if (!results.hidden) active?.scrollIntoView({ block: 'nearest' });
    }
  }

  field.addEventListener('input', edit);
  options.addEventListener('change', edit);
  form.addEventListener('submit', event => event.preventDefault());
  previous.addEventListener('click', () => send({ type: 'pdfutl.searchMove', step: -1 }));
  next.addEventListener('click', () => send({ type: 'pdfutl.searchMove', step: 1 }));
  count.addEventListener('click', () => showResults(Boolean(results.hidden)));
  optionsToggle.addEventListener('click', () => showOptions(Boolean(options.hidden)));
  results.addEventListener('click', event => {
    const row = (event.target as Element).closest<HTMLElement>('[data-index]');
    if (row) send({ type: 'pdfutl.searchSelect', index: Number(row.dataset.index), revision });
  });
  closeButton.addEventListener('click', close);
  pane.addEventListener('keydown', event => {
    if (event.isComposing || event.altKey || event.metaKey) return;
    if (event.code === 'KeyF' && event.ctrlKey && !event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      focus();
    } else if (event.key === 'Escape' && !event.ctrlKey && !event.shiftKey) {
      event.preventDefault();
      if (!options.hidden) showOptions(false);
      else if (!results.hidden && rows.length) showResults(false);
      else { close(); return; }
      field.focus();
    } else if (!event.ctrlKey && event.key === 'Enter' &&
        event.target instanceof HTMLButtonElement && results.contains(event.target)) {
      event.preventDefault();
      const step = event.shiftKey ? -1 : 1;
      const index = (Number(event.target.dataset.index) + step + rows.length) % rows.length;
      rows[index].focus();
      send({ type: 'pdfutl.searchSelect', index, revision });
    } else if (!event.ctrlKey && (event.key === 'F3' || (event.key === 'Enter' && event.target === field))) {
      event.preventDefault();
      send({ type: 'pdfutl.searchMove', step: event.shiftKey ? -1 : event.key === 'Enter' ? 'enter' : 1 });
    }
  });
  clearResults();

  return {
    focus, update,
    header, closeButton,
    showPath(visible: boolean) {
      documentPath.hidden = !visible || !documentPath.textContent;
    },
    setDocument(target: { name: string; path: string } | undefined, carryQuery: boolean): PdfSearchEdit | undefined {
      container.ownerDocument.title = target ? `Find in ${target.name}` : 'Find in PDF';
      filename.textContent = target?.name ?? 'PDF';
      header.title = documentPath.textContent = target?.path ?? '';
      documentPath.hidden = true;
      const transferred = carryQuery ? { draft: readDraft(), revision: ++revision } : undefined;
      field.disabled = optionsToggle.disabled = true;
      status.textContent = !target ? 'No PDF selected' : transferred?.draft.query ? 'Searching…' : '';
      showOptions(false);
      showResults(true);
      clearResults();
      return transferred;
    },
  };
}
