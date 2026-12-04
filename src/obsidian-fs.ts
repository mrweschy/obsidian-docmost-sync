import { type App, MarkdownView, TFile } from 'obsidian';
import type { SyncFs } from './sync/engine';
import { dirname } from './sync/paths';

/** Whether an image element shows `file`, possibly an older version of it. */
export function showsFile(app: App, img: HTMLElement, file: TFile): boolean {
	// The query is the time the file was modified.
	return img.getAttribute('src')?.split('?')[0] === app.vault.getResourcePath(file).split('?')[0];
}

/** SyncFs backed by Obsidian's Vault API. */
export class ObsidianFs implements SyncFs {
	/** With `deleteForGood`, removed files and folders do not go to the trash. */
	constructor(
		private readonly app: App,
		private readonly deleteForGood = false,
	) {}

	async listMarkdown(folder: string): Promise<string[]> {
		const prefix = folder && `${folder}/`;
		return this.app.vault
			.getMarkdownFiles()
			.filter((f) => f.path.startsWith(prefix))
			.map((f) => f.path);
	}

	async listLinkSources(): Promise<string[]> {
		return this.app.vault
			.getFiles()
			.filter((f) => f.extension === 'md' || f.extension === 'canvas')
			.map((f) => f.path);
	}

	read(path: string): Promise<string> {
		return this.app.vault.read(this.file(path));
	}

	async write(path: string, content: string): Promise<void> {
		const existing = this.app.vault.getFileByPath(path);
		if (existing) return this.app.vault.modify(existing, content);
		await this.ensureFolder(dirname(path));
		await this.app.vault.create(path, content);
	}

	readBinary(path: string): Promise<ArrayBuffer> {
		return this.app.vault.readBinary(this.file(path));
	}

	async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
		const existing = this.app.vault.getFileByPath(path);
		if (existing) {
			await this.app.vault.modifyBinary(existing, data);
			this.refreshImage(existing);
			return;
		}
		await this.ensureFolder(dirname(path));
		await this.app.vault.createBinary(path, data);
	}

	/** Open notes keep showing the old version of an image until they are opened again. */
	private refreshImage(file: TFile): void {
		const url = this.app.vault.getResourcePath(file);
		this.app.workspace.iterateAllLeaves(({ view }) => {
			if (view instanceof MarkdownView) view.previewMode.rerender(true);
			view.containerEl.querySelectorAll('img').forEach((img) => {
				if (showsFile(this.app, img, file)) img.src = url;
			});
		});
	}

	async exists(path: string): Promise<boolean> {
		return this.app.vault.getAbstractFileByPath(path) !== null;
	}

	async modifiedAt(path: string): Promise<number> {
		return this.file(path).stat.mtime;
	}

	async rename(from: string, to: string): Promise<void> {
		await this.ensureFolder(dirname(to));
		// FileManager.renameFile also updates links pointing to the note.
		await this.app.fileManager.renameFile(this.file(from), to);
	}

	trash(path: string): Promise<void> {
		if (this.deleteForGood) return this.app.vault.adapter.remove(path);
		// Respects the user's "deleted files" setting (system trash or .trash).
		return this.app.fileManager.trashFile(this.file(path));
	}

	async removeFolderIfEmpty(path: string): Promise<boolean> {
		const folder = this.app.vault.getFolderByPath(path);
		if (!folder || folder.children.length > 0) return false;
		// The vault index hides dotfiles (e.g. .DS_Store), so check the disk as well.
		const listing = await this.app.vault.adapter.list(path);
		if (listing.files.length > 0 || listing.folders.length > 0) return false;
		if (this.deleteForGood) {
			await this.app.vault.adapter.rmdir(path, true);
			return true;
		}
		// Respects the user's "deleted files" setting like trash(). Unlike a non-forced
		// vault.delete(), which fails with EISDIR on Linux, this also works for folders there.
		await this.app.fileManager.trashFile(folder);
		return true;
	}

	resolveLink(target: string, sourcePath: string): string | null {
		return this.app.metadataCache.getFirstLinkpathDest(target, sourcePath)?.path ?? null;
	}

	private async ensureFolder(path: string): Promise<void> {
		if (!path || this.app.vault.getAbstractFileByPath(path)) return;
		await this.ensureFolder(dirname(path));
		await this.app.vault.createFolder(path);
	}

	private file(path: string): TFile {
		const file = this.app.vault.getFileByPath(path);
		if (!file) throw new Error(`File not found: ${path}`);
		return file;
	}
}
