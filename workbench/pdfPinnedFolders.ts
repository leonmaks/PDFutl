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

for (const [index, [sort, title]] of [
	['name-asc', 'Sort by name · A–Z'], ['name-desc', 'Sort by name · Z–A'],
	['date-desc', 'Sort by date · Newest first'], ['date-asc', 'Sort by date · Oldest first'],
].entries()) {
	MenuRegistry.appendMenuItem(options, {
		command: { id: 'pdfutl.sortPinned.' + sort, title, toggled: ContextKeyExpr.equals(pdfPinnedFoldersViewId + '.sort', sort) },
		group: '1_sort', order: index,
	});
}
MenuRegistry.appendMenuItem(options, {
	command: { id: 'pdfutl.findPinnedFile', title: 'Find file in pinned folders…' }, group: '3_find', order: 1,
});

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
