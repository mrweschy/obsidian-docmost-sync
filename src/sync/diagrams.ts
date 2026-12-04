// Loads and saves Docmost's Draw.io diagrams, so they can be edited in the vault.

import type { Attachment, DocmostClient } from '../api';
import { ATTACHMENTS_FOLDER, attachmentFileName, type SyncFs } from './engine';
import { joinPath } from './paths';
import type { SyncState } from './state';

const DRAWIO_URL = /\/diagram\.drawio\.svg(\?|$)/;

export interface Diagram {
	/** Docmost attachment ID. */
	id: string;
	svg: ArrayBuffer;
	/** When this version was saved in Docmost. */
	savedAt: string;
}

/** Part of a page in Docmost's own format. */
interface PageNode {
	attrs?: Record<string, unknown>;
	content?: PageNode[];
}

interface Page {
	updatedAt: string;
	content: PageNode;
}

/** Attachment IDs and vault paths of all synced Draw.io diagrams. */
export function drawioDiagrams(state: SyncState): { id: string; path: string }[] {
	return Object.entries(state.attachments)
		.filter(([, { url }]) => DRAWIO_URL.test(url))
		.map(([id, { path }]) => ({ id, path }));
}

export async function loadDiagram(client: DocmostClient, id: string): Promise<Diagram> {
	const file = await getFile(client, id);
	return { id, svg: await client.downloadFile(fileUrl(file)), savedAt: file.updatedAt };
}

/** Uploads a new Draw.io diagram to a page and returns the path of its copy in the vault. */
export async function createDiagram(
	client: DocmostClient,
	fs: SyncFs,
	state: SyncState,
	pageId: string,
	spaceFolder: string,
	svg: ArrayBuffer,
): Promise<string> {
	const file = await client.uploadFile(pageId, 'diagram.drawio.svg', svg, 'image/svg+xml');
	const path = joinPath(spaceFolder, ATTACHMENTS_FOLDER, attachmentFileName(file.id, file.fileName));
	await fs.writeBinary(path, svg);
	state.attachments[file.id] = { path, url: fileUrl(file) };
	return path;
}

/**
 * Saves a new version of a diagram in Docmost and in the vault. If `diagram` is no longer
 * Docmost's latest version, nothing is saved and the result is the time of the latest one.
 */
export async function saveDiagram(
	client: DocmostClient,
	fs: SyncFs,
	state: SyncState,
	diagram: Diagram,
): Promise<{ newerVersion?: string }> {
	const { id, svg } = diagram;
	const file = await getFile(client, id);
	if (file.updatedAt !== diagram.savedAt) return { newerVersion: file.updatedAt };
	const url = fileUrl(await client.uploadFile(file.pageId, file.fileName, svg, 'image/svg+xml', id));

	// The page has to link to the new version, otherwise browsers and other vaults keep the old one.
	// Docmost's own format keeps everything else on the page as it is.
	const { pageId } = file;
	const page = await client.post<Page>('pages/info', { pageId, format: 'json' });
	if (setSource(page.content, id, url)) {
		const update = { pageId, content: page.content, operation: 'replace', format: 'json' };
		const { updatedAt } = await client.post<Page>('pages/update', update);
		const pageState = state.pages[pageId];
		// Unless there are other changes to pull, the note is still up to date.
		if (pageState?.remoteUpdatedAt === page.updatedAt) pageState.remoteUpdatedAt = updatedAt;
	}

	const attachment = state.attachments[id];
	if (attachment) {
		await fs.writeBinary(attachment.path, svg);
		attachment.url = url;
	}
	return {};
}

function getFile(client: DocmostClient, id: string): Promise<Attachment & { pageId: string }> {
	return client.post('files/info', { attachmentId: id });
}

/** The URL Docmost's editor uses for this version of a diagram. */
function fileUrl(file: Attachment): string {
	return `/api/files/${file.id}/${file.fileName}?t=${Date.parse(file.updatedAt)}`;
}

/** Sets the URL of a diagram everywhere in `node`; returns whether it was found. */
function setSource(node: PageNode, id: string, url: string): boolean {
	let found = false;
	if (node.attrs?.attachmentId === id) {
		node.attrs.src = url;
		found = true;
	}
	for (const child of node.content ?? []) found = setSource(child, id, url) || found;
	return found;
}
