import { AnchorAlignment } from '../../../../base/browser/ui/contextview/contextview.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { AnchorPosition } from '../../../../base/common/layout.js';
import { Disposable, DisposableStore, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { localize } from '../../../../nls.js';
import { ICommandService, CommandsRegistry } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IContextMenuService, IContextViewService } from '../../../../platform/contextview/browser/contextView.js';
import { ServicesAccessor, IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { EditorResourceAccessor } from '../../../common/editor.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { WebviewInput } from '../../../contrib/webviewPanel/browser/webviewEditorInput.js';
import { hiddenEditorTypesSettingId, IEditorResolverService } from '../../../services/editor/common/editorResolverService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IStatusbarEntryAccessor, IStatusbarService, StatusbarAlignment } from '../../../services/statusbar/browser/statusbar.js';
import { IEditorGroupView } from './editor.js';
import { createEditorTypeActions, getAvailableEditorTypes } from './editorTypePicker.js';
import { clampPdfZoom, maxPdfZoom, minPdfZoom, PdfStatusState, PdfZoomCommand } from './pdfStatusProtocol.js';

class PdfEditorStatus extends Disposable {
	constructor(@IInstantiationService instantiation: IInstantiationService) {
		super();
		this._register(instantiation.invokeFunction(createPdfEditorStatus));
	}
}

registerWorkbenchContribution2('pdfutl.editorStatus', PdfEditorStatus, WorkbenchPhase.BlockRestore);

function createPdfEditorStatus(accessor: ServicesAccessor) {
	const editors = accessor.get(IEditorService);
	const statusbars = accessor.get(IStatusbarService);
	const resolver = accessor.get(IEditorResolverService);
	const models = accessor.get(IModelService);
	const configuration = accessor.get(IConfigurationService);
	const commands = accessor.get(ICommandService);
	const menus = accessor.get(IContextMenuService);
	const contextViews = accessor.get(IContextViewService);
	const disposables = new DisposableStore();
	const entry = disposables.add(new MutableDisposable<IStatusbarEntryAccessor>());
	const listener = disposables.add(new MutableDisposable());
	const rangeError = disposables.add(new MutableDisposable());
	const document = globalThis.document;

	const content = document.createElement('div');
	content.className = 'pdfutl-editor-status';
	const mode = iconButton(Codicon.file, localize('pdfEditorMode', 'Choose editor mode'));
	mode.setAttribute('aria-haspopup', 'menu');
	mode.classList.add('pdfutl-mode-picker');

	const pageForm = document.createElement('form');
	pageForm.className = 'pdfutl-status-page';
	pageForm.setAttribute('aria-label', localize('pdfCurrentPage', 'Current page'));
	const pageButton = document.createElement('button');
	pageButton.type = 'button';
	pageButton.title = localize('pdfGoToPage', 'Go to page');
	const pageValue = document.createElement('input');
	pageValue.type = 'text';
	pageValue.inputMode = 'numeric';
	pageValue.setAttribute('aria-label', localize('pdfPageNumber', 'Page number'));
	const pageTotal = document.createElement('span');
	pageForm.append(pageButton, pageValue, pageTotal);

	const zoomForm = document.createElement('form');
	zoomForm.className = 'pdfutl-status-zoom';
	zoomForm.setAttribute('role', 'group');
	zoomForm.setAttribute('aria-label', localize('pdfZoom', 'PDF zoom'));
	const out = zoomButton(Codicon.remove, 'out', localize('pdfZoomOut', 'Zoom out'));
	const zoomValue = document.createElement('input');
	zoomValue.type = 'text';
	zoomValue.inputMode = 'decimal';
	zoomValue.spellcheck = false;
	zoomValue.setAttribute('aria-label', localize('pdfZoomPercent', 'Zoom percent'));
	zoomValue.title = localize('pdfZoomEdit', 'Enter a PDF zoom from {0}% to {1}%', minPdfZoom, maxPdfZoom);
	const zoomIn = zoomButton(Codicon.add, 'in', localize('pdfZoomIn', 'Zoom in'));
	const fit = zoomButton(Codicon.screenFull, 'fitPage', localize('pdfFitPage', 'Fit page'));
	fit.classList.add('pdfutl-fit-page');
	zoomForm.append(out, zoomValue, zoomIn, fit);
	content.append(mode, pageForm, zoomForm);

	let viewer: WebviewInput | undefined;
	let status: PdfStatusState | undefined;
	let editingPage = false;
	let editingZoom = false;

	function iconButton(icon: ThemeIcon, title: string) {
		const control = document.createElement('button');
		control.type = 'button';
		control.title = title;
		control.setAttribute('aria-label', title);
		const symbol = document.createElement('span');
		symbol.classList.add(...ThemeIcon.asClassNameArray(icon));
		symbol.setAttribute('aria-hidden', 'true');
		control.append(symbol);
		return control;
	}

	function activeViewer() {
		return viewer && editors.activeEditor === viewer ? viewer : undefined;
	}

	function zoomButton(icon: ThemeIcon, action: 'in' | 'out' | 'fitPage', title: string) {
		const control = iconButton(icon, title);
		control.addEventListener('click', () => sendZoom({ type: 'zoomPdf', action }));
		return control;
	}

	function sendZoom(command: PdfZoomCommand) {
		void activeViewer()?.webview.postMessage(command);
	}

	function render() {
		const percent = status?.percent;
		zoomForm.hidden = !viewer;
		if (!editingZoom) {
			const formatted = percent === undefined ? '—' : `${percent}%`;
			if (zoomValue.value !== formatted) zoomValue.value = formatted;
		}
		out.disabled = percent === undefined || percent <= minPdfZoom;
		zoomValue.disabled = fit.disabled = percent === undefined;
		zoomIn.disabled = percent === undefined || percent >= maxPdfZoom;

		pageForm.hidden = !status || (status.pages <= 1 && !editingPage);
		pageButton.hidden = editingPage;
		pageValue.hidden = !editingPage;
		if (status) {
			pageButton.textContent = String(status.page);
			pageButton.setAttribute('aria-label', localize('pdfPageOf', 'Page {0} of {1}. Go to page', status.page, status.pages));
			pageTotal.textContent = ` / ${status.pages}`;
		}
	}

	function clearRangeError() {
		rangeError.clear();
		pageValue.removeAttribute('aria-invalid');
		zoomValue.removeAttribute('aria-invalid');
	}

	function showRangeError(field: HTMLInputElement, message: string) {
		clearRangeError();
		field.setAttribute('aria-invalid', 'true');
		field.select();
		const popup = contextViews.showContextView({
			getAnchor: () => field,
			anchorPosition: AnchorPosition.ABOVE,
			anchorAlignment: AnchorAlignment.RIGHT,
			render: container => {
				const alert = document.createElement('span');
				alert.className = 'pdfutl-status-page-error';
				alert.setAttribute('role', 'alert');
				alert.textContent = message;
				container.append(alert);
				return toDisposable(() => alert.remove());
			}
		}, content.closest<HTMLElement>('.monaco-workbench') ?? content.ownerDocument.body);
		rangeError.value = toDisposable(() => popup.close());
	}

	function finishPage(focusButton = false) {
		clearRangeError();
		editingPage = false;
		render();
		if (focusButton && !pageForm.hidden) pageButton.focus();
	}

	function openPage() {
		if (!status || !activeViewer()) return;
		if (!editingPage) pageValue.value = String(status.page);
		editingPage = true;
		render();
		pageValue.focus();
		pageValue.select();
	}

	disposables.add(CommandsRegistry.registerCommand('pdfutl.goToPage', openPage));
	pageButton.addEventListener('click', openPage);
	pageValue.addEventListener('input', clearRangeError);
	pageValue.addEventListener('blur', () => finishPage());
	pageForm.addEventListener('submit', event => {
		event.preventDefault();
		const input = activeViewer();
		if (!status || !input || !editingPage) return;
		const requested = pageValue.value.trim();
		const page = Number(requested);
		if (!/^\d+$/.test(requested) || page < 1 || page > status.pages) {
			const message = localize('pdfPageRange', 'Enter a page from 1 to {0}.', status.pages);
			showRangeError(pageValue, message);
			return;
		}
		finishPage(true);
		if (page !== status.page) void input.webview.postMessage({ type: 'pdfutl.goToPdfPage', page });
	});

	zoomValue.addEventListener('input', () => { editingZoom = true; clearRangeError(); });
	zoomValue.addEventListener('focus', () => zoomValue.select());
	zoomValue.addEventListener('blur', () => {
		clearRangeError();
		editingZoom = false;
		render();
	});
	zoomForm.addEventListener('submit', event => {
		event.preventDefault();
		const raw = zoomValue.value.trim().replace(/%$/, '').replace(',', '.');
		const requested = Number(raw);
		if (!/^\d+(?:\.\d+)?$/.test(raw) || requested < minPdfZoom || requested > maxPdfZoom) {
			showRangeError(zoomValue, localize('pdfZoomRange', 'Enter a zoom from {0}% to {1}%.', minPdfZoom, maxPdfZoom));
			return;
		}
		clearRangeError();
		editingZoom = false;
		zoomValue.value = `${requested}%`;
		sendZoom({ type: 'zoomPdf', action: 'custom', percent: requested });
	});

	for (const field of [pageValue, zoomValue]) {
		field.addEventListener('keydown', event => {
			if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) event.stopPropagation();
			if (event.key !== 'Escape' || event.isComposing || (field === zoomValue && !editingZoom)) return;
			event.preventDefault();
			event.stopPropagation();
			if (field === pageValue) finishPage(true);
			else {
				clearRangeError();
				editingZoom = false;
				render();
			}
		});
	}

	mode.addEventListener('click', () => {
		const editor = editors.activeEditor;
		const group = editors.activeEditorPane?.group as IEditorGroupView | undefined;
		if (!editor || !group || !('groupsView' in group)) return;
		const available = getAvailableEditorTypes(editor, resolver, models, configuration.getValue<readonly string[]>(hiddenEditorTypesSettingId));
		if (!available) return;
		const actions = createEditorTypeActions(available, group, resolver, commands, editors);
		menus.showContextMenu({ getAnchor: () => mode, getActions: () => actions,
			anchorAlignment: AnchorAlignment.RIGHT, autoSelectItem: true });
	});

	function updateEditor() {
		const editor = editors.activeEditor;
		const group = editors.activeEditorPane?.group as IEditorGroupView | undefined;
		entry.clear();
		listener.clear();
		clearRangeError();
		viewer = undefined;
		status = undefined;
		editingPage = editingZoom = false;
		const resource = EditorResourceAccessor.getOriginalUri(editor);
		if (!group || !resource?.path.toLowerCase().endsWith('.pdf')) return;

		if (editor instanceof WebviewInput && editor.viewType === 'pdfutl.viewer') {
			viewer = editor;
			listener.value = editor.webview.onMessage(({ message }: { message: PdfStatusState }) => {
				if (message?.type !== 'pdfutl.status' || !Number.isFinite(message.percent) || message.percent <= 0 ||
					!Number.isInteger(message.page) || !Number.isInteger(message.pages) || message.page < 1 || message.page > message.pages) return;
				status = { ...message, percent: clampPdfZoom(message.percent) };
				render();
			});
			void editor.webview.postMessage({ type: 'pdfutl.requestStatus' });
		}
		mode.title = viewer ? 'PDF viewer · Choose editor mode' : 'Text editor · Choose editor mode';
		mode.firstElementChild!.className = ThemeIcon.asClassName(viewer ? Codicon.file : Codicon.code);
		render();
		const label = localize('pdfEditorControls', 'PDF editor controls');
		entry.value = statusbars.getPart(group.element).addEntry({ name: label, text: '', ariaLabel: label, content },
			'pdfutl.zoom', StatusbarAlignment.RIGHT, {
				location: { id: 'status.notifications', priority: Number.MIN_SAFE_INTEGER },
				alignment: StatusbarAlignment.LEFT,
			});
	}

	disposables.add(editors.onDidActiveEditorChange(updateEditor));
	updateEditor();
	return disposables;
}
