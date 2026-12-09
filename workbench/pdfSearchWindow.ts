import { BroadcastDataChannel } from '../../../../base/browser/broadcast.js';
import { getZoomFactor } from '../../../../base/browser/browser.js';
import { disposableWindowInterval, getActiveWindow } from '../../../../base/browser/dom.js';
import { mainWindow } from '../../../../base/browser/window.js';
import { DeferredPromise } from '../../../../base/common/async.js';
import { Color } from '../../../../base/common/color.js';
import { onUnexpectedError } from '../../../../base/common/errors.js';
import { Disposable, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { FocusMode, INativeHostService } from '../../../../platform/native/common/native.js';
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

type SearchForm = ReturnType<typeof createPdfSearchForm>;
type SearchTarget = { workbench: number; pdf?: { id: number; name: string; path: string } };
type SearchSync = Extract<PdfSearchRequest, { type: 'pdfutl.searchSync' }>;
type SearchEvent =
	| { type: 'activate' | 'raise'; target: SearchTarget }
	| { type: 'request'; target: SearchTarget; request: PdfSearchRequest }
	| { type: 'state'; target: SearchTarget; state: PdfSearchState };

function sameTarget(first: SearchTarget | undefined, second: SearchTarget | undefined) {
	return first?.workbench === second?.workbench && first?.pdf?.id === second?.pdf?.id;
}

class PdfSearchWindow extends Disposable {
	private readonly channel = this._register(new BroadcastDataChannel<SearchEvent>('pdfutl.search'));
	private readonly listener = this._register(new MutableDisposable());
	private activeInput?: WebviewInput;
	private activePdf?: SearchTarget['pdf'];
	private nextPdfId = 0;
	private connection?: SearchSync;

	private wanted?: SearchTarget;
	private bound?: SearchTarget;
	private opening?: Promise<void>;
	private current?: { auxiliary: IAuxiliaryWindow; form: SearchForm };
	private bounds?: IAuxiliaryWindowOpenOptions['bounds'];

	constructor(
		@IEditorService editors: IEditorService,
		@IEditorGroupsService private readonly groups: IEditorGroupsService,
		@IAuxiliaryWindowService private readonly auxiliaryWindows: IAuxiliaryWindowService,
		@IHostService private readonly host: IHostService,
		@INativeHostService private readonly nativeHost: INativeHostService,
		@IThemeService private readonly theme: IThemeService,
	) {
		super();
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

	private localTarget(): SearchTarget {
		return { workbench: mainWindow.vscodeWindowId, pdf: this.activePdf };
	}

	private announceActive() {
		const event = { type: 'activate', target: this.localTarget() } as const;
		this.receive(event);
		this.channel.postData(event);
	}

	private setActiveInput(input: WebviewInput | undefined) {
		if (input === this.activeInput) return;
		if (this.connection) void this.activeInput?.webview.postMessage({ type: 'pdfutl.searchSync', active: false });
		this.connection = undefined;
		this.listener.clear();
		this.activeInput = input;
		this.activePdf = input && { id: ++this.nextPdfId, name: input.getName(), path: input.getTitle(Verbosity.LONG) };
		if (!input) return;
		this.listener.value = input.webview.onMessage(({ message }: { message: PdfSearchMessage }) => {
			const target = this.localTarget();
			switch (message?.type) {
				case 'pdfutl.openSearch':
					void this.open(target).catch(onUnexpectedError);
					break;
				case 'pdfutl.searchReady':
					if (this.connection) void input.webview.postMessage(this.connection);
					break;
				case 'pdfutl.searchState':
					if (!this.connection) break;
					const event = { type: 'state', target, state: message.state } as const;
					this.receive(event);
					if (!this.current) this.channel.postData(event);
					break;
			}
		});
	}

	private receive(event: SearchEvent) {
		switch (event.type) {
			case 'activate':
				if (this.opening || this.current) this.bind(event.target);
				break;
			case 'raise':
				if (this.opening || this.current) {
					this.bind(event.target);
					void this.focus().catch(onUnexpectedError);
				}
				break;
			case 'state':
				if (sameTarget(event.target, this.bound)) this.current?.form.update(event.state);
				break;
			case 'request':
				if (!sameTarget(event.target, this.localTarget()) || !this.activeInput) break;
				if (event.request.type === 'pdfutl.searchSync') {
					this.connection = event.request.active ? event.request : undefined;
				} else if (event.request.type === 'pdfutl.searchEdit' && this.connection) {
					const { draft, revision } = event.request;
					this.connection = { ...this.connection, edit: { draft, revision } };
				}
				void this.activeInput.webview.postMessage(event.request);
				break;
		}
	}

	private send(target: SearchTarget | undefined, request: PdfSearchRequest) {
		if (!target?.pdf) return;
		const event = { type: 'request', target, request } as const;
		if (target.workbench === mainWindow.vscodeWindowId) this.receive(event);
		else this.channel.postData(event);
	}

	private bind(target: SearchTarget) {
		this.wanted = target;
		if (!this.current || sameTarget(this.bound, target)) return;
		const previous = this.bound;
		this.send(previous, { type: 'pdfutl.searchSync', active: false });
		this.bound = target;
		const edit = this.current.form.setDocument(target.pdf, Boolean(previous));
		this.send(target, { type: 'pdfutl.searchSync', active: true, edit });
	}

	private async focus() {
		await this.opening;
		const current = this.current;
		if (!current) return;
		await this.host.focus(current.auxiliary.window, { mode: FocusMode.Force });
		if (this.current === current) current.form.focus();
	}

	private async open(target: SearchTarget) {
		if (this.opening || this.current) {
			this.bind(target);
			await this.focus();
			return;
		}
		// All workbench windows share this lock for the lifetime of the standalone search window.
		await mainWindow.navigator.locks.request('pdfutl.searchWindow', { ifAvailable: true }, async lock => {
			if (!lock) {
				const event = { type: 'raise', target } as const;
				this.receive(event);
				this.channel.postData(event);
				return;
			}
			const closed = new DeferredPromise<void>();
			this.wanted = target;
			this.opening = this.createWindow(closed).finally(() => { this.opening = undefined; });
			await this.opening;
			await this.focus().catch(onUnexpectedError);
			await closed.p;
		});
	}

	private async createWindow(closed: DeferredPromise<void>) {
		const background = this.theme.getColorTheme().getColor(editorBackground);
		const auxiliary = await this.auxiliaryWindows.open({
			bounds: this.bounds ?? { width: 480, height: 420 },
			compact: true,
			frameless: true,
			alwaysOnTop: false,
			disableFullscreen: true,
			backgroundColor: background && Color.Format.CSS.formatHex(background),
		});
		try {
			const form = createPdfSearchForm(auxiliary.container,
				request => this.send(this.bound, request),
				() => auxiliary.window.close());
			const hover = trackTitleHover(auxiliary, form, this.nativeHost);
			auxiliary.onUnload(() => {
				hover.dispose();
				this.bounds = auxiliary.createState().bounds;
				this.send(this.bound, { type: 'pdfutl.searchSync', active: false });
				this.bound = this.wanted = this.current = undefined;
				void closed.complete();
			});
			this.current = { auxiliary, form };
			if (this.wanted) this.bind(this.wanted);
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

function trackTitleHover(auxiliary: IAuxiliaryWindow, form: SearchForm, nativeHost: INativeHostService) {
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

registerWorkbenchContribution2('pdfutl.searchWindow', PdfSearchWindow, WorkbenchPhase.BlockRestore);
