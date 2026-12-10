import { basename } from 'node:path';
import * as vscode from 'vscode';
import { formatPdfTimelineDate } from './pdfTimelineDate';

const viewId = 'pdfutl.pinnedFolders';
const storageKey = 'pinnedFolders';
const preferencesKey = 'pinnedFolderPreferences';

type EntryKind = 'pin' | 'folder' | 'pdf';
type SortField = 'name' | 'date';
type SortOrder = `${SortField}-${'asc' | 'desc'}`;
type Preferences = { readonly sort?: SortOrder; readonly showDates?: boolean };

class Entry extends vscode.TreeItem {
  readonly id: string;
  readonly name: string;

  constructor(readonly uri: vscode.Uri, readonly kind: EntryKind, readonly parent?: Entry) {
    const name = basename(uri.fsPath) || uri.fsPath;
    super(name, kind === 'pdf'
      ? vscode.TreeItemCollapsibleState.None
      : vscode.TreeItemCollapsibleState.Collapsed);
    this.name = name;
    this.id = parent ? `${parent.id}/${encodeURIComponent(name)}` : encodeURIComponent(uri.toString());
    this.resourceUri = uri;
    this.tooltip = uri.fsPath;
    this.iconPath = kind === 'pdf' ? vscode.ThemeIcon.File : vscode.ThemeIcon.Folder;
    if (kind === 'pin') this.contextValue = 'pdfutl.pinnedRoot';
    if (kind === 'pdf') {
      this.command = {
        command: 'vscode.openWith', title: 'Open PDF', arguments: [uri, 'pdfutl.viewer', { preview: false }],
      };
    }
  }
}

class PinnedFolders implements vscode.TreeDataProvider<vscode.TreeItem>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  private preferences: Preferences;

  constructor(private readonly state: vscode.Memento) {
    this.preferences = state.get<{ readonly section?: Preferences }>(preferencesKey)?.section ?? {};
  }

  getTreeItem(entry: vscode.TreeItem): vscode.TreeItem { return entry; }

  async getChildren(entry?: vscode.TreeItem): Promise<vscode.TreeItem[]> {
    if (!entry) return this.sortEntries(this.paths.map(path => new Entry(vscode.Uri.file(path), 'pin')));
    if (!(entry instanceof Entry) || entry.kind === 'pdf') return [];
    let children: [string, vscode.FileType][];
    try {
      children = await vscode.workspace.fs.readDirectory(entry.uri);
    } catch (error) {
      const unavailable = new vscode.TreeItem('Folder unavailable');
      unavailable.tooltip = error instanceof Error ? error.message : String(error);
      return [unavailable];
    }
    const entries: Entry[] = [];
    for (const [name, type] of children) {
      const uri = vscode.Uri.joinPath(entry.uri, name);
      if (type & vscode.FileType.Directory) entries.push(new Entry(uri, 'folder', entry));
      else if ((type & vscode.FileType.File) && /\.pdf$/i.test(name)) entries.push(new Entry(uri, 'pdf', entry));
    }
    return this.sortEntries(entries);
  }

  private async sortEntries(entries: Entry[]): Promise<Entry[]> {
    const sort = this.preferences.sort ?? 'name-asc';
    const sortByDate = sort.startsWith('date');
    const direction = sort.endsWith('desc') ? -1 : 1;
    const showDates = this.sectionShowsDates;
    const rows = await Promise.all(entries.map(async entry => {
      const info = (showDates || sortByDate) ? await vscode.workspace.fs.stat(entry.uri).then(result => result, () => undefined) : undefined;
      const timestamp = info?.mtime;
      const date = showDates && timestamp !== undefined ? formatPdfTimelineDate(timestamp) : undefined;
      entry.description = date;
      entry.accessibilityInformation = { label: date ? `${entry.name}, ${date}` : entry.name };
      return { entry, timestamp };
    }));
    rows.sort((a, b) => {
      const group = Number(a.entry.kind === 'pdf') - Number(b.entry.kind === 'pdf');
      if (group) return group;
      if (sortByDate) {
        if (a.timestamp === undefined && b.timestamp !== undefined) return 1;
        if (b.timestamp === undefined && a.timestamp !== undefined) return -1;
        if (a.timestamp !== undefined && b.timestamp !== undefined && a.timestamp !== b.timestamp) {
          return direction * (a.timestamp - b.timestamp);
        }
      }
      const byName = this.collator.compare(a.entry.name, b.entry.name) || a.entry.name.localeCompare(b.entry.name);
      return sortByDate ? byName : direction * byName;
    });
    return rows.map(row => row.entry);
  }

  getParent(entry: vscode.TreeItem): Entry | undefined { return entry instanceof Entry ? entry.parent : undefined; }

  async updateSort(sort: SortOrder): Promise<void> { await this.updateOptions({ sort }); }

  async find(view: vscode.TreeView<vscode.TreeItem>): Promise<void> {
    type Result = vscode.QuickPickItem & { entry: Entry };
    const picker = vscode.window.createQuickPick<Result>();
    picker.title = 'Find file in pinned folders';
    picker.placeholder = 'Search PDF filenames';
    picker.matchOnDescription = true;
    picker.busy = true;
    let closed = false;
    picker.onDidHide(() => { closed = true; picker.dispose(); });
    picker.onDidAccept(async () => {
      const result = picker.selectedItems[0];
      if (!result) return;
      picker.hide();
      try {
        await view.reveal(result.entry, { select: true, expand: false });
        await vscode.commands.executeCommand('vscode.openWith', result.entry.uri, 'pdfutl.viewer', { preview: false });
      } catch (error) {
        void vscode.window.showWarningMessage('Could not open ' + result.entry.uri.fsPath + '. ' + String(error));
      }
    });
    picker.show();
    const folders = this.paths.map(path => new Entry(vscode.Uri.file(path), 'pin'));
    const seen = new Set<string>();
    const results: Result[] = [];
    let failed = 0, published = 0, lastUpdate = 0;
    for (let i = 0; i < folders.length && !closed; i++) {
      const folder = folders[i];
      const key = this.pathKey(folder.uri.fsPath);
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        const children = await vscode.workspace.fs.readDirectory(folder.uri);
        for (const [name, type] of children) {
          const uri = vscode.Uri.joinPath(folder.uri, name);
          if ((type & vscode.FileType.Directory) && !(type & vscode.FileType.SymbolicLink)) folders.push(new Entry(uri, 'folder', folder));
          else if ((type & vscode.FileType.File) && /\.pdf$/i.test(name)) {
            results.push({ label: name, description: folder.uri.fsPath, entry: new Entry(uri, 'pdf', folder) });
          }
        }
      } catch { failed++; }
      if (!closed && published !== results.length && Date.now() - lastUpdate > 150) {
        picker.items = results.slice(); published = results.length; lastUpdate = Date.now();
      }
    }
    if (closed) return;
    picker.items = results;
    picker.busy = false;
    picker.title = failed ? 'Find file in pinned folders · incomplete (' + failed + ' unavailable)' : 'Find file in pinned folders';
    if (!results.length) picker.placeholder = failed ? 'No PDFs found in the accessible folders' : 'No PDF files in pinned folders';
  }

  async toggleDates(): Promise<void> {
    await this.updateOptions({ showDates: !this.sectionShowsDates });
  }

  private async updateOptions(changes: Preferences): Promise<void> {
    this.preferences = { ...this.preferences, ...changes };
    this.refresh();
    await Promise.all([
      this.state.update(preferencesKey, { section: this.preferences }),
      this.updateSectionContext(),
    ]);
  }

  async updateSectionContext(): Promise<void> {
    await Promise.all([
      vscode.commands.executeCommand('setContext', `${viewId}.sort`, this.preferences.sort ?? 'name-asc'),
      vscode.commands.executeCommand('setContext', `${viewId}.showDates`, this.sectionShowsDates),
    ]);
  }

  private get sectionShowsDates(): boolean { return this.preferences.showDates ?? true; }

  async pin(): Promise<void> {
    const selected = await vscode.window.showOpenDialog({
      title: 'Pin folders for PDFs', openLabel: 'Pin', canSelectFolders: true, canSelectFiles: false, canSelectMany: true,
    });
    if (!selected?.length) return;

    const paths = new Map(this.paths.map(path => [this.pathKey(path), path]));
    for (const uri of selected) {
      const key = this.pathKey(uri.fsPath);
      if (!paths.has(key)) paths.set(key, uri.fsPath);
    }
    await this.state.update(storageKey, [...paths.values()]);
    this.refresh();
  }

  async unpin(entry: Entry): Promise<void> {
    const key = this.pathKey(entry.uri.fsPath);
    await this.state.update(storageKey, this.paths.filter(path => this.pathKey(path) !== key));
    this.refresh();
  }

  refresh(): void { this.changed.fire(); }

  dispose(): void { this.changed.dispose(); }

  private get paths(): string[] { return this.state.get<string[]>(storageKey, []); }

  private pathKey(path: string): string { return process.platform === 'win32' ? path.toLowerCase() : path; }
}

export function registerPinnedFolders(context: vscode.ExtensionContext): void {
  const provider = new PinnedFolders(context.globalState);
  const view = vscode.window.createTreeView(viewId, { treeDataProvider: provider });
  void provider.updateSectionContext();
  context.subscriptions.push(
    provider,
    view,
    vscode.commands.registerCommand('pdfutl.findPinnedFile', () => provider.find(view)),
    vscode.commands.registerCommand('pdfutl.pinFolder', () => provider.pin()),
    vscode.commands.registerCommand('pdfutl.unpinFolder', (entry: unknown) => {
      if (entry instanceof Entry && entry.kind === 'pin') return provider.unpin(entry);
    }),
    vscode.commands.registerCommand('pdfutl.refreshPinnedFolders', () => provider.refresh()),
    ...(['name-asc', 'name-desc', 'date-desc', 'date-asc'] as const).map(sort =>
      vscode.commands.registerCommand('pdfutl.sortPinned.' + sort, () => provider.updateSort(sort))),
    vscode.commands.registerCommand('pdfutl.togglePinnedDatesInSection', () => provider.toggleDates()),
  );
}
