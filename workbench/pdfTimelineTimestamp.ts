import { disposableTimeout } from '../../../../base/common/async.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { formatPdfTimelineDate } from './pdfTimelineDate.js';
import './media/pdfTimelineTimestamp.css';

const nowDuration = 30_000;

export function renderPdfTimelineTimestamp(element: HTMLSpanElement, timestamp: number, label: string, disposables: DisposableStore): void {
	const row = element.closest<HTMLElement>('.pdfutl-timeline-event');
	if (row) {
		const compact = /^(?:First opened|Opened)/.test(label) ? 'Opened' :
			label.startsWith('Undo') ? 'Undo' : label.startsWith('Comment edited') ? 'Edited' :
			label.startsWith('Comment deleted') ? 'Deleted' : /^(Comment|Highlight) added/.test(label) ? 'Added' : 'Saved';
		const name = row.querySelector<HTMLElement>('.monaco-icon-name-container');
		if (name) name.dataset.pdfAction = compact;
	}
	const date = element.ownerDocument.createElement('span');
	date.className = 'pdfutl-timeline-date';
	date.textContent = formatPdfTimelineDate(timestamp);
	element.replaceChildren(date);
	element.ariaLabel = date.textContent;

	const age = Date.now() - timestamp;
	if (age < 0 || age >= nowDuration) {
		return;
	}
	const suffix = element.ownerDocument.createElement('span');
	suffix.className = 'pdfutl-timeline-now';
	suffix.textContent = ' (now)';
	element.append(suffix);
	disposableTimeout(() => suffix.remove(), nowDuration - age, disposables);
}
