// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Dialogs of the pattern editor.

import * as D from '../src/defs.ts';
import {
	EFFECTS, effectName, effectsOf, FADE_LAWS, type FadeLaw, findReplace, noteName, parseNote, pattern as ops, VOLUME_COMMANDS, volumeCommandName,
} from '../src/editor/index.ts';
import { clamp, hex } from '../src/util.ts';
import type { App } from './app.ts';
import { attempt, type Control, dialog, formDialog, group, h, newId, toast } from './dom.ts';

const FADE_LAW_NAMES: Readonly<Record<FadeLaw, string>> = {
	linear: 'Linear', exponential: 'Exponential', squareRoot: 'Square Root', logarithmic: 'Logarithmic', quarterSine: 'Quarter Sine', halfSine: 'Half Sine',
};
export const FADE_LAW_OPTIONS = (Object.keys(FADE_LAWS) as FadeLaw[]).map(law => [law, FADE_LAW_NAMES[law]] as const);

export async function transposeDialog(app: App): Promise<void> {
	const v = await formDialog('Transpose Selection', { amount: { label: 'Semitones', type: 'number', value: 1, min: -120, max: 120 } }, 'Transpose');
	if(v) attempt(() => ops.transpose(app.doc, app.pattern, app.selection, v.amount));
}

export async function amplifyDialog(app: App): Promise<void> {
	const v = await formDialog('Amplify Selection', {
		factor: { label: 'Volume (%)', type: 'number', value: 100, min: 0, max: 1000 },
		fadeIn: { label: 'Fade in', type: 'checkbox', value: false }, from: { label: 'Fade in from (%)', type: 'number', value: 0, min: 0, max: 1000 },
		fadeOut: { label: 'Fade out', type: 'checkbox', value: false }, to: { label: 'Fade out to (%)', type: 'number', value: 0, min: 0, max: 1000 },
		fadeLaw: { label: 'Curve', type: 'select', value: 'linear', options: FADE_LAW_OPTIONS },
	}, 'Amplify');
	if(!v) return;
	attempt(() => ops.amplify(app.doc, app.pattern, app.selection, {
		factor: v.factor, fadeIn: v.fadeIn ? v.from : undefined, fadeOut: v.fadeOut ? v.to : undefined, fadeLaw: v.fadeLaw as FadeLaw,
	}));
}

export async function patternPropertiesDialog(app: App): Promise<void> {
	const { doc, pattern: index } = app, { specs, snd } = doc, pattern = app.currentPattern;
	if(!pattern) return;
	const signature = specs.hasPatternSignatures;
	const v = await formDialog(`Pattern ${index} Properties`, {
		name: { label: 'Name', type: 'text', value: app.text(pattern.name), hidden: !specs.hasPatternNames },
		rows: { label: 'Rows', type: 'number', value: pattern.numRows, min: specs.patternRowsMin, max: specs.patternRowsMax, hint: specs.patternRowsMin === specs.patternRowsMax ? `Patterns always have ${specs.patternRowsMax} rows in this format.` : undefined },
		atStart: { label: 'Add or remove rows at the beginning', type: 'checkbox', value: false },
		custom: { label: 'Own time signature', type: 'checkbox', value: pattern.rowsPerBeat > 0, hidden: !signature },
		beat: { label: 'Rows per beat', type: 'number', value: pattern.rowsPerBeat || snd.m_nDefaultRowsPerBeat, min: 1, max: D.MAX_ROWS_PER_BEAT, hidden: !signature },
		measure: { label: 'Rows per measure', type: 'number', value: pattern.rowsPerMeasure || snd.m_nDefaultRowsPerMeasure, min: 1, max: D.MAX_ROWS_PER_MEASURE, hidden: !signature },
	}, 'Apply', { check: x => (signature && x.custom && x.measure < x.beat ? 'A measure must be at least as long as a beat.' : null) });
	if(!v) return;
	attempt(() => doc.edit('Pattern Properties', `pattern:${index}`, () => {
		if(v.rows !== pattern.numRows) doc.resizePattern(index, v.rows, v.atStart);
		doc.setPatternProperties(index, {
			name: app.encode(v.name), rowsPerBeat: v.custom ? v.beat : 0, rowsPerMeasure: v.custom ? v.measure : 0,
		});
	}));
}

export async function goToDialog(app: App): Promise<void> {
	const { snd, cursor } = app;
	const v = await formDialog('Go To', {
		order: { label: 'Order', type: 'number', value: app.order, min: 0, max: Math.max(0, snd.Order.length - 1) },
		pattern: { label: 'Pattern', type: 'number', value: app.pattern, min: 0, max: snd.Patterns.length - 1 },
		row: { label: 'Row', type: 'number', value: cursor.row, min: 0 },
		channel: { label: 'Channel', type: 'number', value: cursor.channel + 1, min: 1, max: snd.GetNumChannels() },
	}, 'Go', { check: x => (snd.isPattern(x.pattern) ? null : `Pattern ${x.pattern} does not exist.`) });
	if(!v) return;
	if(v.order !== app.order) app.setOrder(v.order, v.row);
	else app.setPattern(v.pattern);
	app.setCursor({ row: v.row, channel: v.channel - 1 });
}

// ---------------------------------------------------------------- Find and replace

type Replacement = findReplace.Replacement;
export interface Search { find: findReplace.SearchOptions; replace: findReplace.ReplaceOptions | null; last?: findReplace.FoundCell }

/** Text controls of the last search, which are shown again when the dialog is opened. */
let lastValues: Record<string, string> = {};

export async function findDialog(app: App): Promise<{ search: Search; action: 'find' | 'replaceAll' } | null> {
	const { snd } = app, type = snd.m_nType, controls: Record<string, HTMLInputElement | HTMLSelectElement> = {};
	const input = (key: string, label: string, placeholder = ''): HTMLElement => {
		const id = newId();
		controls[key] = h('input', { id, type: 'text', placeholder, size: 6, value: lastValues[key] ?? '', autocomplete: 'off' });
		return h('span', { class: 'field' }, h('label', { for: id }, label), controls[key]);
	};
	const select = (key: string, label: string, options: readonly (readonly [string, string])[]): HTMLElement => {
		const id = newId();
		controls[key] = h('select', { id }, ...options.map(([value, text]) => h('option', { value }, text)));
		if(options.some(([value]) => value === lastValues[key])) controls[key].value = lastValues[key];
		return h('span', { class: 'field' }, h('label', { for: id }, label), controls[key]);
	};
	const line = (...items: HTMLElement[]): HTMLElement => h('div', { class: 'form-line' }, ...items);
	const volumes = VOLUME_COMMANDS.filter(c => c.formats & type).map(c => [String(c.volcmd), volumeCommandName(type, c)] as const);
	const effects = effectsOf(type).map(e => [String(EFFECTS.indexOf(e)), effectName(type, e)] as const);
	const modes = [['set', 'Set to'], ['add', 'Add'], ['scale', 'Multiply by %']] as const;
	const render = (g: Control): HTMLElement => g.el;
	const content = [
		h('p', {}, 'Empty fields are ignored. Ranges can be written as 10-20.'),
		render(group('Find', [
			line(input('note', 'Note', 'C-5'), input('instr', 'Instrument', '1-99')),
			volumes.length ? line(select('volcmd', 'Volume command', [['', 'Any'], ...volumes]), input('vol', 'Value', '0-64')) : h('span'),
			line(select('effect', 'Effect', [['', 'Any'], ...effects]), input('param', 'Parameter (hex)', '00-FF')),
			line(select('scope', 'Search in', [['song', 'Whole song'], ['pattern', 'This pattern'], ...(app.hasSelection ? [['selection', 'Selection'] as const] : [])]), input('channels', 'Channels', `1-${snd.GetNumChannels()}`)),
		])),
		render(group('Replace with', [
			line(input('newNote', 'Note', 'C-5'), input('transpose', 'or transpose by', '+12')),
			line(select('instrMode', 'Instrument', modes), input('newInstr', 'Value')),
			volumes.length ? line(select('newVolcmd', 'Volume command', [['', 'Keep'], ['0', 'None'], ...volumes])) : h('span'),
			volumes.length ? line(select('volMode', 'Volume', modes), input('newVol', 'Value')) : h('span'),
			line(select('newEffect', 'Effect', [['', 'Keep'], ['none', 'None'], ...effects])),
			line(select('paramMode', 'Parameter', modes), input('newParam', 'Value (hex, % and + decimal)')),
		])),
	];
	const text = (key: string): string => controls[key]?.value.trim() ?? '';
	const range = (key: string, parse: (s: string) => number | undefined, name: string): findReplace.Range | undefined => {
		const s = text(key);
		if(!s) return undefined;
		// Notes can contain a dash themselves
		const parts = key === 'note' ? s.match(/^(\S{3})(?:\s*-\s*(\S{3}))?$/)?.slice(1) ?? [s] : s.split('-');
		const from = parse(parts[0].trim()), to = parts[1] ? parse(parts[1].trim()) : from;
		if(from === undefined || to === undefined || Number.isNaN(from) || Number.isNaN(to)) throw new Error(`${name}: “${s}” is not valid.`);
		return [Math.min(from, to), Math.max(from, to)];
	};
	const decimal = (s: string): number => (/^[+-]?\d+$/.test(s) ? Number(s) : NaN), hexadecimal = (s: string): number => (/^[0-9a-f]+$/i.test(s) ? parseInt(s, 16) : NaN);
	const replacement = (key: string, modeKey: string, name: string, parse = decimal): Replacement | undefined => {
		const s = text(key), mode = text(modeKey);
		if(!s) return undefined;
		const v = mode === 'set' ? parse(s) : decimal(s);
		if(Number.isNaN(v)) throw new Error(`${name}: “${s}” is not a number.`);
		return mode === 'set' ? { set: v } : mode === 'add' ? { add: v } : { scale: v };
	};
	const read = (): Search => {
		const find: findReplace.SearchOptions = {
			note: range('note', parseNote, 'Note'), instr: range('instr', decimal, 'Instrument'), vol: range('vol', decimal, 'Volume'), param: range('param', hexadecimal, 'Parameter'),
		};
		if(text('volcmd')) find.volcmd = Number(text('volcmd'));
		if(text('effect')) {
			const effect = EFFECTS[Number(text('effect'))];
			find.command = effect.command;
			if(effect.paramMask) find.subCommand = effect.paramValue;
		}
		if(!Object.values(find).some(v => v !== undefined)) throw new Error('Enter at least one thing to search for.');
		const channels = range('channels', decimal, 'Channels');
		if(channels) find.channels = [channels[0] - 1, channels[1] - 1];
		if(text('scope') !== 'song') find.pattern = app.pattern;
		if(text('scope') === 'selection') find.selection = app.selection;

		const replace: findReplace.ReplaceOptions = {
			instr: replacement('newInstr', 'instrMode', 'Instrument'), vol: replacement('newVol', 'volMode', 'Volume'), param: replacement('newParam', 'paramMode', 'Parameter', hexadecimal),
		};
		if(text('newNote')) {
			const note = parseNote(text('newNote'));
			if(note === undefined) throw new Error(`“${text('newNote')}” is not a note. Notes are written like ${noteName(D.NOTE_MIDDLEC)} or C#5.`);
			replace.note = { set: note };
		} else if(text('transpose')) {
			const add = decimal(text('transpose'));
			if(Number.isNaN(add)) throw new Error('Transpose: Enter a number of semitones.');
			replace.note = { add };
		}
		if(text('newVolcmd')) replace.volcmd = Number(text('newVolcmd'));
		if(text('newEffect') === 'none') {
			replace.command = 0;
			replace.param = { set: 0 };
		} else if(text('newEffect')) {
			const effect = EFFECTS[Number(text('newEffect'))];
			replace.command = effect.command;
			if(effect.paramMask && !replace.param) replace.param = { set: effect.paramValue };
			else if(effect.paramMask && 'set' in replace.param!) replace.param = { set: effect.paramValue | (replace.param.set & 0x0F) };
		}
		return { find, replace: Object.values(replace).some(v => v !== undefined) ? replace : null };
	};
	const action = await dialog('Find and Replace', content, [
		{ label: 'Close', value: null }, { label: 'Replace All', value: 'replaceAll' as const }, { label: 'Find', value: 'find' as const, kind: 'primary' },
	], { wide: true, check: value => {
		if(!value) return null;
		try {
			const search = read();
			return value === 'replaceAll' && !search.replace ? 'Enter what should be changed.' : null;
		} catch(e) {
			return (e as Error).message;
		}
	} });
	if(!action) return null;
	lastValues = Object.fromEntries(Object.entries(controls).map(([key, c]) => [key, c.value]));
	return { search: read(), action };
}

/** Continues a search after the last result, and starts again at the first pattern if necessary. */
export function findNext(app: App, search: Search): boolean {
	const cell = findReplace.findNext(app.doc, search.find, search.last) ?? (search.last ? findReplace.findNext(app.doc, search.find) : null);
	if(!cell) {
		toast('Nothing has been found.');
		return false;
	}
	search.last = cell;
	app.setPattern(cell.pattern);
	app.setCursor({ row: cell.row, channel: cell.channel, column: cell.column });
	return true;
}

export const paramText = (v: number): string => hex(clamp(v, 0, 255), 2);
