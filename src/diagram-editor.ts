import { arrayBufferToBase64, base64ToArrayBuffer, getLanguage, Modal, Notice, setIcon } from 'obsidian';
import { t } from './i18n';
import type DocmostSyncPlugin from './main';
import { showsFile } from './obsidian-fs';
import { type Diagram, drawioDiagrams, loadDiagram } from './sync/diagrams';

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
		button.setCssStyles({ top: `${img.offsetTop}px`, left: `${img.offsetLeft + img.offsetWidth}px` });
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
		new DiagramEditor(plugin, await loadDiagram(plugin.getClient(), id)).open();
	} catch (err) {
		new Notice(t.diagramFailed(err instanceof Error ? err.message : String(err)));
	}
}

class DiagramEditor extends Modal {
	private frame: HTMLIFrameElement | null = null;
	private modified = false;

	constructor(
		private readonly plugin: DocmostSyncPlugin,
		private readonly diagram: Diagram,
	) {
		super(plugin.app);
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
			this.send({ action: 'load', autosave: 1, xml: `data:image/svg+xml;base64,${arrayBufferToBase64(this.diagram.svg)}` });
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
		this.diagram.svg = svg;
		try {
			const { newerVersion } = await this.plugin.saveDiagram(this.diagram);
			if (newerVersion) {
				this.diagram.savedAt = newerVersion;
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
