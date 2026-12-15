import type { PdfTextSnippet } from './pdfSearchProtocol.js';

export function setPdfSnippet(element: HTMLElement, snippet: PdfTextSnippet | undefined, fallback: string) {
  if (!snippet) {
    element.textContent = fallback;
    return;
  }
  const mark = globalThis.document.createElement('mark');
  mark.textContent = snippet.match;
  const before = globalThis.document.createElement('span');
  const after = globalThis.document.createElement('span');
  before.className = after.className = 'pdf-snippet-context';
  before.textContent = snippet.before;
  after.textContent = snippet.after;
  element.replaceChildren(before, mark, after);
}

export function createPdfToolForm(container: HTMLElement, prefix: string, tool: string, close: () => void) {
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
  const pane = element('main', 'pdf-search-window');
  const header = element('header', 'pdf-find-titlebar');
  const caption = element('span', 'pdf-find-document');
  const filename = element('span', 'pdf-find-filename');
  const closeButton = button('pdf-find-close', '×', 'Close ' + tool);
  const documentPath = element('span', 'pdf-find-path');
  documentPath.setAttribute('role', 'tooltip');
  documentPath.hidden = true;
  caption.append(element('span', '', prefix), filename);
  header.append(caption, closeButton, documentPath);

  const body = element('div', 'pdf-find-body');
  pane.append(header, body);
  container.append(pane);
  closeButton.addEventListener('click', close);
  return {
    element, button, pane, body, header, closeButton,
    showPath(visible: boolean) { documentPath.hidden = !visible || !documentPath.textContent; },
    setTitle(target?: { name: string; path: string }) {
      filename.textContent = target?.name ?? 'PDF';
      container.ownerDocument.title = prefix + ' ' + filename.textContent;
      header.title = documentPath.textContent = target?.path ?? '';
      documentPath.hidden = true;
    },
  };
}
