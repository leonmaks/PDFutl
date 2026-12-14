import { createHash, randomBytes } from 'node:crypto';
import { userInfo } from 'node:os';
import { basename } from 'node:path';
import * as vscode from 'vscode';
import { isPdfAnnotationActivity, isPdfAnnotationId, isPdfAnnotationUndo, isPdfFragment, isPdfReadingPosition, isSavedThreadEntry, isSavedPdfCommentEdit, isSavedPdfHighlight, openAnnotationActivityCommand, type PdfFragment } from './pdfAnnotationActivity';
import { PdfHistory, samePdfFile } from './pdfHistory';
import { registerPinnedFolders } from './pinnedFolders';
import type { HostMessage, PdfViewCommand, ViewerMessage } from './protocol';
import type { PdfDocumentCommentRow } from './pdfCommentsProtocol';

const pendingHistoryWrites = new Set<Promise<void>>();

function trackHistoryWrite(write: Promise<void>): Promise<void> {
  pendingHistoryWrites.add(write);
  return write.finally(() => pendingHistoryWrites.delete(write));
}

function currentUserName(): string {
  try {
    return userInfo().username.trim() || 'Unknown user';
  } catch {
    return process.env.USERNAME?.trim() || process.env.USER?.trim() || 'Unknown user';
  }
}

interface PdfDocumentView {
  readonly uri: vscode.Uri;
  loaded: boolean;
  pendingFind?: boolean;
  pendingComments?: boolean;
}

class PdfViewer implements vscode.CustomReadonlyEditorProvider {
  private readonly panels = new Map<vscode.WebviewPanel, PdfDocumentView>();
  private readonly saving = new Set<vscode.WebviewPanel>();
  private readonly exportingComments = new Set<vscode.WebviewPanel>();
  private pendingFragment?: { uri: vscode.Uri; fragment: PdfFragment };
  constructor(private readonly extensionUri: vscode.Uri, private readonly history: PdfHistory, private readonly state: vscode.Memento) {}

  openCustomDocument(uri: vscode.Uri): vscode.CustomDocument {
    return { uri, dispose() {} };
  }

  sendToActiveView(message: PdfViewCommand): void {
    const active = [...this.panels].find(([candidate]) => candidate.active);
    if (!active) return;
    const [panel, view] = active;
    if (!view.loaded) {
      if (message.type === 'focusFind') view.pendingFind = true;
      if (message.type === 'openDocumentComments') view.pendingComments = true;
      return;
    }
    if (message.type !== 'undoAnnotation') panel.reveal(undefined, false);
    void panel.webview.postMessage(message);
  }

  saveActiveCopy() {
    const active = [...this.panels].find(([panel]) => panel.active);
    if (active?.[0].viewColumn) return this.saveAs(active[1].uri, active[0].viewColumn);
    return false;
  }

  async saveAs(uri: vscode.Uri, viewColumn: number): Promise<boolean> {
    const panel = [...this.panels].find(([candidate, document]) =>
      candidate.viewColumn === viewColumn && document.loaded && samePdfFile(document.uri, uri))?.[0];
    if (!panel) {
      void vscode.window.showWarningMessage('Open the PDF before saving a copy.');
      return false;
    }
    if (this.saving.has(panel)) return false;
    this.saving.add(panel);
    try {
      const location = await this.history.saveLocation(uri);
      const copy = vscode.Uri.joinPath(location, '..', `${basename(location.path).replace(/\.pdf$/i, '')} (review).pdf`);
      const target = await vscode.window.showSaveDialog({
        defaultUri: copy,
        filters: { 'PDF': ['pdf'] },
        title: 'Save PDF Copy with Annotations',
      });
      if (!target || !this.panels.has(panel)) return false;
      if (samePdfFile(target, uri)) throw new Error('Choose a different filename for the annotated copy.');

      const bytes = await this.requestExport(panel);
      if (!bytes) return false;
      await vscode.workspace.fs.writeFile(target, bytes);
      try {
        await trackHistoryWrite(this.history.recordCopy(uri, target, bytes));
      } catch (error) {
        console.error('PDF copy history:', error);
        void vscode.window.showWarningMessage('The PDF copy was saved. Timeline could not record this version.');
      }
      vscode.window.setStatusBarMessage('Saved PDF copy · ' + basename(target.fsPath), 5000);
      if (this.panels.has(panel)) {
        void panel.webview.postMessage({ type: 'saved', name: basename(target.path) } satisfies HostMessage);
      }
      return true;
    } catch (error) {
      void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      this.saving.delete(panel);
    }
  }

  private requestExport(panel: vscode.WebviewPanel): Promise<Uint8Array | undefined> {
    const requestId = randomBytes(16).toString('hex');
    return new Promise((resolve, reject) => {
      const subscriptions: vscode.Disposable[] = [];
      const finish = (bytes?: Uint8Array, error?: unknown) => {
        for (const subscription of subscriptions) subscription.dispose();
        if (error) reject(error);
        else resolve(bytes);
      };
      subscriptions.push(
        panel.onDidDispose(() => finish()),
        panel.webview.onDidReceiveMessage((message: ViewerMessage) => {
          if (message.type === 'ready') finish();
          if (message.type === 'exportedPdf' && message.requestId === requestId) {
            if (message.bytes instanceof ArrayBuffer) finish(new Uint8Array(message.bytes));
            else finish(undefined, new Error('The PDF viewer returned an invalid copy.'));
          }
          if (message.type === 'exportFailed' && message.requestId === requestId) {
            finish(undefined, new Error(message.message));
          }
        }),
      );
      void panel.webview.postMessage({ type: 'exportPdf', requestId } satisfies HostMessage).then(sent => {
        if (!sent) finish(undefined, new Error('Could not reach the PDF viewer.'));
      }, error => finish(undefined, error));
    });
  }

  async revealFragment(uri: vscode.Uri, fragment: PdfFragment): Promise<void> {
    const request = { uri, fragment };
    this.pendingFragment = request;
    if (this.deliverFragment()) return;
    try {
      await vscode.commands.executeCommand('vscode.openWith', uri, 'pdfutl.viewer', { preview: false });
      this.deliverFragment();
    } catch (error) {
      if (this.pendingFragment === request) this.pendingFragment = undefined;
      throw error;
    }
  }

  private async exportComments(panel: vscode.WebviewPanel, uri: vscode.Uri, rows: readonly PdfDocumentCommentRow[]) {
    if (this.exportingComments.has(panel) || !Array.isArray(rows) || !rows.length) return;
    this.exportingComments.add(panel);
    try {
      const location = await this.history.saveLocation(uri);
      const target = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.joinPath(location, '..', `${basename(location.path).replace(/\.pdf$/i, '')} (comments).json`),
        filters: { JSON: ['json'] },
        title: 'Выгрузить комментарии в файл',
      });
      if (!target) return;
      if (!/\.json$/i.test(target.path) || samePdfFile(target, uri)) {
        throw new Error('Укажите имя файла с расширением .json.');
      }
      const comments = rows.map(({ key, threadKey, page, text, author, createdAt, editedAt, resolved, snippet }) =>
        ({ id: key, threadId: threadKey, page, text, author, createdAt, editedAt, resolved, fragment: snippet ?? null }));
      const contents = JSON.stringify({ document: basename(uri.path), comments }, null, 2) + '\n';
      await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(contents));
      vscode.window.setStatusBarMessage('Комментарии выгружены · ' + basename(target.path), 5000);
    } catch (error) {
      void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      this.exportingComments.delete(panel);
    }
  }

  private deliverFragment(): boolean {
    const request = this.pendingFragment;
    if (!request) return false;
    for (const [panel, document] of this.panels) {
      if (!panel.active || !document.loaded || !samePdfFile(document.uri, request.uri)) continue;
      this.pendingFragment = undefined;
      void panel.webview.postMessage({ type: 'revealFragment', fragment: request.fragment } satisfies HostMessage);
      return true;
    }
    return false;
  }

  resolveCustomEditor(document: vscode.CustomDocument, panel: vscode.WebviewPanel & { pdfutlExplicitOpen?: boolean }): void {
    const documentView: PdfDocumentView = { uri: document.uri, loaded: false };
    this.panels.set(panel, documentView);
    const viewListener = panel.onDidChangeViewState(() => this.deliverFragment());
    const { webview } = panel;
    const dist = vscode.Uri.joinPath(this.extensionUri, 'dist');
    const asset = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(dist, name));
    webview.options = { enableScripts: true, localResourceRoots: [dist] };

    const post = (message: HostMessage) => webview.postMessage(message);
    const name = basename(document.uri.path);
    let revision: string | undefined;
    let recordOpen = panel.pdfutlExplicitOpen === true;
    const listener = webview.onDidReceiveMessage(async (message: ViewerMessage) => {
      try {
        switch (message.type) {
          case 'openAnotherPdf':
            if (panel.active) await vscode.commands.executeCommand('workbench.action.files.openFile');
            break;
          case 'saveAnnotatedCopy':
            if (panel.active && panel.viewColumn) await this.saveAs(document.uri, panel.viewColumn);
            break;
          case 'exportComments':
            if (panel.active && documentView.loaded) await this.exportComments(panel, document.uri, message.rows);
            break;
          case 'requestReadingHint':
            if (panel.active && !this.state.get('readingHintSeen') && vscode.workspace.getConfiguration('pdfutl').get('showReadingShortcut', true)) {
              await this.state.update('readingHintSeen', true);
              await post({ type: 'showReadingHint' });
            }
            break;
          case 'ready': {
            documentView.loaded = false;
            const bytes = await vscode.workspace.fs.readFile(document.uri);
            revision = createHash('sha256').update(bytes).digest('hex');
            let annotations: Awaited<ReturnType<PdfHistory['readAnnotations']>> = { highlights: [], commentEdits: [], threadEntries: [] };
            try {
              annotations = await this.history.readAnnotations(document.uri, revision);
            } catch (error) {
              console.error('PDF annotation restore:', error);
              void vscode.window.showWarningMessage('Could not read annotations saved in the PDFutl profile.');
            }
            await post({ type: 'open', nativeThreads: true, name, bytes: Uint8Array.from(bytes).buffer,
              user: this.history.user, ...annotations });
            break;
          }
          case 'opened':
            if (revision && !documentView.loaded) {
              documentView.loaded = true;
              if (documentView.pendingFind) {
                documentView.pendingFind = false;
                if (panel.active) void post({ type: 'focusFind' });
              }
              if (documentView.pendingComments) {
                documentView.pendingComments = false;
                if (panel.active) void post({ type: 'openDocumentComments' });
              }
              if (recordOpen) {
                recordOpen = false;
                void trackHistoryWrite(this.history.recordOpen(document.uri)).catch(error => console.error('PDF opening history:', error));
              }
              this.deliverFragment();
            }
            break;
          case 'toggleFullscreen':
          case 'exitFullscreen':
            if (panel.active) await vscode.commands.executeCommand(message.type === 'toggleFullscreen'
              ? 'workbench.action.toggleFullScreen' : 'pdfutl.exitFullscreen');
            break;
          case 'toggleCleanReading':
            if (panel.active) await vscode.commands.executeCommand('pdfutl.toggleCleanReading');
            break;
          case 'annotationSaved': {
            if (!isPdfAnnotationId(message.id)) break;
            try {
              if (!revision || !documentView.loaded) throw new Error('The PDF revision is unavailable.');
              const { activity, id } = message;
              if (isPdfAnnotationUndo(activity)) {
                await trackHistoryWrite(this.history.recordAnnotation(document.uri, revision, id, activity));
              } else {
                const highlights = Array.isArray(message.highlights) && message.highlights.length > 0 &&
                  message.highlights.every(isSavedPdfHighlight) ? message.highlights : undefined;
                const edit = message.commentEdit && { ...message.commentEdit, editor: this.history.user };
                const commentEdit = isSavedPdfCommentEdit(edit) ? edit : undefined;
                const threadEntry = isSavedThreadEntry(message.threadEntry) ? message.threadEntry : undefined;
                const batch = message.commentBatch;
                const edits = batch?.edits.map(item => ({ ...item, editor: this.history.user }));
                const commentBatch = activity.kind === 'commentsDeleted' && edits?.every(isSavedPdfCommentEdit) &&
                  batch?.entries.every(isSavedThreadEntry) ? { edits, entries: batch.entries } : undefined;
                if (!isPdfAnnotationActivity(activity) || (!highlights && !commentEdit && !threadEntry && !commentBatch)) throw new Error('Invalid annotation change.');
                await trackHistoryWrite(this.history.recordAnnotation(document.uri, revision, id, activity, highlights, commentEdit,
                  message.updatesHighlight === true ? true : undefined, threadEntry, commentBatch));
              }
            } catch (error) {
              console.error('PDF annotation save:', error);
              await post({ type: 'annotationSaveResult', id: message.id, error: 'Could not save this change in the PDFutl profile.' });
              break;
            }
            const deleted = message.activity.kind === 'commentDeleted';
            const deletedCount = message.activity.kind === 'commentsDeleted' ? message.activity.count : undefined;
            const showStorageHint = !deleted && !deletedCount && message.activity.kind !== 'undo' && !this.state.get('annotationHintSeen') &&
              vscode.workspace.getConfiguration('pdfutl').get('showAnnotationStorageHint', true);
            if (showStorageHint) void this.state.update('annotationHintSeen', true);
            await post({ type: 'annotationSaveResult', id: message.id, deleted, deletedCount, showStorageHint });
            break;
          }
          case 'readingPosition':
            if (documentView.loaded && isPdfReadingPosition(message.position)) {
              void trackHistoryWrite(this.history.recordReadingPosition(document.uri, message.position))
                .catch(error => console.error('PDF reading position:', error));
            }
            break;
          case 'openError':
            console.error(`PDF viewer: ${message.message}`);
            break;
        }
      } catch (error) {
        await post({ type: 'error', name, retryable: error instanceof vscode.FileSystemError, message: error instanceof Error ? error.message : String(error) });
      }
    });

    panel.onDidDispose(() => {
      this.panels.delete(panel);
      viewListener.dispose();
      listener.dispose();
    });
    const nonce = randomBytes(16).toString('base64');
    webview.html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}' 'wasm-unsafe-eval'; worker-src blob:; style-src ${webview.cspSource} 'unsafe-inline'; img-src ${webview.cspSource} blob: data:; connect-src ${webview.cspSource};">
  <style>html { background: var(--vscode-editor-background, #242424); }</style>
  <link rel="stylesheet" href="${asset('viewer.css')}">
  <title>PDF Viewer</title>
</head>
<body>
  <div id="app" data-worker="${asset('pdf-worker.js')}" data-wasm="${asset('pdfium.wasm')}"></div>
  <script nonce="${nonce}" src="${asset('viewer.js')}"></script>
</body>
</html>`;
  }
}

export function activate(context: vscode.ExtensionContext): void {
  registerPinnedFolders(context);
  const history = new PdfHistory(context.globalStorageUri, currentUserName());
  const provider = new PdfViewer(context.extensionUri, history, context.globalState);
  const viewCommands: Record<string, PdfViewCommand> = {
    find: { type: 'focusFind' },
    findNext: { type: 'moveSearch', direction: 1 },
    findPrevious: { type: 'moveSearch', direction: -1 },
    zoomIn: { type: 'zoomPdf', action: 'in' },
    zoomOut: { type: 'zoomPdf', action: 'out' },
    actualSize: { type: 'zoomPdf', action: 'actualSize' },
    fitPage: { type: 'zoomPdf', action: 'fitPage' },
    toggleResolvedComments: { type: 'toggleResolvedComments' },
    openDocumentComments: { type: 'openDocumentComments' },
    addComment: { type: 'addComment' },
    highlightSelection: { type: 'highlightSelection' },
    togglePageComments: { type: 'togglePageComments' },
    undoAnnotation: { type: 'undoAnnotation' },
  };
  context.subscriptions.push(
    history,
    vscode.commands.registerCommand('pdfutl.saveAnnotatedCopy', () => provider.saveActiveCopy()),
    vscode.commands.registerCommand('pdfutl.pdfShortcuts', () => vscode.commands.executeCommand('workbench.action.openGlobalKeybindings', 'pdfutl.')),
    vscode.commands.registerCommand('pdfutl.pdfSettings', () => vscode.commands.executeCommand('workbench.action.openSettings', '@ext:pdfutl.pdfutl-viewer')),
    ...Object.entries(viewCommands).map(([command, message]) =>
      vscode.commands.registerCommand(`pdfutl.${command}`, () => provider.sendToActiveView(message))),
    vscode.commands.registerCommand('pdfutl.saveAs', (uri: unknown, viewColumn: unknown) => {
      if (uri instanceof vscode.Uri && typeof viewColumn === 'number') return provider.saveAs(uri, viewColumn);
      return false;
    }),
    vscode.commands.registerCommand(openAnnotationActivityCommand, (resource: unknown, fragment: unknown) => {
      const uri = typeof resource === 'string' && resource.startsWith('file:') ? vscode.Uri.parse(resource) : resource;
      if (uri instanceof vscode.Uri && uri.scheme === 'file' && /\.pdf$/i.test(uri.path) && isPdfFragment(fragment)) {
        return provider.revealFragment(uri, fragment);
      }
    }),
    vscode.window.registerCustomEditorProvider('pdfutl.viewer', provider, {
      supportsMultipleEditorsPerDocument: true,
      webviewOptions: { retainContextWhenHidden: true },
    }),
  );
  void openStartupPdfs().catch(error => console.error('PDF startup:', error));
}

export async function deactivate(): Promise<void> {
  await Promise.allSettled(pendingHistoryWrites);
}

async function openStartupPdfs(): Promise<void> {
  // A local file passed to Code-OSS can open before editor contributions are ready.
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      if (tab.isDirty || !(tab.input instanceof vscode.TabInputText) || !/\.pdf$/i.test(tab.input.uri.path)) continue;
      await vscode.commands.executeCommand('vscode.openWith', tab.input.uri, 'pdfutl.viewer', {
        viewColumn: group.viewColumn,
        preserveFocus: !tab.isActive,
        preview: false,
      });
      await vscode.window.tabGroups.close(tab, true);
    }
  }
}
