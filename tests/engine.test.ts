import { describe, expect, it, vi } from 'vitest';
import type { DocmostClient, SidebarPage } from '../src/api';
import { attachmentFileName, decide, SyncEngine } from '../src/sync/engine';
import { hashBody } from '../src/sync/markdown';
import { emptyState, type SyncState } from '../src/sync/state';
import { MemoryFs } from './memory-fs';

describe('decide', () => {
	it('covers all four cases', () => {
		expect(decide(false, false)).toBe('none');
		expect(decide(true, false)).toBe('push');
		expect(decide(false, true)).toBe('pull');
		expect(decide(true, true)).toBe('conflict');
	});
});

describe('attachmentFileName', () => {
	it('keeps the name and adds a short id suffix', () => {
		expect(attachmentFileName('01a1d06d-9ad7-728d-a728-6bd2ebe9889f', 'my:photo.png')).toBe('my photo-ebe9889f.png');
		expect(attachmentFileName('01a1d06d-9ad7-728d-a728-6bd2ebe9889f', 'README')).toBe('README-ebe9889f');
	});
});

describe('SyncEngine with notes that are being edited', () => {
	const space = { id: 's1', name: 'Space', slug: 'space' };
	const path = 'Docmost/Space/Page.md';
	const node: SidebarPage = {
		id: 'p1',
		slugId: 'abc',
		title: 'Page',
		parentPageId: null,
		position: 'a0',
		updatedAt: 't1',
		hasChildren: false,
	};

	function setup(remoteNodes: SidebarPage[]) {
		const fs = new MemoryFs();
		const state = emptyState();
		const client = {
			baseUrl: 'https://docs.example.com',
			listChildren: vi.fn(async () => remoteNodes),
			updatePage: vi.fn(async (pageId: string, update: { markdown?: string }) => ({
				id: pageId,
				slugId: 'abc',
				title: 'Page',
				spaceId: 's1',
				parentPageId: null,
				updatedAt: 't2',
				content: update.markdown ?? '',
			})),
			createPage: vi.fn(),
		};
		const engine = new SyncEngine(client as unknown as DocmostClient, fs, state, 'Docmost');
		return { fs, state, client, engine };
	}

	/** A linked note whose last synced body was "Old"; `body` is its current content. */
	function linkedNote(fs: MemoryFs, state: SyncState, body: string) {
		fs.files.set(path, `---\ndocmost_id: "p1"\n---\n${body}`);
		fs.mtimes.set(path, 1000);
		state.pages.p1 = { spaceId: 's1', path, remotePath: path, remoteUpdatedAt: 't1', hash: hashBody('Old\n') };
	}

	it('pushes a recently edited note only once it is no longer being edited', async () => {
		const { fs, state, client, engine } = setup([node]);
		linkedNote(fs, state, 'New\n');

		expect(await engine.sync([space], { skipModifiedAfter: 500 })).toMatchObject({ pushed: 0, errors: [] });
		expect(client.updatePage).not.toHaveBeenCalled();

		expect(await engine.sync([space], { skipModifiedAfter: 2000 })).toMatchObject({ pushed: 1, errors: [] });
		expect(client.updatePage).toHaveBeenCalledOnce();
	});

	it('does not create a page for a new note that is being edited', async () => {
		const { fs, client, engine } = setup([]);
		fs.files.set('Docmost/Space/Draft.md', 'Draft\n');
		fs.mtimes.set('Docmost/Space/Draft.md', 1000);

		expect(await engine.sync([space], { skipModifiedAfter: 500 })).toMatchObject({ created: 0, errors: [] });
		expect(client.createPage).not.toHaveBeenCalled();
	});

	it('does not trash a note that is being edited when its page was deleted in Docmost', async () => {
		const { fs, state, engine } = setup([]);
		linkedNote(fs, state, 'Old\n');

		expect(await engine.sync([space], { skipModifiedAfter: 500 })).toMatchObject({ deleted: 0, kept: [] });
		expect(fs.files.has(path)).toBe(true);
		expect(state.pages.p1).toBeDefined();

		expect(await engine.sync([space])).toMatchObject({ deleted: 1 });
		expect(fs.trashed).toEqual([path]);
	});
});

describe('SyncEngine with notes synced before callouts were converted', () => {
	it('pulls them once more', async () => {
		const path = 'Docmost/Space/Page.md';
		const old = ':::info\nText\n:::\n';
		const fs = new MemoryFs();
		const state = emptyState();
		fs.files.set(path, `---\ndocmost_id: "p1"\n---\n${old}`);
		state.pages.p1 = { spaceId: 's1', path, remotePath: path, remoteUpdatedAt: 't1', hash: hashBody(old) };
		const page = { id: 'p1', slugId: 'abc', title: 'Page', parentPageId: null, updatedAt: 't1' };
		const client = {
			baseUrl: 'https://docs.example.com',
			listChildren: async () => [{ ...page, position: 'a0', hasChildren: false }],
			getPage: async () => ({ ...page, spaceId: 's1', content: old }),
		};
		const engine = new SyncEngine(client as unknown as DocmostClient, fs, state, 'Docmost');
		const space = { id: 's1', name: 'Space', slug: 'space' };

		expect(await engine.sync([space])).toMatchObject({ pulled: 1, conflicts: [], errors: [] });
		expect(fs.text(path)).toContain('\n> [!info]\n> Text\n');
		expect(await engine.sync([space])).toMatchObject({ pulled: 0, pushed: 0, errors: [] });
	});
});

describe('SyncEngine at the top level of the vault', () => {
	const space = { id: 's1', name: 'Space', slug: 'space' };
	const node = { id: 'p1', slugId: 'abc', title: 'Page', parentPageId: null, position: 'a0', updatedAt: 't1', hasChildren: false };

	function setup() {
		const fs = new MemoryFs();
		const state = emptyState();
		const client = {
			baseUrl: 'https://docs.example.com',
			listChildren: vi.fn(async () => [node]),
			getPage: vi.fn(async () => ({ ...node, spaceId: 's1', content: 'Text' })),
			createPage: vi.fn(),
		};
		const engine = new SyncEngine(client as unknown as DocmostClient, fs, state, '');
		return { fs, client, engine };
	}

	it('syncs the space folder and does not read other notes', async () => {
		const { fs, engine } = setup();
		fs.files.set('Private.md', 'Private');
		fs.files.set('Spaceship/Private.md', 'Private');
		const read = vi.spyOn(fs, 'read');
		expect(await engine.sync([space])).toMatchObject({ pulled: 1, created: 0, errors: [] });
		expect(fs.text('Space/Page.md')).toContain('Text');
		expect(await engine.sync([space])).toMatchObject({ pulled: 0, created: 0, errors: [] });
		expect(read.mock.calls.flat()).toEqual(['Space/Page.md']);
	});

	it('does not upload the notes of a folder that only has the same name as a space', async () => {
		const { fs, client, engine } = setup();
		fs.files.set('Space/Private.md', 'Private');
		const result = await engine.sync([space]);
		expect(result.errors).toEqual([expect.stringContaining('"Space" already has notes')]);
		expect(client.createPage).not.toHaveBeenCalled();
		expect([...fs.files.keys()]).toEqual(['Space/Private.md']);
	});
});

describe('SyncEngine with diagrams', () => {
	const space = { id: 's1', name: 'Space', slug: 'space' };
	const path = 'Docmost/Space/Page.md';
	const id = '01a1d06d-9ad7-728d-a728-6bd2ebe9889f';
	const local = 'Docmost/Space/_attachments/diagram.drawio-ebe9889f.svg';

	/** A page with a diagram that was last saved at `saved`. */
	function setup() {
		const fs = new MemoryFs();
		const state = emptyState();
		const page = { id: 'p1', slugId: 'abc', title: 'Page', parentPageId: null, position: 'a0', updatedAt: 't1', hasChildren: false, saved: 1 };
		const client = {
			baseUrl: 'https://docs.example.com',
			listChildren: vi.fn(async () => [page]),
			getPage: vi.fn(async () => ({ ...page, spaceId: 's1', content: `![diagram.drawio.svg](/api/files/${id}/diagram.drawio.svg?t=${page.saved})` })),
			downloadFile: vi.fn(async () => new ArrayBuffer(page.saved)),
		};
		const engine = new SyncEngine(client as unknown as DocmostClient, fs, state, 'Docmost');
		return { fs, state, page, client, engine };
	}

	it('downloads a diagram again only after it was edited in Docmost', async () => {
		const { fs, page, client, engine } = setup();
		expect(await engine.sync([space])).toMatchObject({ pulled: 1, errors: [] });
		expect(fs.text(path)).toContain(`![diagram.drawio.svg](${local})`);

		page.updatedAt = 't2'; // only the text changed
		expect(await engine.sync([space])).toMatchObject({ pulled: 1, errors: [] });
		expect(client.downloadFile).toHaveBeenCalledTimes(1);

		Object.assign(page, { updatedAt: 't3', saved: 2 });
		expect(await engine.sync([space])).toMatchObject({ pulled: 1, errors: [] });
		expect((await fs.readBinary(local)).byteLength).toBe(2);
		expect(fs.files.size).toBe(2);
	});

	it('pulls notes once more that were synced before diagrams were downloaded', async () => {
		const { fs, state, client, engine } = setup();
		const body = (await client.getPage()).content;
		fs.files.set(path, `---\ndocmost_id: "p1"\n---\n${body}\n`);
		state.pages.p1 = { spaceId: 's1', path, remotePath: path, remoteUpdatedAt: 't1', hash: hashBody(body) };
		expect(await engine.sync([space])).toMatchObject({ pulled: 1, errors: [], conflicts: [] });
		expect(fs.text(path)).toContain(`![diagram.drawio.svg](${local})`);
		expect(await engine.sync([space])).toMatchObject({ pulled: 0, pushed: 0 });
	});
});

describe('SyncEngine removes attachments of deleted pages', () => {
	const space = { id: 's1', name: 'Space', slug: 'space' };
	const path = 'Docmost/Space/Page.md';
	const image = 'Docmost/Space/_attachments/pic-1234abcd.png';
	const body = `![pic](Docmost/Space/_attachments/pic-1234abcd.png)\n`;

	/** The page of `path` was deleted in Docmost; its note still links to `image`. */
	function setup(noteBody = body) {
		const fs = new MemoryFs();
		const state = emptyState();
		fs.files.set(path, `---\ndocmost_id: "p1"\n---\n${noteBody}`);
		fs.files.set(image, new ArrayBuffer(1));
		state.pages.p1 = { spaceId: 's1', path, remotePath: path, remoteUpdatedAt: 't1', hash: hashBody(body) };
		state.attachments.a1 = { path: image, url: '/api/files/a1/pic.png' };
		const client = { baseUrl: 'https://docs.example.com', listChildren: vi.fn(async () => []) };
		const engine = new SyncEngine(client as unknown as DocmostClient, fs, state, 'Docmost');
		return { fs, state, engine };
	}

	it('trashes an attachment no other note links to and removes the empty folder', async () => {
		const { fs, state, engine } = setup();
		expect(await engine.sync([space])).toMatchObject({ deleted: 1, errors: [] });
		expect(fs.trashed).toEqual([path, image]);
		expect(state.attachments).toEqual({});
		expect(fs.removedFolders).toContain('Docmost/Space/_attachments');
	});

	it('keeps an attachment linked from the properties of another note', async () => {
		const { fs, engine } = setup();
		fs.files.set('Other.md', '---\ncover: "[[pic-1234abcd.png]]"\n---\nText\n');
		await engine.sync([space]);
		expect(fs.trashed).toEqual([path]);
	});

	it('keeps an attachment shown on a canvas', async () => {
		const { fs, engine } = setup();
		fs.files.set('Board.canvas', JSON.stringify({ nodes: [{ id: 'n', type: 'file', file: image }], edges: [] }));
		await engine.sync([space]);
		expect(fs.trashed).toEqual([path]);
	});

	it('keeps everything if a canvas cannot be read', async () => {
		const { fs, engine } = setup();
		fs.files.set('Broken.canvas', '{ not json');
		expect((await engine.sync([space])).errors).toHaveLength(1);
		expect(fs.trashed).toEqual([path]);
	});

	it('keeps the attachments if the note cannot be moved to the trash', async () => {
		const { fs, state, engine } = setup();
		fs.failTrash.add(path);
		expect((await engine.sync([space])).errors).toHaveLength(1);
		expect(fs.files.has(image)).toBe(true);
		expect(state.attachments.a1).toBeDefined();
	});

	it('keeps an attachment that another note links to, also outside the space folders', async () => {
		const { fs, state, engine } = setup();
		fs.files.set('Journal/Today.md', 'See ![[pic-1234abcd.png]]\n');
		expect(await engine.sync([space])).toMatchObject({ deleted: 1, errors: [] });
		expect(fs.trashed).toEqual([path]);
		expect(state.attachments.a1).toBeDefined();
	});

	it('never trashes files the sync does not track', async () => {
		const { fs, state, engine } = setup();
		delete state.attachments.a1;
		await engine.sync([space]);
		expect(fs.trashed).toEqual([path]);
		expect(fs.files.has(image)).toBe(true);
	});

	it('keeps the attachments of a locally modified note that is kept', async () => {
		const { fs, engine } = setup(`${body}\nLocal edit\n`);
		expect(await engine.sync([space])).toMatchObject({ deleted: 0, kept: [path] });
		expect(fs.trashed).toEqual([]);
		expect(fs.files.has(image)).toBe(true);
	});
});
