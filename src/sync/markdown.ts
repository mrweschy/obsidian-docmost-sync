// Frontmatter handling, change hashing and link rewriting between
// Docmost file URLs (/api/files/<id>/<name>) and vault paths.

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
// [text](target "title") and ![alt](target); target may be wrapped in <...>.
const MD_LINK = /(!?)\[([^\]]*)\]\(\s*(<[^>]*>|[^)\s]+)(\s+"[^"]*")?\s*\)/g;
const WIKI_EMBED = /!\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]*))?\]\]/g;
// [[target]], [[target#heading|alias]] and ![[target]].
const WIKI_LINK = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g;
// src="..." of HTML embeds such as <img>, <video> or <iframe>.
const HTML_SRC = /<[a-z][^>]*?\ssrc\s*=\s*(["'])([^"']+)\1/gi;
// Diagrams have a query with the time they were last saved: /api/files/<id>/diagram.drawio.svg?t=...
const DOCMOST_FILE = /^\/api\/files\/([0-9a-fA-F-]{36})\/([^/?#]+)(?:\?[^#]*)?$/;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i;
const PDF_EXT = /\.pdf$/i;
// The file names Docmost gives to its Draw.io and Excalidraw diagrams.
const DIAGRAM = /^diagram\.(drawio|excalidraw)\.svg$/;

export interface Note {
	frontmatter: string[];
	body: string;
}

export function parseNote(content: string): Note {
	const match = FRONTMATTER.exec(content);
	if (!match) return { frontmatter: [], body: content };
	return { frontmatter: (match[1] ?? '').split(/\r?\n/), body: content.slice(match[0].length) };
}

export function getFrontmatterValue(lines: string[], key: string): string | undefined {
	for (const line of lines) {
		const match = new RegExp(`^${key}:\\s*(.*)$`).exec(line);
		if (match) return (match[1] ?? '').trim().replace(/^(["'])(.*)\1$/, '$2');
	}
	return undefined;
}

/** Builds a note, setting (or removing, with null) the given top-level keys and keeping all others. */
export function buildNote(frontmatter: string[], updates: Record<string, string | boolean | null>, body: string): string {
	const keys = Object.keys(updates);
	const lines = frontmatter.filter((line) => !keys.some((key) => line.startsWith(`${key}:`)));
	for (const [key, value] of Object.entries(updates)) {
		if (value !== null) lines.push(`${key}: ${typeof value === 'boolean' ? value : JSON.stringify(value)}`);
	}
	return lines.length ? `---\n${lines.join('\n')}\n---\n${body}` : body;
}

export function normalizeBody(body: string): string {
	return body.replace(/\r\n/g, '\n').replace(/\s+$/, '');
}

/** Fast non-cryptographic hash (cyrb53) of the normalized body, used for change detection. */
export function hashBody(body: string): string {
	const text = normalizeBody(body);
	let h1 = 0xdeadbeef;
	let h2 = 0x41c6ce57;
	for (let i = 0; i < text.length; i++) {
		const ch = text.charCodeAt(i);
		h1 = Math.imul(h1 ^ ch, 2654435761);
		h2 = Math.imul(h2 ^ ch, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}

export interface DocmostFileRef {
	id: string;
	/** Decoded original file name. */
	fileName: string;
	/** Server-relative URL including the query, e.g. /api/files/<id>/<name>. */
	url: string;
}

/** Recognizes Docmost file URLs, relative or absolute on the given server. */
export function parseDocmostFileUrl(target: string, baseUrl: string): DocmostFileRef | null {
	let path = target;
	if (path.startsWith(baseUrl + '/')) path = path.slice(baseUrl.length);
	const match = DOCMOST_FILE.exec(path);
	if (!match) return null;
	return { id: match[1] as string, fileName: safeDecode(match[2] as string), url: path };
}

/** Whether `markdown` has links that `localizeLinks` would replace. */
export function hasDocmostFileLinks(markdown: string, baseUrl: string): boolean {
	return [...markdown.matchAll(MD_LINK)].some((match) => parseDocmostFileUrl(unwrapTarget(match[3] as string), baseUrl));
}

/**
 * Pull direction: replaces Docmost file URLs with vault paths returned by `toLocal`.
 *
 * Docmost exports file blocks (e.g. its PDF viewer) as links whose text is the URL itself.
 * Those get the file name as text instead, and a PDF on its own line becomes an embed so
 * Obsidian shows a preview.
 */
export async function localizeLinks(
	markdown: string,
	baseUrl: string,
	toLocal: (ref: DocmostFileRef) => Promise<string>,
): Promise<string> {
	const resolved = new Map<string, { ref: DocmostFileRef; local: string }>();
	for (const match of markdown.matchAll(MD_LINK)) {
		const target = unwrapTarget(match[3] as string);
		const ref = parseDocmostFileUrl(target, baseUrl);
		if (ref && !resolved.has(target)) resolved.set(target, { ref, local: await toLocal(ref) });
	}
	return markdown.replace(
		MD_LINK,
		(full, bang: string, text: string, rawTarget: string, title: string | undefined, offset: number, all: string) => {
			const target = unwrapTarget(rawTarget);
			const file = resolved.get(target);
			if (!file) return full;
			const path = encodeLinkPath(file.local);
			if (!bang && safeDecode(unescapeMarkdown(text)) === safeDecode(target)) {
				const name = file.ref.fileName.replace(/[[\]]/g, '');
				const embed = PDF_EXT.test(file.ref.fileName) && ownLinePrefix(all, offset, full.length) === '';
				return `${embed ? '!' : ''}[${name}](${path}${title ?? ''})`;
			}
			return `${bang}[${text}](${path}${title ?? ''})`;
		},
	);
}

/**
 * Push direction: replaces links to vault files (markdown links and ![[embeds]])
 * with Docmost URLs returned by `toRemote`. Returning null leaves the link unchanged.
 * A PDF embedded on its own, unindented line becomes a Docmost PDF block (sent as HTML,
 * which Docmost's Markdown import accepts), so Docmost shows its PDF viewer. In the same way
 * a diagram on its own line stays editable in Docmost. Other embeds of non-image files become
 * links.
 */
export async function remoteizeLinks(
	markdown: string,
	toRemote: (linkTarget: string) => Promise<string | null>,
): Promise<string> {
	const resolved = new Map<string, string | null>();
	const resolve = async (target: string) => {
		if (!resolved.has(target)) resolved.set(target, await toRemote(target));
	};

	for (const match of markdown.matchAll(MD_LINK)) {
		const target = safeDecode(unwrapTarget(match[3] as string));
		if (isLocalTarget(target)) await resolve(target);
	}
	for (const match of markdown.matchAll(WIKI_EMBED)) await resolve((match[1] as string).trim());

	return markdown
		.replace(
			MD_LINK,
			(full, bang: string, text: string, rawTarget: string, title: string | undefined, offset: number, all: string) => {
				const target = safeDecode(unwrapTarget(rawTarget));
				const remote = resolved.get(target);
				const block = bang && fileBlock(remote ?? unwrapTarget(rawTarget), text, ownLinePrefix(all, offset, full.length));
				if (block) return block;
				if (!remote) return full;
				// Docmost would turn ![x](file.pdf) into a broken image, as for ![[file.pdf]] use a link.
				const image = bang && IMAGE_EXT.test(target) ? '!' : '';
				return `${image}[${text}](${remote}${title ?? ''})`;
			},
		)
		.replace(WIKI_EMBED, (full, rawTarget: string, alias: string | undefined, offset: number, all: string) => {
			const target = rawTarget.trim();
			const remote = resolved.get(target);
			if (!remote) return full;
			const label = alias?.trim() && !/^\d+(x\d+)?$/.test(alias.trim()) ? alias.trim() : '';
			const block = fileBlock(remote, label, ownLinePrefix(all, offset, full.length));
			if (block) return block;
			return `${IMAGE_EXT.test(target) ? '!' : ''}[${label || target.split('/').pop()}](${remote})`;
		});
}

/**
 * Targets of all links and embeds in `markdown` that point into the vault, as written
 * (decoded): Markdown links, wiki links (also in properties) and HTML `src` attributes.
 */
export function localLinkTargets(markdown: string): string[] {
	const targets = new Set<string>();
	for (const match of markdown.matchAll(MD_LINK)) {
		const target = safeDecode(unwrapTarget(match[3] as string));
		if (isLocalTarget(target)) targets.add(target);
	}
	for (const match of markdown.matchAll(WIKI_LINK)) {
		// In tables the alias separator is escaped: [[pic.png\|200]].
		targets.add((match[1] as string).replace(/\\$/, '').trim());
	}
	for (const match of markdown.matchAll(HTML_SRC)) {
		const target = safeDecode(match[2] as string);
		if (isLocalTarget(target)) targets.add(target);
	}
	return [...targets];
}

/**
 * Docmost's block for an embedded PDF or diagram, or null if it has none for the file or the
 * embed is not on its own line. `prefix` comes from `ownLinePrefix`.
 */
function fileBlock(url: string, text: string, prefix: string | null): string | null {
	const ref = parseDocmostFileUrl(url, '');
	if (!ref || prefix === null) return null;
	const attr = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
	// Blank lines make the blocks separate HTML blocks in Markdown.
	const diagram = DIAGRAM.exec(ref.fileName)?.[1];
	if (diagram) {
		const alt = unescapeMarkdown(text);
		const altAttr = alt && alt !== ref.fileName ? ` data-alt="${attr(alt)}"` : '';
		return `<div data-type="${diagram}" data-src="${attr(url)}" data-title="${ref.fileName}" data-attachment-id="${ref.id}"${altAttr}></div>\n${prefix}`;
	}
	// A PDF block does not fit into a list item or blockquote.
	if (prefix || !PDF_EXT.test(ref.fileName)) return null;
	return `\n<div data-type="pdf" src="${attr(url)}" data-name="${attr(ref.fileName)}" data-attachment-id="${ref.id}"></div>\n`;
}

/**
 * If the text at `offset` is the only content of its line: the list indentation and quote
 * markers before it, '' if there are none. Otherwise null.
 */
function ownLinePrefix(text: string, offset: number, length: number): string | null {
	const prefix = text.slice(text.lastIndexOf('\n', offset - 1) + 1, offset);
	const newline = text.indexOf('\n', offset + length);
	const rest = text.slice(offset + length, newline === -1 ? text.length : newline);
	return /^[\s>]*$/.test(prefix) && rest.trim() === '' ? prefix : null;
}

/** Removes Markdown backslash escapes, e.g. `a\_b` -> `a_b`. */
function unescapeMarkdown(text: string): string {
	return text.replace(/\\([\\`*_{}[\]()#+\-.!|~<>])/g, '$1');
}

function isLocalTarget(target: string): boolean {
	return target !== '' && !target.startsWith('#') && !/^[a-z][a-z0-9+.-]*:/i.test(target) && !target.startsWith('/');
}

function unwrapTarget(target: string): string {
	return target.startsWith('<') && target.endsWith('>') ? target.slice(1, -1) : target;
}

export function encodeLinkPath(path: string): string {
	return path.replace(/ /g, '%20').replace(/\(/g, '%28').replace(/\)/g, '%29');
}

function safeDecode(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}
