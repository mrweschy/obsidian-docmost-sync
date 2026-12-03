import { describe, expect, it } from 'vitest';
import { calloutsToDocmost, calloutsToObsidian } from '../src/sync/callouts';

const text = (...lines: string[]) => lines.join('\n');

describe('calloutsToObsidian', () => {
	it('converts callouts, using a bold first paragraph as title', () => {
		expect(calloutsToObsidian(text('a', '', ':::info', 'one  ', 'two', '', 'three', ':::', '', 'b'))).toBe(
			text('a', '', '> [!info]', '> one  ', '> two', '>', '> three', '', 'b'),
		);
		expect(calloutsToObsidian(text(':::note', '**Title**', '', 'text', ':::'))).toBe(text('> [!note] Title', '> text'));
		expect(calloutsToObsidian(text(':::danger', '**Only a title**', ':::'))).toBe('> [!danger] Only a title');
		expect(calloutsToObsidian(text(':::info', '**Use** `x` **and** [**l**](https://x.y)', '', 'text', ':::'))).toBe(
			text('> [!info] Use `x` and [l](https://x.y)', '> text'),
		);
		expect(calloutsToObsidian(text(':::info', '', ':::'))).toBe('> [!info]');
	});

	it('keeps bold text that is not a paragraph of its own in the body', () => {
		expect(calloutsToObsidian(text(':::info', '**Bold** text', ':::'))).toBe(text('> [!info]', '> **Bold** text'));
		expect(calloutsToObsidian(text(':::info', '**Bold**  ', 'text', ':::'))).toBe(text('> [!info]', '> **Bold**  ', '> text'));
	});

	it('converts callouts in callouts, lists and quotes', () => {
		expect(calloutsToObsidian(text(':::info', 'outer', '', ':::warning', 'inner', ':::', '', 'after', ':::'))).toBe(
			text('> [!info]', '> outer', '>', '> > [!warning]', '> > inner', '>', '> after'),
		);
		expect(calloutsToObsidian(text('- item', '  ', '  :::info', '  a', '  ', '  b', '  :::', '  ', '- next'))).toBe(
			text('- item', '  ', '  > [!info]', '  > a', '  >', '  > b', '  ', '- next'),
		);
		expect(calloutsToObsidian(text('> quote', '> ', '> :::info', '> a', '> :::'))).toBe(text('> quote', '> ', '> > [!info]', '> > a'));
	});

	it('leaves code blocks and incomplete callouts alone', () => {
		const code = text('```', ':::info', 'a', ':::', '```');
		expect(calloutsToObsidian(code)).toBe(code);
		expect(calloutsToObsidian(text(':::info', code, ':::'))).toBe(text('> [!info]', '> ```', '> :::info', '> a', '> :::', '> ```'));
		for (const incomplete of [text(':::info', 'a'), text('- a', '  :::info', 'text', '  :::')]) {
			expect(calloutsToObsidian(incomplete)).toBe(incomplete);
		}
	});

	it('keeps the type and folding a callout already has in the note', () => {
		const docmost = text(':::info', '**New**', ':::', '', ':::info', '**My \\_tip\\_**', '', 'changed', ':::', '', ':::danger', '**Was a todo**', ':::');
		const note = text('> [!tip]- My _tip_', '> text', '', '> [!todo] Was a todo');
		expect(calloutsToObsidian(docmost, note)).toBe(
			text('> [!info] New', '', '> [!tip]- My \\_tip\\_', '> changed', '', '> [!danger] Was a todo'),
		);
	});
});

describe('calloutsToDocmost', () => {
	const open = (type: string) => `<div data-type="callout" data-callout-type="${type}">`;
	// Blank lines around blocks do not matter.
	const convert = (markdown: string) => calloutsToDocmost(markdown).split('\n').filter((line) => line.trim());

	it('converts callouts with and without title', () => {
		expect(calloutsToDocmost(text('a', '', '> [!note]+ Title', '> text', '>', '> more', '', 'b'))).toBe(
			text('a', '', '', open('note'), '', '<strong>Title</strong>', '', 'text', '', 'more', '', '</div>', '', '', 'b'),
		);
		expect(convert(text('>[!WARNING]', '>text'))).toEqual([open('warning'), 'text', '</div>']);
	});

	it('maps types Docmost does not have', () => {
		const types = ['tip', 'done', 'caution', 'bug', 'quote', 'my-type', 'constructor'];
		expect(types.map((type) => convert(`> [!${type}]`)[0])).toEqual(
			['info', 'success', 'warning', 'danger', 'default', 'info', 'info'].map(open),
		);
	});

	it('converts callouts in callouts, lists and quotes', () => {
		expect(convert(text('> [!info] Outer', '> > [!danger] Inner', '> > text', '> after'))).toEqual([
			open('info'), '<strong>Outer</strong>', open('danger'), '<strong>Inner</strong>', 'text', '</div>', 'after', '</div>',
		]);
		expect(convert(text('- item', '  > [!info]', '  > text'))).toEqual(['- item', `  ${open('info')}`, '  text', '  </div>']);
		expect(convert(text('> quote', '> > [!info]', '> > text')).filter((line) => line !== '> ')).toEqual([
			'> quote', `> ${open('info')}`, '> text', '> </div>',
		]);
	});

	it('leaves quotes and code blocks alone', () => {
		const other = text('> quote', '> [!info] not a callout', '', '```', '> [!info]', '```', '', '- ```', '  > [!info]', '  ```');
		expect(calloutsToDocmost(other)).toBe(other);
	});
});
