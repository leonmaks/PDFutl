import { Codicon } from '../../../../base/common/codicons.js';
import { MenuId, MenuRegistry } from '../../../../platform/actions/common/actions.js';
import { ContextKeyExpr } from '../../../../platform/contextkey/common/contextkey.js';
import './media/pdfPinnedFolders.css';

export const pdfPinnedFoldersViewId = 'pdfutl.pinnedFolders';

const options = new MenuId('pdfutl.pinnedFolders.options');
MenuRegistry.appendMenuItem(MenuId.ViewTitle, {
	title: 'Pinned Folders Options',
	submenu: options,
	icon: Codicon.ellipsis,
	when: ContextKeyExpr.equals('view', pdfPinnedFoldersViewId),
	group: 'navigation',
	order: 0,
});

for (const { field, id, label, ascending, descending, order } of [
	{ field: 'name', id: 'pdfutl.sortPinnedByNameInSection', label: 'Sort by name', ascending: 'A–Z', descending: 'Z–A', order: 1 },
	{ field: 'date', id: 'pdfutl.sortPinnedByDateInSection', label: 'Sort by date', ascending: 'Oldest first', descending: 'Newest first', order: 2 },
]) {
	const byAscending = ContextKeyExpr.equals(`${pdfPinnedFoldersViewId}.sort`, `${field}-asc`);
	const byDescending = ContextKeyExpr.equals(`${pdfPinnedFoldersViewId}.sort`, `${field}-desc`);
	MenuRegistry.appendMenuItem(options, {
		command: { id, title: label, toggled: { condition: byAscending, title: `${label} · ${ascending}` } },
		when: byDescending.negate(),
		group: '1_sort',
		order,
	});
	MenuRegistry.appendMenuItem(options, {
		command: { id, title: `${label} · ${descending}`, toggled: byDescending },
		when: byDescending,
		group: '1_sort',
		order,
	});
}

const datesShown = ContextKeyExpr.has(`${pdfPinnedFoldersViewId}.showDates`);
MenuRegistry.appendMenuItem(options, {
	command: { id: 'pdfutl.togglePinnedDatesInSection', title: 'Hide modification dates' },
	when: datesShown,
	group: '2_display',
});
MenuRegistry.appendMenuItem(options, {
	command: { id: 'pdfutl.togglePinnedDatesInSection', title: 'Show modification dates' },
	when: datesShown.negate(),
	group: '2_display',
});
