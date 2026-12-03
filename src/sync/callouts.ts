// Converts between Obsidian callouts (> [!info] Title) and Docmost callouts, which have no
// title, fewer types and are exported as :::info ... :::. A title becomes a bold first paragraph.

// Optional list indentation and outer quotes, then "> [!type|metadata]- Title".
const HEADER = /^((?:[ \t]*>)*[ \t]*)>[ \t]?(\[!([^\]|]+)[^\]]*\][+-]?)[ \t]*(.*)$/;
// ":::info" opens and ":::" closes a callout.
const DOCMOST_MARKER = /^([\s>]*):::([a-z]*)\s*$/;
const FENCE = /^[\s>]*(?:(?:[-*+]|\d+[.)])\s+)*(`{3,}(?!.*`)|~{3,})(.*)$/;
// What a completely bold line consists of; Docmost never makes inline code bold.
const BOLD_PARTS = /\*\*(?:[^*\\]|\\.)+\*\*|`[^`]+`|\]\([^)]*\)|[[\s]/g;

/** Docmost's callout types and the Obsidian types closest to them; all others become "info". */
const DOCMOST_TYPES: Record<string, string[]> = {
	default: ['quote', 'cite'],
	note: [],
	success: ['check', 'done'],
	warning: ['caution', 'attention'],
	danger: ['error', 'failure', 'fail', 'missing', 'bug'],
};

interface Header {
	/** Everything before the callout's own ">". */
	prefix: string;
	/** As written, e.g. "[!tip]-". */
	marker: string;
	docmostType: string;
	title: string;
}

/** Push direction: callouts are sent as HTML, because Docmost's ::: import loses types and nesting. */
export function calloutsToDocmost(markdown: string): string {
	const lines = markdown.split(/\r?\n/);
	const headers = findHeaders(lines);
	const out: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		const header = headers[i];
		if (!header) {
			out.push(lines[i] as string);
			continue;
		}
		const quote = `${header.prefix}>`;
		const body: string[] = [];
		while (lines[i + 1]?.startsWith(quote)) body.push((lines[++i] as string).slice(quote.length).replace(/^ /, ''));
		const block = [
			'',
			`<div data-type="callout" data-callout-type="${header.docmostType}">`,
			'',
			...(header.title ? [`<strong>${header.title}</strong>`, ''] : []),
			...calloutsToDocmost(body.join('\n')).split('\n'),
			'',
			'</div>',
			'',
		];
		out.push(...block.map((line) => header.prefix + line));
	}
	return out.join('\n');
}

/**
 * Pull direction. Callouts that are also in `previous`, the note's current content, keep
 * their marker there, so types unknown to Docmost and the folding survive a sync.
 */
export function calloutsToObsidian(markdown: string, previous = ''): string {
	const lines = markdown.split(/\r?\n/);
	const code = findCode(lines);
	const out: string[] = [];
	const open: { prefix: string; type: string; start: number }[] = [];
	lines.forEach((line, i) => {
		const marker = code[i] ? null : DOCMOST_MARKER.exec(line);
		if (marker?.[2]) open.push({ prefix: marker[1] as string, type: marker[2], start: out.length });
		const callout = marker && !marker[2] ? open.pop() : undefined;
		// Everything up to the end has to be in the same list item or quote as the start.
		if (!callout || ![...out.slice(callout.start), line].every((l) => l.startsWith(callout.prefix) || !l.trim())) {
			out.push(line);
			return;
		}
		const { prefix, type, start } = callout;
		const body = out.splice(start).slice(1).map((l) => l.slice(prefix.length));
		const first = body[0] ?? '';
		let title = '';
		if (first.includes('**') && !first.replace(BOLD_PARTS, '') && !body[1]?.trim()) {
			title = ` ${first.replace(/\*\*/g, '')}`;
			body.splice(0, 2);
		}
		if (!body.some((l) => l.trim())) body.length = 0;
		out.push(`${prefix}> [!${type}]${title}`, ...body.map((l) => `${prefix}>${l.trim() && ` ${l}`}`));
	});
	return keepMarkers(out, previous).join('\n');
}

function keepMarkers(lines: string[], previous: string): string[] {
	const known = findHeaders(previous.split(/\r?\n/)).filter((h) => h !== null);
	const headers = findHeaders(lines);
	return lines.map((line, i) => {
		const header = headers[i];
		if (!header) return line;
		const index = known.findIndex(
			(h) => h.docmostType === header.docmostType && plainText(h.title) === plainText(header.title),
		);
		const match = known.splice(index, index < 0 ? 0 : 1)[0];
		return match ? line.replace(header.marker, () => match.marker) : line;
	});
}

/** For each line the callout it starts, or null. */
function findHeaders(lines: string[]): (Header | null)[] {
	const code = findCode(lines);
	return lines.map((line, i) => {
		const match = code[i] ? null : HEADER.exec(line);
		// Only the first line of a quote makes it a callout.
		if (!match || lines[i - 1]?.startsWith(`${match[1]}>`)) return null;
		const [, prefix, marker, type, title] = match as unknown as [string, string, string, string, string];
		return { prefix, marker, docmostType: docmostType(type), title: title.trim() };
	});
}

function docmostType(type: string): string {
	const name = type.trim().toLowerCase();
	return Object.keys(DOCMOST_TYPES).find((key) => key === name || DOCMOST_TYPES[key]?.includes(name)) ?? 'info';
}

/** For each line whether it belongs to a fenced code block. */
function findCode(lines: string[]): boolean[] {
	let fence = '';
	return lines.map((line) => {
		const match = FENCE.exec(line);
		const marker = match?.[1] ?? '';
		if (!fence) {
			fence = marker;
			return fence !== '';
		}
		if (marker.startsWith(fence) && !match?.[2]?.trim()) fence = '';
		return true;
	});
}

/** Docmost may format or escape a title differently. */
function plainText(text: string): string {
	return text.replace(/[^\p{L}\p{N}]/gu, '');
}
