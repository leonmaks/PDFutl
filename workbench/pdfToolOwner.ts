import type { BrowserWindow } from 'electron';

const attachments = new WeakMap<BrowserWindow, () => void>();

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
