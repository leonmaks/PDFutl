import { screen, type BrowserWindow, type Rectangle } from 'electron';
import { overlap, placeFragment, placeWindow } from './pdfRevealLayout.js';

const attachments = new WeakMap<BrowserWindow, () => void>();
const dialogs = new WeakSet<BrowserWindow>();
const pendingTargets = new WeakMap<BrowserWindow, Rectangle>();

function toolsOf(owner: BrowserWindow) {
	return owner.getChildWindows().filter(win => attachments.has(win) && win.isVisible() && !win.isMinimized());
}

function movable(win: BrowserWindow) {
	const cursor = screen.getCursorScreenPoint();
	return !win.isMaximized() && !win.isFullScreen() && !overlap(win.getBounds(), { ...cursor, width: 1, height: 1 });
}

function moveAside(win: BrowserWindow, target: Rectangle | undefined, others: BrowserWindow[]) {
	const bounds = win.getBounds();
	const position = placeWindow(bounds, screen.getAllDisplays().map(d => d.workArea), target, others.map(w => w.getBounds()));
	if (position.x !== bounds.x || position.y !== bounds.y) win.setPosition(position.x, position.y, false);
}

export function revealPdfTarget(owner: BrowserWindow, viewport: Rectangle, fragment: Rectangle, travel: Rectangle, comment: boolean) {
	const origin = owner.getContentBounds();
	const zoom = owner.webContents.getZoomFactor();
	const scale = (b: Rectangle) => ({ x: b.x * zoom, y: b.y * zoom, width: b.width * zoom, height: b.height * zoom });
	const view = scale(viewport);
	view.x += origin.x;
	view.y += origin.y;
	const box = scale(fragment);
	box.x += view.x;
	box.y += view.y;
	const tools = toolsOf(owner);
	const fixed = tools.filter(tool => !movable(tool));
	const panels = tools.filter(tool => !fixed.includes(tool) && !dialogs.has(tool));
	const target = placeFragment(box, view, scale(travel), fixed.map(w => w.getBounds()), panels.map(w => w.getBounds()));
	const dialog = tools.find(w => dialogs.has(w));
	// Keep lists stationary whenever scrolling can uncover the selected text.
	for (const panel of panels) {
		if (overlap(target, panel.getBounds()) && movable(panel)) {
			moveAside(panel, target, tools.filter(w => w !== panel && w !== dialog));
		}
	}
	if (dialog && movable(dialog)) {
		moveAside(dialog, target, tools.filter(w => w !== dialog));
	}
	if (comment && !dialog) pendingTargets.set(owner, target);
	else pendingTargets.delete(owner);
	return { x: (box.x - target.x) / zoom, y: (box.y - target.y) / zoom };
}

export function fitPdfThreadHeight(tool: BrowserWindow, contentHeight: number): void {
	if (!Number.isFinite(contentHeight) || contentHeight <= 0 || tool.isMaximized() || tool.isFullScreen()) return;
	const bounds = tool.getBounds();
	const display = screen.getDisplayMatching(bounds);
	const height = Math.max(tool.getMinimumSize()[1], Math.min(
		Math.ceil(contentHeight * tool.webContents.getZoomFactor()), Math.floor(display.workArea.height * 2 / 3)));
	// Chromium's outerWidth and Electron's native width can differ at fractional DPI.
	if (bounds.height !== height) tool.setBounds({ height });
}

export function attachPdfToolWindow(tool: BrowserWindow, owner: BrowserWindow, thread: boolean): void {
	if (tool.getParentWindow() === owner) return;
	attachments.get(tool)?.();
	tool.setParentWindow(owner);
	tool.setSkipTaskbar(true);
	if (thread) {
		dialogs.add(tool);
		// Choose the position before the first visible frame, without taking focus.
		moveAside(tool, pendingTargets.get(owner), toolsOf(owner));
		pendingTargets.delete(owner);
	}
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
