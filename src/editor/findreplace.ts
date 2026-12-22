// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of mptrack/PatternFindReplace.cpp.

import * as D from '../defs.ts';
import { isPcNote, ModCommand } from '../modcommand.ts';
import { clamp, muldivr } from '../util.ts';
import type { SongDocument } from './document.ts';
import { findEffect, VOLUME_COMMANDS, volumeSliderMax } from './effectinfo.ts';
import { Column, defaultVolume, instrumentGroupSize, isSelected, OCTAVE, type PatternPosition, type Selection } from './pattern.ts';
import { isPcEvent, pcParam, pcValue, setPcParam, setPcValue } from './patternformat.ts';
import type { Part } from './undo.ts';

export type Range = readonly [min: number, max: number];

/** Cells must match all given conditions. */
export interface FindOptions {
	note?: Range;
	instr?: Range;
	volcmd?: number;
	vol?: Range;
	/** Sub-commands of extended effects are also distinguished by the first digit of `param` */
	command?: number;
	param?: Range;
	/** Number and value of parameter control notes */
	pcParam?: Range;
	pcValue?: Range;
	/** Only search in this pattern. Default: all patterns */
	pattern?: number;
	/** Only search in this part of the pattern */
	selection?: Selection;
	channels?: Range;
}

/** A new value, a value to be added, or a percentage to multiply with. */
export type Replacement = { set: number } | { add: number } | { scale: number };

export interface ReplaceOptions {
	/** `{ add: OCTAVE }` transposes by an octave. */
	note?: Replacement;
	instr?: Replacement;
	volcmd?: number;
	vol?: Replacement;
	command?: number;
	param?: Replacement;
	pcParam?: Replacement;
	pcValue?: Replacement;
}

export interface FoundCell extends PatternPosition { pattern: number }

const inRange = (v: number, [min, max]: Range): boolean => v >= min && v <= max;

function replaceValue(value: number, r: Replacement): number {
	return 'set' in r ? r.set : 'add' in r ? value + r.add : muldivr(value, r.scale, 100);
}

/** Extended effects whose sub-command is part of the search condition. */
const isExtendedSearch = (doc: SongDocument, find: FindOptions): boolean =>
	find.command !== undefined && !!findEffect(doc.snd.m_nType, find.command, find.param?.[0] ?? 0)?.paramMask;

function matches(m: ModCommand, find: FindOptions, selected: (column: Column) => boolean): boolean {
	const { note, instr, volcmd, vol, command, param } = find;
	if(note && !(selected(Column.Note) && inRange(m.note, note))) return false;
	if(instr && !(selected(Column.Instrument) && inRange(m.instr, instr))) return false;
	if(isPcEvent(m)) {
		if(volcmd !== undefined || vol || command !== undefined || param) return false;
		if(find.pcParam && !(selected(Column.Volume) && inRange(pcParam(m), find.pcParam))) return false;
		return !find.pcValue || ((selected(Column.Effect) || selected(Column.Param)) && inRange(pcValue(m), find.pcValue));
	}
	if(find.pcParam || find.pcValue) return false;
	if(volcmd !== undefined && !(selected(Column.Volume) && m.volcmd === volcmd)) return false;
	if(vol && !(selected(Column.Volume) && m.volcmd && inRange(m.vol, vol))) return false;
	if(command !== undefined && !(selected(Column.Effect) && m.command === command)) return false;
	return !param || (selected(Column.Param) && m.command !== D.CMD_NONE && inRange(m.param, param));
}

function* search(doc: SongDocument, find: FindOptions, from?: FoundCell): Generator<FoundCell & { m: ModCommand; lastInstr: number }> {
	const { snd } = doc, { selection } = find;
	const lastChannel = snd.GetNumChannels() - 1;
	const [first, last] = selection ? [selection.firstChannel, selection.lastChannel] : find.channels ?? [0, lastChannel];
	const column = find.note ? Column.Note : find.instr ? Column.Instrument
		: find.volcmd !== undefined || find.vol || find.pcParam ? Column.Volume
		: find.command !== undefined || find.pcValue ? Column.Effect : find.param ? Column.Param : Column.Note;
	const patterns = find.pattern !== undefined ? [find.pattern] : snd.Patterns.keys();
	for(const pattern of patterns) {
		const pat = snd.Patterns[pattern];
		if(!pat || (from && pattern < from.pattern)) continue;
		const start = from && pattern === from.pattern ? from.row * pat.numChannels + from.channel : -1;
		const lastInstr = new Uint8Array(pat.numChannels);
		for(let row = 0; row < pat.numRows; row++) {
			for(let channel = first; channel <= Math.min(last, lastChannel); channel++) {
				const m = pat.get(row, channel);
				if(m.instr) lastInstr[channel] = m.instr;
				if(row * pat.numChannels + channel <= start) continue;
				if(!matches(m, find, c => !selection || isSelected(selection, { row, channel, column: c }))) continue;
				yield { pattern, row, channel, column, m, lastInstr: lastInstr[channel] };
			}
		}
	}
}

/** Sub-commands are only compared if the parameter is not part of the search. */
function withSubCommand(doc: SongDocument, find: FindOptions & { subCommand?: number }): (cell: { m: ModCommand }) => boolean {
	if(find.subCommand === undefined || find.param || !isExtendedSearch(doc, { ...find, param: [find.subCommand, find.subCommand] })) return () => true;
	return ({ m }) => (m.param & 0xF0) === (find.subCommand! & 0xF0);
}

/** `subCommand` limits the search for an extended effect to those with the same first parameter digit. */
export type SearchOptions = FindOptions & { subCommand?: number };

/** Finds the next matching cell after a position, or the first one. Returns null if there is none. */
export function findNext(doc: SongDocument, find: SearchOptions, after?: FoundCell): FoundCell | null {
	const accept = withSubCommand(doc, find);
	for(const cell of search(doc, find, after)) {
		if(accept(cell)) return { pattern: cell.pattern, row: cell.row, channel: cell.channel, column: cell.column };
	}
	return null;
}
export function findAll(doc: SongDocument, find: SearchOptions): FoundCell[] {
	return Array.from(search(doc, find)).filter(withSubCommand(doc, find)).map(({ pattern, row, channel, column }) => ({ pattern, row, channel, column }));
}

/** Applies the replacements to a cell. */
function replaceCell(doc: SongDocument, m: ModCommand, replace: ReplaceOptions, instr: number, extended: boolean): void {
	const { snd, specs } = doc, type = snd.m_nType;
	const isRelative = (r: Replacement): boolean => !('set' in r);
	if(replace.instr && (m.instr || !isRelative(replace.instr))) {
		m.instr = clamp(replaceValue(m.instr, replace.instr), 0, 255);
		instr = m.instr || instr;
	}
	if(replace.note) {
		if('set' in replace.note) {
			// Parameter control notes have different contents
			if(isPcEvent(m) !== isPcNote(replace.note.set)) m.clear();
			m.note = replace.note.set;
		} else if(m.isNote() && 'add' in replace.note) {
			const { add } = replace.note;
			m.note = clamp(m.note + (Math.abs(add) === OCTAVE ? instrumentGroupSize(snd, instr) * Math.sign(add) : add), specs.noteMin, specs.noteMax);
		}
	}
	if(isPcEvent(m)) {
		if(replace.pcParam) setPcParam(m, replaceValue(pcParam(m), replace.pcParam));
		if(replace.pcValue) setPcValue(m, replaceValue(pcValue(m), replace.pcValue));
		return;
	}

	const hadVolume = m.volcmd === D.VOLCMD_VOLUME;
	if(replace.volcmd !== undefined) m.volcmd = replace.volcmd;
	if(replace.vol) {
		if(isRelative(replace.vol) && !hadVolume && m.volcmd === D.VOLCMD_VOLUME) m.vol = defaultVolume(snd, m, instr) ?? 64;
		m.vol = clamp(replaceValue(m.vol, replace.vol), 0, 255);
	}
	if((replace.volcmd !== undefined || replace.vol) && VOLUME_COMMANDS.some(c => c.volcmd === m.volcmd && (c.formats & type))) {
		m.vol = Math.min(m.vol, m.volcmd === D.VOLCMD_PANNING ? 64 : volumeSliderMax(type, m.volcmd));
	}

	const hadVolumeEffect = m.command === D.CMD_VOLUME;
	if(replace.command !== undefined) m.command = replace.command;
	if(replace.param) {
		const high = extended ? m.param & 0xF0 : 0;
		let param = extended && isRelative(replace.param) ? m.param & 0x0F : m.param;
		if(isRelative(replace.param) && !hadVolumeEffect && m.command === D.CMD_VOLUME) param = defaultVolume(snd, m, instr) ?? 64;
		param = replaceValue(param, replace.param);
		if(extended && isRelative(replace.param)) param = clamp(param, 0, 15) | high;
		m.param = extended && replace.command === undefined ? high | (param & 0x0F) : clamp(param, 0, 255);
	}
}

function replaceCells(doc: SongDocument, find: SearchOptions, replace: ReplaceOptions, cells: Iterable<FoundCell & { m: ModCommand; lastInstr: number }>): number {
	const extended = isExtendedSearch(doc, { ...find, param: find.param ?? (find.subCommand === undefined ? undefined : [find.subCommand, find.subCommand]) });
	const list = [...cells], parts = [...new Set(list.map((c): Part => `pattern:${c.pattern}`))];
	doc.edit('Find / Replace', parts, () => {
		for(const { pattern, row, channel, m, lastInstr } of list) {
			replaceCell(doc, m, replace, lastInstr, extended);
			doc.getPattern(pattern).set(row, channel, m);
		}
	});
	return list.length;
}

/** Replaces all matching cells and returns their number. */
export const replaceAll = (doc: SongDocument, find: SearchOptions, replace: ReplaceOptions): number =>
	replaceCells(doc, find, replace, Array.from(search(doc, find)).filter(withSubCommand(doc, find)));

/** Replaces a single cell that has been found with {@link findNext}. */
export function replaceOne(doc: SongDocument, find: SearchOptions, replace: ReplaceOptions, cell: FoundCell): void {
	const accept = withSubCommand(doc, find);
	const only = { ...find, pattern: cell.pattern };
	for(const c of search(doc, only)) if(c.row === cell.row && c.channel === cell.channel && accept(c)) return void replaceCells(doc, find, replace, [c]);
}
