import { createPdfToolForm } from './pdfToolForm.js';
import type { PdfSearchEdit, PdfSearchRequest, PdfSearchState } from './pdfSearchProtocol.js';

export function createPdfSearchForm(container: HTMLElement, send: (message: PdfSearchRequest) => void, close: () => void) {
  const document = globalThis.document;
  const shell = createPdfToolForm(container, 'Find in', 'search', close);
  const { element, button, pane, body } = shell;
  function checkbox(name: string, text: string) {
    const label = element('label');
    const input = element('input');
    input.type = 'checkbox';
    input.name = name;
    label.append(input, text);
    return { label, input };
  }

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
  const optionsToggle = button('pdf-find-options-toggle', '', 'Search options');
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
    const enabled = [caseOption, wordOption, regexOption].filter(o => o.input.checked).map(o => o.label.textContent);
    optionsToggle.dataset.active = String(enabled.length > 0);
    if (enabled.length) optionsToggle.dataset.count = String(enabled.length);
    else delete optionsToggle.dataset.count;
    optionsToggle.title = enabled.length ? 'Search options · ' + enabled.join(', ') : 'Search options';
    optionsToggle.setAttribute('aria-description', optionsToggle.title);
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
  container.ownerDocument.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) close();
  }, true);
  pane.addEventListener('keydown', event => {
    if (event.isComposing || event.altKey || event.metaKey) return;
    if (event.code === 'KeyF' && event.ctrlKey && !event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      focus();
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
    ...shell,
    setDocument(target: { name: string; path: string } | undefined, carryQuery: boolean): PdfSearchEdit | undefined {
      shell.setTitle(target);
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
