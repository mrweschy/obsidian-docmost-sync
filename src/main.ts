import { debounce, Notice, Plugin, type TAbstractFile, TFile } from 'obsidian';
import { type AuthConfig, DocmostClient } from './api';
import { addDiagramButtons, addInsertDiagram } from './diagram-editor';
import { obsidianHttp } from './http';
import { t } from './i18n';
import { ObsidianFs } from './obsidian-fs';
import { PageFolders } from './page-folders';
import { hideEmptyPropertyBoxes } from './property-box';
import { normalizeRoot } from './root-folder';
import {
	DEFAULT_SETTINGS,
	type DocmostSettings,
	DocmostSettingTab,
	SECRET_API_KEY,
	SECRET_PASSWORD,
	type SpaceSetting,
	SYNC_AFTER_EDIT_SECONDS,
} from './settings';
import { ATTACHMENTS_FOLDER, SyncEngine, type SyncFs, type SyncResult } from './sync/engine';
import { joinPath, sanitizeName } from './sync/paths';
import { emptyState, type SyncState } from './sync/state';

/** Automatic syncs leave notes alone that were modified this recently, because they are being edited. */
const ACTIVE_EDIT_WINDOW_MS = 15_000;

const HIDE_ATTACHMENTS_CLASS = 'docmost-sync-hide-attachments';

/** Internal Vault method Obsidian uses to place pasted and dropped files (not part of the public API). */
type AttachmentPathFn = (name: string, extension: string, sourceFile: TFile | null) => Promise<string>;

interface PluginData {
	settings: DocmostSettings;
	state: SyncState;
}

export default class DocmostSyncPlugin extends Plugin {
	settings: DocmostSettings = { ...DEFAULT_SETTINGS };
	state: SyncState = emptyState();
	private client: DocmostClient | null = null;
	private syncing = false;
	/** An automatic sync was requested while another sync was running. */
	private syncAgain = false;
	private intervalId: number | null = null;
	private statusEl: HTMLElement | null = null;
	private readonly syncAfterEdit = debounce(() => void this.runSync(true), SYNC_AFTER_EDIT_SECONDS * 1000, true);
	private readonly pageFolders = new PageFolders(this);

	async onload(): Promise<void> {
		const data = ((await this.loadData()) ?? {}) as Partial<PluginData>;
		this.settings = { ...DEFAULT_SETTINGS, ...data.settings };
		this.settings.rootFolder = normalizeRoot(this.settings.rootFolder);
		this.state = { ...emptyState(), ...data.state };

		this.addSettingTab(new DocmostSettingTab(this.app, this));
		this.addRibbonIcon('refresh-cw', t.ribbonSync, () => void this.runSync());
		this.addCommand({ id: 'sync-now', name: t.commandSync, callback: () => void this.runSync() });
		addInsertDiagram(this);
		this.statusEl = this.addStatusBarItem();
		this.scheduleIntervalSync();
		this.redirectAttachments();
		this.applyAttachmentVisibility();

		// Vault events also fire for every existing file while Obsidian starts up,
		// so only listen once the layout is ready.
		this.app.workspace.onLayoutReady(() => {
			this.registerEvent(this.app.vault.on('modify', (file) => this.onLocalChange(file)));
			this.registerEvent(this.app.vault.on('create', (file) => this.onLocalChange(file)));
			this.registerEvent(
				this.app.vault.on('rename', (file, oldPath) => {
					this.onRenamed(file, oldPath);
					this.onLocalChange(file);
				}),
			);
			this.pageFolders.load();
			hideEmptyPropertyBoxes(this);
			addDiagramButtons(this);
			if (this.settings.syncOnStartup) void this.runSync(true);
		});
	}

	onunload(): void {
		this.syncAfterEdit.cancel();
		document.body.removeClass(HIDE_ATTACHMENTS_CLASS);
	}

	async saveSettings(): Promise<void> {
		this.resetClient();
		this.scheduleIntervalSync();
		this.applyAttachmentVisibility();
		this.pageFolders.render();
		await this.savePluginData();
	}

	/** The CSS in styles.css hides `_attachments` folders in the file explorer while this class is set. */
	private applyAttachmentVisibility(): void {
		document.body.toggleClass(HIDE_ATTACHMENTS_CLASS, this.settings.hideAttachments);
	}

	/** Returns a client for the current settings; it is reused so the login token stays cached. */
	getClient(): DocmostClient {
		if (this.client) return this.client;
		const { baseUrl, authMode, email } = this.settings;
		if (!baseUrl) throw new Error(t.missingUrl);

		let auth: AuthConfig;
		if (authMode === 'apiKey') {
			const apiKey = this.app.secretStorage.getSecret(SECRET_API_KEY);
			if (!apiKey) throw new Error(t.missingApiKey);
			auth = { mode: 'apiKey', apiKey };
		} else {
			const password = this.app.secretStorage.getSecret(SECRET_PASSWORD);
			if (!email || !password) throw new Error(t.missingPassword);
			auth = { mode: 'password', email, password };
		}
		this.client = new DocmostClient(baseUrl, auth, obsidianHttp);
		return this.client;
	}

	resetClient(): void {
		this.client = null;
	}

	private scheduleIntervalSync(): void {
		if (this.intervalId !== null) window.clearInterval(this.intervalId);
		this.intervalId = null;
		const minutes = this.settings.syncInterval;
		if (minutes > 0) {
			this.intervalId = this.registerInterval(window.setInterval(() => void this.runSync(true), minutes * 60_000));
		}
	}

	private onLocalChange(file: TAbstractFile): void {
		if (!this.settings.syncAfterEdit || !(file instanceof TFile) || file.extension !== 'md') return;
		if (this.spaceFolderOf(file.path) !== null) this.syncAfterEdit();
	}

	/** Keeps the attachment paths in the sync state current when files or folders are moved. */
	private onRenamed(file: TAbstractFile, oldPath: string): void {
		let changed = false;
		for (const attachment of Object.values(this.state.attachments)) {
			if (attachment.path === oldPath || attachment.path.startsWith(`${oldPath}/`)) {
				attachment.path = file.path + attachment.path.slice(oldPath.length);
				changed = true;
			}
		}
		if (changed) void this.savePluginData();
	}

	isSyncing(): boolean {
		return this.syncing;
	}

	/** The folder of the enabled space that contains `path`, or null. */
	spaceFolderOf(path: string): string | null {
		for (const space of this.settings.spaces) {
			const folder = joinPath(this.settings.rootFolder, sanitizeName(space.name));
			if (space.enabled && path.startsWith(`${folder}/`)) return folder;
		}
		return null;
	}

	/**
	 * Files pasted or dropped into a note of a synced space are stored in the space's
	 * attachment folder. Obsidian has no public API for this, so the internal Vault method
	 * is wrapped (as other attachment plugins do); notes elsewhere keep Obsidian's setting.
	 */
	private redirectAttachments(): void {
		const vault = this.app.vault as unknown as { getAvailablePathForAttachments?: AttachmentPathFn };
		const original = vault.getAvailablePathForAttachments;
		if (typeof original !== 'function') return;

		vault.getAvailablePathForAttachments = async (name, extension, sourceFile) => {
			const spaceFolder = sourceFile ? this.spaceFolderOf(sourceFile.path) : null;
			if (spaceFolder === null) return original.call(this.app.vault, name, extension, sourceFile);

			const folder = joinPath(spaceFolder, ATTACHMENTS_FOLDER);
			if (!this.app.vault.getFolderByPath(folder)) await this.app.vault.createFolder(folder);
			// macOS passes dropped file names decomposed (o + combining diaeresis) while the
			// vault uses composed names, so normalize before looking for a free name.
			const stem = sanitizeName(name.normalize('NFC'));
			const ext = extension ? `.${extension.normalize('NFC')}` : '';
			let path = `${folder}/${stem}${ext}`;
			for (let i = 1; await this.isTaken(path); i++) path = `${folder}/${stem} ${i}${ext}`;
			return path;
		};
		this.register(() => {
			vault.getAvailablePathForAttachments = original;
		});
	}

	/** Asks the file system rather than the vault index, because it may ignore case. */
	isTaken(path: string): Promise<boolean> {
		return this.app.vault.adapter.exists(path);
	}

	/**
	 * Runs a sync. Automatic syncs show no notices except for conflicts; their
	 * progress and errors appear in the status bar.
	 */
	async runSync(auto = false): Promise<void> {
		if (this.syncing) {
			if (auto) this.syncAgain = true;
			else new Notice(t.syncRunning);
			return;
		}
		const enabledSpaces = (): SpaceSetting[] => this.settings.spaces.filter((s) => s.enabled);
		// Spaces that are no longer selected may still have notes here.
		if (enabledSpaces().length === 0 && (!auto || Object.keys(this.state.pages).length === 0)) {
			if (!auto) new Notice(t.noSpacesSelected);
			return;
		}

		this.syncing = true;
		const progress = auto ? null : new Notice(t.syncing, 0);
		this.setStatus(t.syncing);
		try {
			const engine = (fs: SyncFs): SyncEngine =>
				new SyncEngine(this.getClient(), fs, this.state, this.settings.rootFolder);
			const options = auto ? { skipModifiedAfter: Date.now() - ACTIVE_EDIT_WINDOW_MS } : {};
			const removed = await engine(new ObsidianFs(this.app, true)).removeLostSpaces(enabledSpaces(), options);
			if (removed.lost.size > 0) {
				this.settings.spaces = this.settings.spaces.filter((s) => !removed.lost.has(s.id));
				const kept = removed.kept.length > 0 ? `\n${t.summaryKept(removed.kept.length)}` : '';
				new Notice(t.accessLost([...removed.lost.values()]) + kept, 15000);
			}
			const result = await engine(new ObsidianFs(this.app)).sync(enabledSpaces(), options);
			result.errors.unshift(...removed.errors);
			if (result.errors.length) console.error('Docmost sync errors:', result.errors);
			const needsAction = result.conflicts.length > 0 || result.kept.length > 0;
			if (!auto || needsAction) {
				new Notice(summarize(result), needsAction || result.errors.length > 0 ? 15000 : 5000);
			}
			if (result.errors.length) this.setStatus(t.statusErrors(result.errors.length), result.errors[0]);
			else this.setStatus(t.statusSynced(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })));
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			console.error('Docmost sync failed:', err);
			if (!auto) new Notice(t.syncFailed(message));
			this.setStatus(t.statusFailed, message);
		} finally {
			progress?.hide();
			await this.endSync();
		}
	}

	private async endSync(): Promise<void> {
		// The state is updated along the way, so save it even after a failure.
		await this.savePluginData();
		this.syncing = false;
		if (this.syncAgain) {
			this.syncAgain = false;
			void this.runSync(true);
		}
	}

	/** Runs `action` while no sync does, so both do not change the same page at once. */
	async betweenSyncs<T>(action: (fs: SyncFs) => Promise<T>): Promise<T> {
		while (this.syncing) await sleep(100);
		this.syncing = true;
		try {
			return await action(new ObsidianFs(this.app));
		} finally {
			await this.endSync();
		}
	}

	/** Shows the sync status in the status bar; `detail` appears as tooltip. */
	private setStatus(text: string, detail?: string): void {
		if (!this.statusEl) return;
		this.statusEl.setText(text);
		if (detail) this.statusEl.setAttribute('aria-label', detail);
		else this.statusEl.removeAttribute('aria-label');
	}

	private async savePluginData(): Promise<void> {
		const data: PluginData = { settings: this.settings, state: this.state };
		await this.saveData(data);
	}
}

function summarize(r: SyncResult): string {
	const lines = [t.summary(r)];
	if (r.conflicts.length) lines.push(t.summaryConflicts(r.conflicts.length));
	if (r.kept.length) lines.push(t.summaryKept(r.kept.length));
	if (r.errors.length) lines.push(t.summaryErrors(r.errors.length, r.errors[0] as string, r.errors.length > 1));
	return lines.join('\n');
}
