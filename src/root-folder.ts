import { normalizePath, Notice } from 'obsidian';
import { t } from './i18n';
import type DocmostSyncPlugin from './main';
import { encodeLinkPath, hashBody, parseNote } from './sync/markdown';
import { joinPath, sanitizeName } from './sync/paths';
import type { PageState } from './sync/state';

/** The vault folder as entered by the user as path, '' for the top level of the vault. */
export function normalizeRoot(folder: string): string {
	return normalizePath(folder.trim()).replace(/^\/$/, '');
}

/** Changes the folder that contains the spaces and moves them there. */
export async function changeRootFolder(plugin: DocmostSyncPlugin, value: string): Promise<void> {
	const { settings, state } = plugin;
	const { vault, fileManager } = plugin.app;
	const oldRoot = settings.rootFolder;
	const root = normalizeRoot(value);
	if (root === oldRoot) return;

	await plugin.betweenSyncs(async (fs) => {
		const moves = settings.spaces
			.map(({ name }) => ({ from: joinPath(oldRoot, sanitizeName(name)), to: joinPath(root, sanitizeName(name)) }))
			.filter(({ from }) => vault.getFolderByPath(from));
		for (const { to } of moves) {
			if (!(await plugin.isTaken(to))) continue;
			new Notice(t.folderTaken(to), 15000);
			return;
		}

		const pages = Object.values(state.pages).filter((page) => vault.getFileByPath(page.path));
		const unchanged = new Set<PageState>();
		for (const page of pages) {
			if (hashBody(parseNote(await fs.read(page.path)).body) === page.hash) unchanged.add(page);
		}

		if (root && !vault.getFolderByPath(root)) await vault.createFolder(root);
		for (const { from, to } of moves) {
			const folder = vault.getFolderByPath(from);
			if (folder) await fileManager.renameFile(folder, to);
		}
		for (const page of pages) {
			const move = moves.find(({ from }) => page.path.startsWith(`${from}/`));
			if (move) {
				page.path = move.to + page.path.slice(move.from.length);
				if (page.remotePath.startsWith(`${move.from}/`)) page.remotePath = move.to + page.remotePath.slice(move.from.length);
			}
			// Whether Obsidian updated the links to images depends on the user's settings.
			const note = await fs.read(page.path);
			const updated = moves.reduce(
				(text, { from, to }) => text.replaceAll(`](${encodeLinkPath(from)}/`, `](${encodeLinkPath(to)}/`),
				note,
			);
			if (updated !== note) await fs.write(page.path, updated);
			// New links are no change to upload.
			if (unchanged.has(page)) page.hash = hashBody(parseNote(updated).body);
		}
		if (oldRoot) await fs.removeFolderIfEmpty(oldRoot);
		settings.rootFolder = root;
	});
	await plugin.saveSettings();
}
