import { BroadcastDataChannel } from '../../../../base/browser/broadcast.js';
import { getZoomFactor } from '../../../../base/browser/browser.js';
import { disposableWindowInterval, getActiveWindow } from '../../../../base/browser/dom.js';
import { mainWindow } from '../../../../base/browser/window.js';
import { DeferredPromise, raceTimeout } from '../../../../base/common/async.js';
import { Color } from '../../../../base/common/color.js';
import { onUnexpectedError } from '../../../../base/common/errors.js';
import { Disposable, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { FocusMode, INativeHostService } from '../../../../platform/native/common/native.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { editorBackground } from '../../../../platform/theme/common/colors/editorColors.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { Verbosity } from '../../../common/editor.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { WebviewInput } from '../../../contrib/webviewPanel/browser/webviewEditorInput.js';
import { IAuxiliaryWindow, IAuxiliaryWindowOpenOptions, IAuxiliaryWindowService } from '../../../services/auxiliaryWindow/browser/auxiliaryWindowService.js';
import { IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IHostService } from '../../../services/host/browser/host.js';
import { createPdfSearchForm } from './pdfSearchForm.js';
import type { PdfSearchMessage, PdfSearchRequest, PdfSearchState } from './pdfSearchProtocol.js';
import { createPdfCommentsForm } from './pdfCommentsForm.js';
import type { PdfCommentsState, PdfCommentsMessage, PdfCommentsRequest } from './pdfCommentsProtocol.js';

import { createPdfThreadForm, type ThreadUpdate } from './pdfThreadForm.js';
import type { PdfThreadRequest, PdfThreadMessage } from './pdfCommentsProtocol.js';

type ToolRequest = PdfSearchRequest | PdfCommentsRequest | PdfThreadRequest;
type ToolMessage = PdfSearchMessage | PdfCommentsMessage | PdfThreadMessage;
type ToolForm<S, R> = Pick<ReturnType<typeof createPdfSearchForm>, 'focus' | 'header' | 'closeButton' | 'showPath'> & {
	update(state: S): void;
	connect(target: DocumentTarget['pdf'], carry: boolean): R;
};
interface Tool<R extends ToolRequest, S> {
	name: string;
	open: string;
	ready: string;
	readState(message: ToolMessage): S | undefined;
	readyToShow?(state: S): boolean;
	disconnect: R;
	connection(request: R, previous: R | undefined): R | undefined;
	form(container: HTMLElement, send: (message: R) => void, close: () => void, fit: (height: number) => void): ToolForm<S, R>;
}
const searchTool: Tool<PdfSearchRequest, PdfSearchState> = {
	name: 'search', open: 'pdfutl.openSearch', ready: 'pdfutl.searchReady',
	readState: m => m.type === 'pdfutl.searchState' ? m.state : undefined,
	disconnect: { type: 'pdfutl.searchSync', active: false },
	connection(request, previous) {
		if (request.type === 'pdfutl.searchSync') return request.active ? request : undefined;
		if (previous?.type === 'pdfutl.searchSync' && request.type === 'pdfutl.searchEdit') {
			return { ...previous, edit: { draft: request.draft, revision: request.revision } };
		}
		return previous;
	},
	form(container, send, close) {
		const form = createPdfSearchForm(container, send, close);
		return { ...form, connect: (target, carry) => ({ type: 'pdfutl.searchSync', active: true, edit: form.setDocument(target, carry) }) };
	},
};
function createCommentsTool(storage: IStorageService): Tool<PdfCommentsRequest, PdfCommentsState> {
	const key = 'pdfutl.comments.showExtendedFragment';
	return {
		name: 'comments', open: 'pdfutl.openComments', ready: 'pdfutl.commentsReady',
		readState: m => m.type === 'pdfutl.commentsState' ? m.state : undefined,
		readyToShow: state => !state.rows.length || state.exportReady,
		disconnect: { type: 'pdfutl.commentsSync', active: false },
		connection: (request, previous) => request.type === 'pdfutl.commentsSync' ? (request.active ? request : undefined) : previous,
		form(container, send, close) {
			const showExtendedFragment = storage.getBoolean(key, StorageScope.PROFILE, true);
			const form = createPdfCommentsForm(container, send, close, showExtendedFragment,
				checked => storage.store(key, checked, StorageScope.PROFILE, StorageTarget.USER));
			return { ...form, connect(target) { form.setDocument(target); return { type: 'pdfutl.commentsSync', active: true }; } };
		},
	};
}
const threadTool: Tool<PdfThreadRequest, ThreadUpdate> = {
	name: 'thread', open: 'pdfutl.openThread', ready: 'pdfutl.threadReady',
	readState: m => m.type === 'pdfutl.threadState' ? m.state : undefined,
	disconnect: { type: 'pdfutl.threadSync', active: false },
	connection: (request, previous) => request.type === 'pdfutl.threadSync' ? (request.active ? request : undefined) : previous,
	form(container, send, close, fit) {
		const form = createPdfThreadForm(container, send, close, fit);
		return { ...form, connect(target) { form.setTitle(target); return { type: 'pdfutl.threadSync', active: true }; } };
	},
};
type DocumentTarget = { workbench: number; owner: number; pdf?: { id: number; name: string; path: string } };
type ToolEvent<R, S> =
	| { type: 'activate' | 'raise'; target: DocumentTarget }
	| { type: 'request'; target: DocumentTarget; request: R }
	| { type: 'state'; target: DocumentTarget; state: S };

function sameTarget(first: DocumentTarget | undefined, second: DocumentTarget | undefined) {
	return first?.workbench === second?.workbench && first?.owner === second?.owner && first?.pdf?.id === second?.pdf?.id;
}

class PdfDocumentWindow<R extends ToolRequest, S> extends Disposable {
	private readonly channel: BroadcastDataChannel<ToolEvent<R, S>>;
	private readonly listener = this._register(new MutableDisposable());
	private activeInput?: WebviewInput;
	private activePdf?: DocumentTarget['pdf'];
	private nextPdfId = 0;
	private connection?: R;

	private wanted?: DocumentTarget;
	private bound?: DocumentTarget;
	private opening?: Promise<void>;
	private current?: { auxiliary: IAuxiliaryWindow; form: ToolForm<S, R>; initialState: DeferredPromise<void>; presented: boolean };
	private bounds?: IAuxiliaryWindowOpenOptions['bounds'];

	constructor(
		private readonly tool: Tool<R, S>,
		@IEditorService editors: IEditorService,
		@IEditorGroupsService private readonly groups: IEditorGroupsService,
		@IAuxiliaryWindowService private readonly auxiliaryWindows: IAuxiliaryWindowService,
		@IHostService private readonly host: IHostService,
		@INativeHostService private readonly nativeHost: INativeHostService,
		@IThemeService private readonly theme: IThemeService,
	) {
		super();
		this.channel = this._register(new BroadcastDataChannel<ToolEvent<R, S>>('pdfutl.' + tool.name));
		const refresh = () => {
			const editor = editors.activeEditor;
			const input = editor instanceof WebviewInput && editor.viewType === 'pdfutl.viewer' ? editor : undefined;
			this.setActiveInput(input);
			if (host.hasFocus && this.isEditorWindow(getActiveWindow().vscodeWindowId)) this.announceActive();
		};
		this._register(this.channel.onDidReceiveData(event => this.receive(event)));
		this._register(editors.onDidActiveEditorChange(refresh));
		this._register(host.onDidChangeActiveWindow(id => {
			if (this.isEditorWindow(id)) this.announceActive();
		}));
		refresh();
	}

	private isEditorWindow(id: number) {
		return this.groups.parts.some(part => part.windowId === id);
	}

	private localTarget(): DocumentTarget {
		return { workbench: mainWindow.vscodeWindowId, owner: this.groups.getPart(this.groups.activeGroup).windowId, pdf: this.activePdf };
	}

	private announceActive() {
		const event = { type: 'activate', target: this.localTarget() } as const;
		this.receive(event);
		this.channel.postData(event);
	}

	private setActiveInput(input: WebviewInput | undefined) {
		if (input === this.activeInput) return;
		if (this.connection) void this.activeInput?.webview.postMessage(this.tool.disconnect);
		this.connection = undefined;
		this.listener.clear();
		this.activeInput = input;
		this.activePdf = input && { id: ++this.nextPdfId, name: input.getName(), path: input.getTitle(Verbosity.LONG) };
		if (!input) return;
		this.listener.value = input.webview.onMessage(({ message }: { message: ToolMessage }) => {
			const target = this.localTarget();
			if (!message) return;
			if (message.type === 'pdfutl.revealTarget') {
				// One listener handles navigation from either tool, including F3
				// when there is no search window in this workbench.
				if (this.tool.name !== 'search') return;
				const { viewport, fragment, travel, comment, id } = message;
				const container = input.webview.container;
				const frame = (container.querySelector('iframe.webview') ?? container).getBoundingClientRect();
				const view = { ...viewport, x: viewport.x + frame.x, y: viewport.y + frame.y };
				void this.nativeHost.revealPdfTarget(target.owner, view, fragment, travel, comment).then(offset => {
					if (input === this.activeInput) void input.webview.postMessage({ type: 'pdfutl.targetScroll', id, ...offset });
				}).catch(onUnexpectedError);
			} else if (message.type === this.tool.open) {
				void this.open(target, message.type === 'pdfutl.openThread' && message.fromList).catch(onUnexpectedError);
			} else if (message.type === this.tool.ready) {
				if (this.connection) void input.webview.postMessage(this.connection);
			} else if (this.connection) {
				const state = this.tool.readState(message);
				if (state === undefined) return;
				const event = { type: 'state', target, state } as const;
				this.receive(event);
				if (!this.current) this.channel.postData(event);
			}
		});
	}

	private receive(event: ToolEvent<R, S>) {
		switch (event.type) {
			case 'activate':
				if (this.tool.name === 'thread' && this.current && !sameTarget(this.bound, event.target)) { this.current.auxiliary.window.close(); break; }
				if (this.opening || this.current) this.bind(event.target);
				break;
			case 'raise':
				if (this.opening || this.current) {
					this.bind(event.target);
					void this.focus().catch(onUnexpectedError);
				}
				break;
			case 'state':
				if (this.current && sameTarget(event.target, this.bound)) {
					const current = this.current;
					current.form.update(event.state);
					if (!current.initialState.isSettled && (this.tool.readyToShow?.(event.state) ?? true)) {
						void current.initialState.complete();
					}
				}
				break;
			case 'request':
				if (!sameTarget(event.target, this.localTarget()) || !this.activeInput) break;
				this.connection = this.tool.connection(event.request, this.connection);
				void this.activeInput.webview.postMessage(event.request);
				break;
		}
	}

	private send(target: DocumentTarget | undefined, request: R) {
		if (!target?.pdf) return;
		const event = { type: 'request', target, request } as const;
		if (target.workbench === mainWindow.vscodeWindowId) this.receive(event);
		else this.channel.postData(event);
	}

	private bind(target: DocumentTarget) {
		this.wanted = target;
		if (!this.current || sameTarget(this.bound, target)) return;
		const previous = this.bound;
		this.send(previous, this.tool.disconnect);
		this.bound = target;
		if (!target.pdf && !this.current.initialState.isSettled) void this.current.initialState.complete();
		if (this.current.presented && previous?.owner !== target.owner) {
			void this.nativeHost.setPdfToolOwner(this.current.auxiliary.window.vscodeWindowId, target.owner, this.tool.name === 'thread').catch(onUnexpectedError);
		}
		this.send(target, this.current.form.connect(target.pdf, Boolean(previous)));
	}

	private async focus() {
		await this.opening;
		const current = this.current;
		if (!current) return;
		await this.host.focus(current.auxiliary.window, { mode: FocusMode.Force });
		if (this.current === current) current.form.focus();
	}

	private async open(target: DocumentTarget, preserveFocus = false) {
		if (this.opening || this.current) {
			this.bind(target);
			if (!preserveFocus) await this.focus();
			return;
		}
		// Keep one window per tool across all workbenches.
		await mainWindow.navigator.locks.request('pdfutl.' + this.tool.name + 'Window', { ifAvailable: true }, async lock => {
			if (!lock) {
				const event = { type: 'raise', target } as const;
				this.receive(event);
				this.channel.postData(event);
				return;
			}
			const closed = new DeferredPromise<void>();
			this.wanted = target;
			const previous = preserveFocus ? getActiveWindow() : undefined;
			this.opening = this.createWindow(closed).finally(() => { this.opening = undefined; });
			await this.opening;
			if (previous && !previous.closed) await this.host.focus(previous, { mode: FocusMode.Force });
			else await this.focus().catch(onUnexpectedError);
			await closed.p;
		});
	}

	private async createWindow(closed: DeferredPromise<void>) {
		const background = this.theme.getColorTheme().getColor(editorBackground);
		const auxiliary = await this.auxiliaryWindows.open({
			bounds: this.bounds ?? { width: this.tool.name === 'thread' ? 350 : 480, height: this.tool.name === 'thread' ? 220 : 420 },
			compact: true,
			pdfTool: true,
			frameless: true,
			alwaysOnTop: false,
			disableFullscreen: true,
			backgroundColor: background && Color.Format.CSS.formatHex(background),
		});
		try {
			const form = this.tool.form(auxiliary.container,
				request => this.send(this.bound, request),
				() => auxiliary.window.close(),
				height => void this.nativeHost.fitPdfThreadHeight(auxiliary.window.vscodeWindowId, height).catch(onUnexpectedError));
			const hover = trackTitleHover(auxiliary, form, this.nativeHost);
			auxiliary.onUnload(() => {
				hover.dispose();
				this.bounds = auxiliary.createState().bounds;
				this.send(this.bound, this.tool.disconnect);
				this.bound = this.wanted = this.current = undefined;
				void closed.complete();
			});
			const initialState = new DeferredPromise<void>();
			this.current = { auxiliary, form, initialState, presented: false };
			if (this.wanted) this.bind(this.wanted);

			// Load the form and its data concurrently. A slow PDF must not block
			// access to the window while its text layer is still being extracted.
			const win = auxiliary.window;
			const painted = Promise.all([auxiliary.whenStylesHaveLoaded, raceTimeout(initialState.p, 250)])
				.then(() => new Promise<void>(resolve => {
					if (win.closed) return resolve();
					win.requestAnimationFrame(() => win.requestAnimationFrame(() => resolve()));
				}));
			await Promise.race([closed.p, painted]);
			if (this.current?.auxiliary !== auxiliary || !this.bound || win.closed) return;
			this.current.presented = true;
			await this.nativeHost.setPdfToolOwner(win.vscodeWindowId, this.bound.owner, this.tool.name === 'thread');
		} catch (error) {
			auxiliary.window.close();
			throw error;
		}
	}

	override dispose() {
		this.current?.auxiliary.window.close();
		super.dispose();
	}
}

function trackTitleHover(auxiliary: IAuxiliaryWindow, form: Pick<ReturnType<typeof createPdfSearchForm>, 'header' | 'closeButton' | 'showPath'>, nativeHost: INativeHostService) {
	const window = auxiliary.window;
	let pending = false;
	let last: { x: number; y: number; left: number; top: number; path: string } | undefined;
	let hoveredSince = 0;
	let movedWithPointer = false;

	// Native caption hit testing consumes pointer events on the draggable pixels.
	return disposableWindowInterval(window, async () => {
		if (pending) return;
		pending = true;
		try {
			const { point, contentBounds } = await nativeHost.getCursorScreenPoint({ targetWindowId: window.vscodeWindowId });
			if (window.closed) return;
			const path = form.header.title;
			if (!contentBounds || !path || window.document.hidden) {
				last = undefined;
				form.showPath(false);
				return;
			}
			const { x, y } = point;
			const { x: left, y: top } = contentBounds;
			const scale = getZoomFactor(window);
			const clientX = (x - left) / scale;
			const clientY = (y - top) / scale;
			const header = form.header.getBoundingClientRect();
			const close = form.closeButton.getBoundingClientRect();
			const contains = (rect: DOMRect) => clientX >= rect.left && clientX < rect.right &&
				clientY >= rect.top && clientY < rect.bottom;
			const overHeader = contains(header) && !contains(close);
			if (!overHeader) movedWithPointer = false;
			else if (last && (left !== last.left || top !== last.top)) movedWithPointer = true;
			const now = Date.now();
			if (!overHeader || !last || x !== last.x || y !== last.y || path !== last.path) hoveredSince = now;
			last = { x, y, left, top, path };
			form.showPath(overHeader && !movedWithPointer && now - hoveredSince >= 400);
		} catch {
			if (!window.closed) form.showPath(false);
		} finally {
			pending = false;
		}
	}, 100);
}

class PdfDocumentWindows extends Disposable {
	constructor(@IInstantiationService instantiation: IInstantiationService, @IStorageService storage: IStorageService) {
		super();
		this._register(instantiation.createInstance(PdfDocumentWindow<PdfSearchRequest, PdfSearchState>, searchTool));
		this._register(instantiation.createInstance(PdfDocumentWindow<PdfThreadRequest, ThreadUpdate>, threadTool));
		this._register(instantiation.createInstance(PdfDocumentWindow<PdfCommentsRequest, PdfCommentsState>, createCommentsTool(storage)));
	}
}

registerWorkbenchContribution2('pdfutl.searchWindow', PdfDocumentWindows, WorkbenchPhase.BlockRestore);
