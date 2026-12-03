import { getWindow } from '../../../../base/browser/dom.js';
import { Color } from '../../../../base/common/color.js';
import { onUnexpectedError } from '../../../../base/common/errors.js';
import { toDisposable } from '../../../../base/common/lifecycle.js';
import { ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { FocusMode } from '../../../../platform/native/common/native.js';
import { editorBackground } from '../../../../platform/theme/common/colors/editorColors.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { Verbosity } from '../../../common/editor.js';
import { WebviewInput } from '../../../contrib/webviewPanel/browser/webviewEditorInput.js';
import { IAuxiliaryWindow, IAuxiliaryWindowOpenOptions, IAuxiliaryWindowService } from '../../../services/auxiliaryWindow/browser/auxiliaryWindowService.js';
import { IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IHostService } from '../../../services/host/browser/host.js';
import { createPdfSearchForm } from './pdfSearchForm.js';
import type { PdfSearchMessage } from './pdfSearchProtocol.js';

type SearchWindow = { auxiliary: IAuxiliaryWindow; form: ReturnType<typeof createPdfSearchForm> };
type Slot = {
	input?: WebviewInput;
	opening?: Promise<SearchWindow>;
	current?: SearchWindow;
	bounds?: IAuxiliaryWindowOpenOptions['bounds'];
};
const windows = new WeakMap<Window, Slot>();

export function listenForPdfSearchWindow(accessor: ServicesAccessor, input: WebviewInput, group: IEditorGroup) {
	const auxiliaryWindows = accessor.get(IAuxiliaryWindowService);
	const editors = accessor.get(IEditorService);
	const host = accessor.get(IHostService);
	const theme = accessor.get(IThemeService);
	const owner = getWindow(input.webview.container);
	let slot = windows.get(owner);
	if (!slot) {
		slot = {};
		windows.set(owner, slot);
	}
	const currentSlot = slot;

	async function createWindow(): Promise<SearchWindow> {
		const background = theme.getColorTheme().getColor(editorBackground);
		const auxiliary = await auxiliaryWindows.open({
			bounds: currentSlot.bounds ?? { width: 480, height: 420 },
			compact: true,
			frameless: true,
			alwaysOnTop: false,
			disableFullscreen: true,
			backgroundColor: background && Color.Format.CSS.formatHex(background),
		});
		let form: ReturnType<typeof createPdfSearchForm>;
		try {
			form = createPdfSearchForm(auxiliary.container,
				message => { void currentSlot.input?.webview.postMessage(message); },
				() => auxiliary.window.close());
		} catch (error) {
			auxiliary.window.close();
			throw error;
		}
		const current = { auxiliary, form };
		auxiliary.onUnload(() => {
			if (currentSlot.current !== current) return;
			currentSlot.bounds = auxiliary.createState().bounds;
			void currentSlot.input?.webview.postMessage({ type: 'pdfutl.searchSync', active: false });
			currentSlot.input = undefined;
			currentSlot.current = undefined;
		});
		currentSlot.current = current;
		return current;
	}

	async function showSearch() {
		const current = currentSlot.current ?? await (currentSlot.opening ??= createWindow()
			.finally(() => { currentSlot.opening = undefined; }));
		if (currentSlot.input !== input || currentSlot.current !== current) {
			if (!currentSlot.input) current.auxiliary.window.close();
			return;
		}
		current.form.setDocument(input.getName(), input.getTitle(Verbosity.LONG));
		await host.focus(current.auxiliary.window, { mode: FocusMode.Force });
		current.form.focus();
	}

	const subscription = input.webview.onMessage(({ message }: { message: PdfSearchMessage }) => {
		if (message?.type === 'pdfutl.searchState') {
			if (currentSlot.input === input) currentSlot.current?.form.update(message.state);
			return;
		}
		if (message?.type !== 'pdfutl.openSearch' || group.activeEditor !== input || editors.activeEditor !== input) return;
		const changed = currentSlot.input !== input;
		if (changed) {
			void currentSlot.input?.webview.postMessage({ type: 'pdfutl.searchSync', active: false });
			currentSlot.input = input;
			currentSlot.current?.form.reset();
		}
		void showSearch().then(() => {
			if (changed && currentSlot.input === input && currentSlot.current) {
				void input.webview.postMessage({ type: 'pdfutl.searchSync', active: true });
			}
		}).catch(onUnexpectedError);
	});

	return toDisposable(() => {
		subscription.dispose();
		if (currentSlot.input !== input) return;
		void input.webview.postMessage({ type: 'pdfutl.searchSync', active: false });
		currentSlot.input = undefined;
		currentSlot.current?.auxiliary.window.close();
	});
}
