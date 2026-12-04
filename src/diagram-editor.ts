import {
	type App,
	arrayBufferToBase64,
	base64ToArrayBuffer,
	type Editor,
	getLanguage,
	type MarkdownFileInfo,
	MarkdownView,
	Modal,
	Notice,
	setIcon,
} from 'obsidian';
import { t } from './i18n';
import type DocmostSyncPlugin from './main';
import { showsFile } from './obsidian-fs';
import { createDiagram, drawioDiagrams, loadDiagram, saveDiagram } from './sync/diagrams';

/** The Draw.io editor Docmost uses by default as well. */
const EDITOR_URL = 'https://embed.diagrams.net';

/** Shows an edit button on the Draw.io diagrams in notes while the mouse is over them. */
export function addDiagramButtons(plugin: DocmostSyncPlugin): void {
	const { vault, workspace } = plugin.app;

	const onMouseOver = (event: MouseEvent): void => {
		const img = event.target as HTMLElement;
		const parent = img.parentElement;
		if (!parent || img.tagName !== 'IMG' || parent.find('.docmost-sync-edit-diagram')) return;
		const diagram = drawioDiagrams(plugin.state).find(({ path }) => {
			const file = vault.getFileByPath(path);
			return file && showsFile(plugin.app, img, file);
		});
		if (!diagram) return;

		const button = parent.createDiv({
			cls: 'clickable-icon docmost-sync-edit-diagram',
			attr: { 'aria-label': t.editDiagram },
		});
		setIcon(button, 'pencil');
		button.setCssStyles({ top: `${img.offsetTop}px`, left: `${img.offsetLeft}px` });
		// Keeps the editor from moving the cursor to the image.
		button.addEventListener('mousedown', (e) => {
			e.preventDefault();
			e.stopPropagation();
		});
		button.addEventListener('click', (e) => {
			e.stopPropagation();
			void openDiagram(plugin, diagram.id);
		});
		parent.addEventListener('mouseleave', () => button.remove(), { once: true });
	};

	plugin.registerDomEvent(workspace.containerEl, 'mouseover', onMouseOver);
	plugin.registerEvent(
		workspace.on('window-open', ({ doc }) => plugin.registerDomEvent(doc, 'mouseover', onMouseOver)),
	);
}

async function openDiagram(plugin: DocmostSyncPlugin, id: string): Promise<void> {
	try {
		// Always starts with Docmost's latest version, which may not be synced yet.
		const diagram = await loadDiagram(plugin.getClient(), id);
		new DiagramEditor(plugin.app, diagram.svg, async (svg) => {
			const { newerVersion } = await plugin.betweenSyncs((fs) =>
				saveDiagram(plugin.getClient(), fs, plugin.state, { ...diagram, svg }),
			);
			if (newerVersion) diagram.savedAt = newerVersion;
			return !newerVersion;
		}).open();
	} catch (err) {
		new Notice(t.diagramFailed(err instanceof Error ? err.message : String(err)));
	}
}

/** Adds a command and an entry in the editor's "Insert" menu for new Draw.io diagrams. */
export function addInsertDiagram(plugin: DocmostSyncPlugin): void {
	plugin.addCommand({
		id: 'insert-drawio-diagram',
		name: t.insertDiagram,
		editorCheckCallback: (checking, editor, info) => {
			const spaceFolder = plugin.spaceFolderOf(info.file?.path ?? '');
			if (spaceFolder !== null && !checking) void insertDiagram(plugin, editor, info, spaceFolder);
			return spaceFolder !== null;
		},
	});
	plugin.registerEvent(
		plugin.app.workspace.on('editor-menu', (menu, editor, info) => {
			const spaceFolder = plugin.spaceFolderOf(info.file?.path ?? '');
			if (spaceFolder === null) return;
			menu.addItem((item) =>
				item
					.setSection('selection.insert.advanced')
					.setTitle(t.drawioDiagram)
					.setIcon('workflow')
					.onClick(() => void insertDiagram(plugin, editor, info, spaceFolder)),
			);
		}),
	);
}

async function insertDiagram(
	plugin: DocmostSyncPlugin,
	editor: Editor,
	info: MarkdownView | MarkdownFileInfo,
	spaceFolder: string,
): Promise<void> {
	const { vault, fileManager } = plugin.app;
	const findPage = () => Object.keys(plugin.state.pages).find((id) => plugin.state.pages[id]?.path === info.file?.path);
	let pageId = findPage();
	if (!pageId) {
		// A new note gets its page in Docmost with the next sync.
		if (info instanceof MarkdownView) await info.save();
		await plugin.runSync();
		pageId = findPage();
	}
	if (!pageId) return; // the sync has shown the reason

	const page = pageId;
	new DiagramEditor(plugin.app, null, async (svg) => {
		const path = await plugin.betweenSyncs((fs) =>
			createDiagram(plugin.getClient(), fs, plugin.state, page, spaceFolder, svg),
		);
		const file = vault.getFileByPath(path);
		if (!file || !info.file) return true;
		const cursor = editor.getCursor('to');
		// Only on its own line it becomes a diagram in Docmost.
		const line = editor.getLine(cursor.line);
		const before = line.slice(0, cursor.ch).trim() ? '\n\n' : '';
		const after = line.slice(cursor.ch).trim() ? '\n\n' : '';
		editor.replaceRange(`${before}!${fileManager.generateMarkdownLink(file, info.file.path)}${after}`, cursor);
		return true;
	}).open();
}

class DiagramEditor extends Modal {
	private frame: HTMLIFrameElement | null = null;
	private modified = false;

	/**
	 * `svg` is null for a new diagram. `save` returns false if the diagram was changed in Docmost
	 * in the meantime; then nothing is saved until the user saves again.
	 */
	constructor(
		app: App,
		private readonly svg: ArrayBuffer | null,
		private readonly onSave: (svg: ArrayBuffer) => Promise<boolean>,
	) {
		super(app);
	}

	onOpen(): void {
		this.modalEl.addClass('docmost-sync-diagram-editor');
		const params = new URLSearchParams({
			embed: '1',
			proto: 'json',
			spin: '1',
			libraries: '1',
			saveAndExit: '1',
			noSaveBtn: '1',
			ui: this.modalEl.doc.body.hasClass('theme-dark') ? 'dark' : 'kennedy',
			lang: getLanguage(),
		});
		this.frame = this.contentEl.createEl('iframe', { attr: { src: `${EDITOR_URL}/?${params.toString()}` } });
		this.frame.win.addEventListener('message', this.onMessage);
	}

	onClose(): void {
		this.frame?.win.removeEventListener('message', this.onMessage);
		this.contentEl.empty();
	}

	/** Closing with unsaved changes only works the second time. */
	close(): void {
		if (this.modified) {
			this.modified = false;
			// Not a notice, which would cover the close button.
			this.setTitle(t.diagramUnsaved);
			return;
		}
		super.close();
	}

	private readonly onMessage = (event: MessageEvent<string>): void => {
		if (event.origin !== EDITOR_URL || event.source !== this.frame?.contentWindow) return;
		const message = JSON.parse(event.data) as { event: string; data?: string };
		if (message.event === 'init') {
			const xml = this.svg ? `data:image/svg+xml;base64,${arrayBufferToBase64(this.svg)}` : '';
			this.send({ action: 'load', autosave: 1, xml });
		} else if (message.event === 'autosave') {
			this.modified = true;
			this.setTitle('');
		} else if (message.event === 'save') {
			this.send({ action: 'export', format: 'xmlsvg' });
		} else if (message.event === 'export' && message.data) {
			void this.save(base64ToArrayBuffer(message.data.slice(message.data.indexOf(',') + 1)));
		} else if (message.event === 'exit') {
			this.modified = false; // the editor has already asked
			this.close();
		}
	};

	private send(message: object): void {
		this.frame?.contentWindow?.postMessage(JSON.stringify(message), EDITOR_URL);
	}

	private async save(svg: ArrayBuffer): Promise<void> {
		try {
			if (!(await this.onSave(svg))) {
				this.setTitle(t.diagramConflict);
				return;
			}
			this.modified = false;
			this.close();
		} catch (err) {
			this.setTitle(t.diagramFailed(err instanceof Error ? err.message : String(err)));
		}
	}
}
