import { screen, type BrowserWindow } from 'electron';

const attachments = new WeakMap<BrowserWindow, () => void>();

export function fitPdfThreadHeight(tool: BrowserWindow, contentHeight: number): void {
	if (!Number.isFinite(contentHeight) || contentHeight <= 0 || tool.isMaximized() || tool.isFullScreen()) return;
	const bounds = tool.getBounds();
	const display = screen.getDisplayMatching(bounds);
	const height = Math.max(tool.getMinimumSize()[1], Math.min(
		Math.ceil(contentHeight * tool.webContents.getZoomFactor()), Math.floor(display.workArea.height * 2 / 3)));
	// Chromium's outerWidth and Electron's native width can differ at fractional DPI.
	if (bounds.height !== height) tool.setBounds({ height });
}

export function attachPdfToolWindow(tool: BrowserWindow, owner: BrowserWindow): void {
	if (tool.getParentWindow() === owner) return;
	attachments.get(tool)?.();
	tool.setParentWindow(owner);
	tool.setSkipTaskbar(true);
	const hide = () => { if (!tool.isDestroyed()) tool.hide(); };
	const restore = () => { if (!tool.isDestroyed()) tool.showInactive(); };
	const cleanup = () => {
		owner.removeListener('minimize', hide);
		owner.removeListener('restore', restore);
		tool.removeListener('closed', cleanup);
		attachments.delete(tool);
	};
	owner.on('minimize', hide);
	owner.on('restore', restore);
	tool.once('closed', cleanup);
	attachments.set(tool, cleanup);
	if (owner.isMinimized()) hide();
	else if (!tool.isVisible()) restore();
}
