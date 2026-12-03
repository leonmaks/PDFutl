import { isFullscreen } from '../../../base/browser/browser.js';
import { addDisposableListener, getActiveWindow } from '../../../base/browser/dom.js';
import { CodeWindow } from '../../../base/browser/window.js';
import { DisposableStore } from '../../../base/common/lifecycle.js';
import { KeyCode, KeyMod } from '../../../base/common/keyCodes.js';
import { localize2 } from '../../../nls.js';
import { Action2, registerAction2 } from '../../../platform/actions/common/actions.js';
import { CommandsRegistry } from '../../../platform/commands/common/commands.js';
import { ServicesAccessor } from '../../../platform/instantiation/common/instantiation.js';
import { KeybindingWeight } from '../../../platform/keybinding/common/keybindingsRegistry.js';
import { CONTEXT_ACTIVE_CUSTOM_EDITOR_ID } from '../../contrib/customEditor/common/customEditor.js';
import { WebviewInput } from '../../contrib/webviewPanel/browser/webviewEditorInput.js';
import { IEditorService } from '../../services/editor/common/editorService.js';
import { IHostService } from '../../services/host/browser/host.js';

const fullscreenClass = 'pdfutl-fullscreen-webview';
const cleanReadingClass = 'pdfutl-clean-reading-webview';
const sessions = new WeakMap<Window, () => Promise<void>>();
const cleanReading = new WeakMap<Window, () => void>();

CommandsRegistry.registerCommand('pdfutl.exitFullscreen', () => sessions.get(getActiveWindow())?.());

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: 'pdfutl.toggleCleanReading',
			title: localize2('pdfutl.toggleCleanReading', 'Toggle PDF Reading Controls'),
			f1: true,
			precondition: CONTEXT_ACTIVE_CUSTOM_EDITOR_ID.isEqualTo('pdfutl.viewer'),
			keybinding: { weight: KeybindingWeight.WorkbenchContrib, primary: KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.F11 },
		});
	}

	override run(accessor: ServicesAccessor): void {
		const target = getActiveWindow();
		const close = cleanReading.get(target);
		if (close) {
			close();
			return;
		}
		const editors = accessor.get(IEditorService);
		const editor = editors.activeEditor;
		if (!(editor instanceof WebviewInput) || editor.viewType !== 'pdfutl.viewer') {
			return;
		}
		const container = editor.webview.container;
		const session = new DisposableStore();
		const report = (active: boolean) => void editor.webview.postMessage({ type: 'pdfutl.cleanReading', active });
		const restore = () => {
			cleanReading.delete(target);
			session.dispose();
			container.classList.remove(cleanReadingClass);
			if (!editor.isDisposed()) report(false);
		};
		cleanReading.set(target, restore);
		session.add(editors.onDidActiveEditorChange(() => {
			if (editors.activeEditor !== editor) restore();
		}));
		session.add(editor.webview.onDidDispose(restore));
		session.add(editor.webview.onMessage(({ message }) => {
			if (message?.type === 'ready') report(true);
		}));
		container.classList.add(cleanReadingClass);
		report(true);
		editor.webview.focus();
	}
});

export function togglePdfFullscreen(editorService: IEditorService, host: IHostService, target: CodeWindow): Promise<void> | undefined {
	const exit = sessions.get(target);
	if (exit) {
		return exit();
	}
	const editor = editorService.activeEditor;
	if (isFullscreen(target) || !(editor instanceof WebviewInput) || editor.viewType !== 'pdfutl.viewer') {
		return undefined;
	}
	return enterPdfFullscreen(editor, editorService, host, target);
}

async function enterPdfFullscreen(editor: WebviewInput, editorService: IEditorService, host: IHostService, target: CodeWindow): Promise<void> {
	const container = editor.webview.container;
	const session = new DisposableStore();
	let exitRequest: Promise<void> | undefined;
	let active = false;
	const entering = host.toggleFullScreen(target);
	const cleanup = () => {
		if (sessions.get(target) !== exit) {
			return;
		}
		session.dispose();
		sessions.delete(target);
		container.classList.remove(fullscreenClass);
		if (active && !editor.isDisposed()) {
			void editor.webview.postMessage({ type: 'pdfutl.fullscreen', active: false });
		}
	};
	const exit = () => exitRequest ??= entering.then(() => host.toggleFullScreen(target)).finally(cleanup);
	sessions.set(target, exit);
	session.add(host.onDidChangeFullScreen(event => {
		if (event.windowId === target.vscodeWindowId && !event.fullscreen) {
			cleanup();
		}
	}));
	session.add(editorService.onDidActiveEditorChange(() => {
		if (editorService.activeEditor !== editor) {
			void exit();
		}
	}));
	session.add(addDisposableListener(target, 'keydown', event => {
		if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing && !event.repeat) {
			event.preventDefault();
			void exit();
		}
	}));
	session.add(editor.webview.onDidDispose(() => void exit()));
	session.add(editor.webview.onMessage(({ message }) => {
		if (active && message?.type === 'ready') {
			void editor.webview.postMessage({ type: 'pdfutl.fullscreen', active: true });
		}
	}));
	try {
		await entering;
	} catch (error) {
		cleanup();
		throw error;
	}
	if (exitRequest) {
		return;
	}
	active = true;
	container.classList.add(fullscreenClass);
	void editor.webview.postMessage({ type: 'pdfutl.fullscreen', active: true });
	editor.webview.focus();
}
