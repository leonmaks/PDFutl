import { clipboard, ClipboardItem, nativeImage } from 'electron';

export function systemClipboard(type?: 'selection' | 'clipboard') {
	return type === 'selection' && process.platform === 'linux' ? clipboard.selection : clipboard;
}

export function nativeFormat(format: string) {
	return 'electron application/osclipboard;format=' + JSON.stringify(format);
}

export async function readClipboardData(...types: string[]): Promise<Blob | undefined> {
	const items = await clipboard.read();
	for (const type of types) {
		const item = items.find(entry => entry.types.includes(type));
		if (item) {
			const data = await item.getType(type);
			if (data instanceof Blob) return data;
		}
	}
	return undefined;
}

export function writeClipboardData(mime: string, value: Uint8Array | string, type?: 'selection' | 'clipboard') {
	const data = typeof value === 'string' ? value : new Blob([Uint8Array.from(value)], { type: mime });
	return systemClipboard(type).write([new ClipboardItem({ [mime]: data })]);
}

export async function readClipboardPng(): Promise<Uint8Array> {
	const data = await readClipboardData('image/png', 'image/jpeg');
	if (!data) return new Uint8Array();
	const bytes = Buffer.from(await data.arrayBuffer());
	return data.type === 'image/png' ? bytes : nativeImage.createFromBuffer(bytes).toPNG();
}
