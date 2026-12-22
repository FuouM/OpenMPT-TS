// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of the operations on pattern selections in mptrack/View_pat.cpp and soundlib/pattern.cpp.

import * as D from '../defs.ts';
import { isNoteOrEmpty, ModCommand, type Pattern } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { hasNote, hasVolCommand } from '../specifications.ts';
import { clamp, idiv, saturateRoundInt32 } from '../util.ts';
import { fail, type SongDocument } from './document.ts';
import { effectSliderRange, findEffect, sliderToEffectParam, sliderToVolumeParam, volumeSliderMax } from './effectinfo.ts';
import { FADE_LAWS, type FadeLaw } from './fade.ts';
import { isPcEvent, pcParam, pcValue, setPcParam, setPcValue } from './patternformat.ts';
import type { Part } from './undo.ts';

/** Columns of a pattern cell. */
export const Column = { Note: 0, Instrument: 1, Volume: 2, Effect: 3, Param: 4 } as const;
export type Column = typeof Column[keyof typeof Column];
const COLUMNS: readonly Column[] = [0, 1, 2, 3, 4];

/** Amount to transpose by an octave, which may have less or more than 12 notes in custom tunings. */
export const OCTAVE = 12000;

export interface PatternPosition {
	row: number;
	channel: number;
	column: Column;
}

/** A rectangle of columns in a pattern. All ends are part of the selection. */
export interface Selection {
	firstRow: number;
	lastRow: number;
	firstChannel: number;
	firstColumn: Column;
	lastChannel: number;
	lastColumn: Column;
}

/** The selection between two arbitrary corners. */
export function selectionBetween(a: PatternPosition, b: PatternPosition): Selection {
	const [left, right] = a.channel * 5 + a.column <= b.channel * 5 + b.column ? [a, b] : [b, a];
	return {
		firstRow: Math.min(a.row, b.row), lastRow: Math.max(a.row, b.row),
		firstChannel: left.channel, firstColumn: left.column, lastChannel: right.channel, lastColumn: right.column,
	};
}
/** Complete channels, by default the whole pattern. */
export const selectChannels = (pattern: Pattern, firstChannel = 0, lastChannel = pattern.numChannels - 1): Selection =>
	({ firstRow: 0, lastRow: pattern.numRows - 1, firstChannel, firstColumn: Column.Note, lastChannel, lastColumn: Column.Param });

/** Limits a selection to the size of the pattern. */
export function clipSelection(pattern: Pattern, sel: Selection): Selection {
	const out = { ...sel }, maxRow = pattern.numRows - 1, maxChannel = pattern.numChannels - 1;
	out.firstRow = clamp(sel.firstRow, 0, maxRow);
	out.lastRow = clamp(sel.lastRow, out.firstRow, maxRow);
	if(sel.firstChannel > maxChannel) [out.firstChannel, out.firstColumn] = [maxChannel, Column.Param];
	if(sel.lastChannel > maxChannel) [out.lastChannel, out.lastColumn] = [maxChannel, Column.Param];
	return out;
}
/** Whether a column of a channel is within the horizontal range of the selection. */
export function hasColumn(sel: Selection, channel: number, column: number): boolean {
	const pos = channel * 5 + column;
	return pos >= sel.firstChannel * 5 + sel.firstColumn && pos <= sel.lastChannel * 5 + sel.lastColumn;
}
export const isSelected = (sel: Selection, { row, channel, column }: PatternPosition): boolean =>
	row >= sel.firstRow && row <= sel.lastRow && hasColumn(sel, channel, column);

const isSingleCell = (sel: Selection): boolean =>
	sel.firstRow === sel.lastRow && sel.firstChannel === sel.lastChannel && sel.firstColumn === sel.lastColumn;

/** Extends a selection to whole beats or measures (CViewPattern::SelectBeatOrMeasure). */
export function selectBeats(snd: SoundFile, pattern: Pattern, sel: Selection, unit: 'beat' | 'measure'): Selection {
	const rows = unit === 'beat' ? pattern.rowsPerBeat || snd.m_nDefaultRowsPerBeat : pattern.rowsPerMeasure || snd.m_nDefaultRowsPerMeasure;
	return clipSelection(pattern, { ...sel, firstRow: sel.firstRow - sel.firstRow % rows, lastRow: sel.lastRow + rows - sel.lastRow % rows - 1 });
}

/** Runs a function on all cells in the rows and channels of the selection, and stores its modifications. */
export function forEachSelected(pattern: Pattern, sel: Selection, fn: (m: ModCommand, row: number, channel: number) => void): void {
	const m = new ModCommand(), { firstRow, lastRow, firstChannel, lastChannel } = clipSelection(pattern, sel);
	for(let row = firstRow; row <= lastRow; row++) {
		for(let chn = firstChannel; chn <= lastChannel; chn++) {
			pattern.get(row, chn, m);
			fn(m, row, chn);
			pattern.set(row, chn, m);
		}
	}
}

function copyColumn(to: ModCommand, from: ModCommand, column: Column): void {
	switch(column) {
	case Column.Note: to.note = from.note; break;
	case Column.Instrument: to.instr = from.instr; break;
	case Column.Volume: to.setVolume(from.volcmd, from.vol); break;
	case Column.Effect: to.command = from.command; break;
	case Column.Param: to.param = from.param; break;
	}
}

const EMPTY = new ModCommand();
const patternPart = (pat: number): Part => `pattern:${pat}`;

/** Number of notes in an octave of the instrument's tuning. */
export const instrumentGroupSize = (snd: SoundFile, instr: number): number => (instr <= snd.m_nInstruments && snd.Instruments[instr]?.pTuning?.GetGroupSize()) || 12;

/** Volume (0 to 64) that a note is played with if its volume column is empty, or null if it is not known. */
export function defaultVolume(snd: SoundFile, m: ModCommand, lastInstr = 0): number | null {
	if(snd.m_nInstruments && !m.isNote()) return null;
	const smp = isPcEvent(m) ? 0 : snd.GetSampleIndex(m.note, m.instr || lastInstr);
	if(smp) {
		const sample = snd.Samples[smp];
		if((sample.uFlags & D.SMP_NODEFAULTVOLUME) || (snd.m_nType === D.MOD_TYPE_S3M && !sample.data)) return null;
		return Math.min(sample.nVolume, 256) >> 2;
	}
	const ins = m.instr <= snd.m_nInstruments ? snd.Instruments[m.instr] : null;
	return ins?.HasValidMIDIChannel() ? Math.min(ins.nGlobalVol, 64) : null;
}

// ---------------------------------------------------------------- Clearing and changing values

export interface ClearOptions {
	/** Also clears the instrument next to a cleared note, as in Impulse Tracker. */
	instrumentWithNote?: boolean;
	/** Only clear these columns. Default: all */
	columns?: readonly Column[];
}

/** Clears the selected columns. Parameter control notes are cleared completely if the note column is selected. */
export function clearSelection(doc: SongDocument, pat: number, sel: Selection, { instrumentWithNote = false, columns = COLUMNS }: ClearOptions = {}): void {
	const pattern = doc.getPattern(pat);
	doc.edit('Clear Selection', patternPart(pat), () => forEachSelected(pattern, sel, (m, _, chn) => {
		for(const column of COLUMNS) {
			if(!columns.includes(column) || !hasColumn(sel, chn, column)) continue;
			if(column === Column.Note && isPcEvent(m)) m.clear();
			else if(column >= Column.Effect && isPcEvent(m)) setPcValue(m, 0);
			else copyColumn(m, EMPTY, column);
			if(column === Column.Note && instrumentWithNote) m.instr = 0;
		}
	}));
}

/**
 * Replaces the instrument of all selected cells that have one.
 * @param setEmpty also adds the instrument to notes that have none
 */
export function setInstrument(doc: SongDocument, pat: number, sel: Selection, instr: number, setEmpty = false): void {
	const pattern = doc.getPattern(pat);
	doc.edit('Set Instrument', patternPart(pat), () => forEachSelected(pattern, sel, m => {
		if(m.instr || (setEmpty && (m.isNote() || isPcEvent(m)))) m.instr = instr;
	}));
}

/** Transposes notes by a number of semitones, or by an octave for `OCTAVE` and `-OCTAVE`. */
export function transpose(doc: SongDocument, pat: number, sel: Selection, amount: number): void {
	const { snd, specs } = doc, pattern = doc.getPattern(pat);
	const groupSize = new Array<number>(pattern.numChannels).fill(12);
	doc.edit('Transpose', patternPart(pat), () => forEachSelected(pattern, sel, (m, _, chn) => {
		if(!hasColumn(sel, chn, Column.Note) || !m.isNote()) return;
		if(m.instr) groupSize[chn] = instrumentGroupSize(snd, m.instr);
		const distance = Math.abs(amount) === OCTAVE ? groupSize[chn] * Math.sign(amount) : amount;
		m.note = clamp(m.note + distance, specs.noteMin, specs.noteMax);
	}));
}

/** Transposes all notes of a channel in the whole song. */
export function transposeChannel(doc: SongDocument, channel: number, amount: number): void {
	doc.edit('Transpose Channel', 'pattern:*', () => {
		doc.snd.Patterns.forEach((pattern, pat) => {
			if(pattern) transpose(doc, pat, selectChannels(pattern, channel, channel), amount);
		});
	});
}

/** Increases or decreases all values in the first column of the selection. `coarse` steps are octaves or 10 / 16 units. */
export function adjustValues(doc: SongDocument, pat: number, sel: Selection, direction: 1 | -1, coarse = false): void {
	const { snd, specs } = doc, type = snd.m_nType, pattern = doc.getPattern(pat);
	const column = sel.firstColumn === Column.Param ? Column.Effect : sel.firstColumn;
	const applies = (chn: number): boolean => hasColumn(sel, chn, column) || (column === Column.Effect && hasColumn(sel, chn, Column.Param));
	const step = direction * (coarse ? 10 : 1);
	const maxInstrument = Math.min(255, snd.m_nInstruments || snd.m_nSamples);
	const groupSize = new Array<number>(pattern.numChannels).fill(12);
	let hasNotes = false;
	forEachSelected(pattern, sel, (m, _, chn) => { hasNotes ||= m.isNote() && hasColumn(sel, chn, Column.Note); });

	const changeNote = (m: ModCommand, chn: number): void => {
		if(m.isNote()) {
			if(m.instr) groupSize[chn] = instrumentGroupSize(snd, m.instr);
			m.note = clamp(m.note + direction * (coarse ? groupSize[chn] : 1), specs.noteMin, specs.noteMax);
			return;
		}
		// Special notes only change if there is nothing else in the selection
		if(hasNotes || m.note < D.NOTE_MIN_SPECIAL) return;
		let note = m.note;
		do note += direction; while(note >= D.NOTE_MIN_SPECIAL && note <= D.NOTE_MAX_SPECIAL && !hasNote(specs, note));
		if(note < D.NOTE_MIN_SPECIAL || note > D.NOTE_MAX_SPECIAL) return;
		if(isPcEvent(m) !== (note === D.NOTE_PC || note === D.NOTE_PCS)) m.clear();
		m.note = note;
	};
	const changeVolume = (m: ModCommand): void => {
		if(isPcEvent(m)) return setPcParam(m, pcParam(m) + step);
		if(!m.volcmd && m.isNote() && m.instr && hasVolCommand(specs, D.VOLCMD_VOLUME)) m.setVolume(D.VOLCMD_VOLUME, defaultVolume(snd, m) ?? 64);
		m.vol = clamp(m.vol + step, 0, sliderToVolumeParam(type, m.volcmd, volumeSliderMax(type, m.volcmd)));
	};
	const changeEffect = (m: ModCommand): void => {
		if(isPcEvent(m)) return setPcValue(m, pcValue(m) + step);
		const effect = findEffect(type, m.command, m.param);
		let min = 0, max = effect && (effect.formats & type) ? 0xFF : 0;
		switch(m.command) {
		case D.CMD_VOLUMESLIDE:
		case D.CMD_TONEPORTAVOL:
		case D.CMD_VIBRATOVOL:
		case D.CMD_GLOBALVOLSLIDE:
		case D.CMD_CHANNELVOLSLIDE:
		case D.CMD_PANNINGSLIDE:
		case D.CMD_AUTO_VOLUMESLIDE:
			max = 0xFF;
			break;
		default:
			if(effect && max) [min, max] = effectSliderRange(snd, effect).map(pos => sliderToEffectParam(type, effect, pos));
		}
		m.param = clamp(m.param + direction * (coarse ? 16 : 1), min, max);
	};
	doc.edit('Data Entry', patternPart(pat), () => forEachSelected(pattern, sel, (m, _, chn) => {
		if(!applies(chn)) return;
		if(column === Column.Note) changeNote(m, chn);
		else if(column === Column.Instrument) m.instr = m.instr && clamp(m.instr + step, 1, isPcEvent(m) ? D.MAX_MIXPLUGINS : maxInstrument);
		else if(column === Column.Volume) changeVolume(m);
		else changeEffect(m);
	}));
}

// ---------------------------------------------------------------- Amplify

export interface PatternAmplifyOptions {
	/** Volume in percent */
	factor?: number;
	/** Fade from this volume in percent */
	fadeIn?: number;
	/** Fade to this volume in percent */
	fadeOut?: number;
	fadeLaw?: FadeLaw;
}

/** Changes the volume of notes and volume commands, adding commands where they are needed. */
export function amplify(doc: SongDocument, pat: number, sel: Selection, { factor = 100, fadeIn, fadeOut, fadeLaw = 'linear' }: PatternAmplifyOptions): void {
	const { snd, specs } = doc, pattern = doc.getPattern(pat);
	sel = clipSelection(pattern, sel);
	const { firstRow, firstChannel, lastChannel } = sel, numRows = sel.lastRow - firstRow + 1;
	const useVolumeColumn = hasVolCommand(specs, D.VOLCMD_VOLUME);
	const applies = (chn: number): boolean => {
		if(chn === firstChannel && useVolumeColumn && !hasColumn(sel, chn, Column.Volume)) return false;
		return chn !== lastChannel || hasColumn(sel, chn, useVolumeColumn ? Column.Volume : Column.Effect);
	};
	const fade = FADE_LAWS[fadeLaw];
	const scale = (vol: number, row: number): number => {
		const from = (fadeIn ?? factor) / 100, fromDiff = (factor - (fadeIn ?? factor)) / 100;
		const to = (fadeOut ?? factor) / 100, toDiff = (factor - (fadeOut ?? factor)) / 100;
		const half = Math.floor(numRows / 2);
		let level = factor / 100;
		if(fromDiff && toDiff) level = row < half ? from + fade(row / half) * fromDiff : to + fade((numRows - row) / (numRows - half)) * toDiff;
		else if(fromDiff) level = from + fade((row + 1) / numRows) * fromDiff;
		else if(toDiff) level = to + fade((numRows - row) / numRows) * toDiff;
		return clamp(saturateRoundInt32(vol * level), 0, 64);
	};
	// Current volume of each channel
	const memory = new Array<number>(pattern.numChannels).fill(64);
	const updateMemory = (m: ModCommand, chn: number): void => {
		if(m.command === D.CMD_VOLUME) memory[chn] = Math.min(m.param, 64);
		else if(m.command === D.CMD_VOLUME8) memory[chn] = (m.param + 3) >> 2;
		else if(m.volcmd === D.VOLCMD_VOLUME) memory[chn] = m.vol;
		else if(m.instr) memory[chn] = defaultVolume(snd, m) ?? 64;
	};
	doc.edit('Amplify', patternPart(pat), () => {
		forEachSelected(pattern, sel, (m, _, chn) => updateMemory(m, chn));
		forEachSelected(pattern, sel, (m, row, chn) => {
			if(!applies(chn) || isPcEvent(m)) return;
			updateMemory(m, chn);
			if(fadeIn !== undefined || fadeOut !== undefined || (m.isNote() && m.instr)) {
				if(useVolumeColumn && !m.volcmd) m.setVolume(D.VOLCMD_VOLUME, memory[chn]);
				else if(!useVolumeColumn && !m.command) m.setEffect(D.CMD_VOLUME, memory[chn]);
			}
			if(m.volcmd === D.VOLCMD_VOLUME) m.vol = scale(m.vol, row - firstRow);
			if(!hasColumn(sel, chn, Column.Effect) && !hasColumn(sel, chn, Column.Param)) return;
			if(m.command === D.CMD_VOLUME8) m.setEffect(D.CMD_VOLUME, (m.param + 3) >> 2);
			if(m.command === D.CMD_VOLUME && m.param <= 64) m.param = scale(m.param, row - firstRow);
		});
	});
}

// ---------------------------------------------------------------- Interpolation

/** Whether two cells can be the ends of an interpolation in a column. */
export function canInterpolate(start: ModCommand, end: ModCommand, column: Column): boolean {
	const compatible = (a: number, b: number): boolean => (a !== 0 || b !== 0) && (a === b || a === 0 || b === 0);
	switch(column) {
	case Column.Note: return compatible(start.note, end.note) || (isNoteOrEmpty(start.note) && isNoteOrEmpty(end.note) && start.note !== end.note);
	case Column.Instrument: return start.instr !== 0 || end.instr !== 0;
	case Column.Volume: return compatible(start.volcmd, end.volcmd);
	default:
		return isPcEvent(start) || isPcEvent(end) || compatible(start.command, end.command) || (start.isNormalVolumeSlide() && end.isNormalVolumeSlide());
	}
}

/** Finds the closest values above and below a position that can be interpolated. */
function findInterpolationRange(pattern: Pattern, { row, channel, column }: PatternPosition): [first: number, last: number] | null {
	const isStart = (m: ModCommand): boolean => {
		if(column === Column.Note) return m.note !== D.NOTE_NONE;
		if(column >= Column.Effect) return m.command !== D.CMD_NONE || isPcEvent(m);
		return (column === Column.Instrument ? m.instr : m.volcmd) !== 0 && !isPcEvent(m);
	};
	const isEnd = (start: ModCommand, end: ModCommand): boolean => {
		if(column === Column.Note) return start.isNote() && end.isNote();
		if(column === Column.Instrument) return start.instr === end.instr;
		if(column === Column.Volume) return start.volcmd === end.volcmd && !isPcEvent(end);
		if(isPcEvent(start)) return isPcEvent(end);
		return start.command === end.command || (start.isNormalVolumeSlide() && end.isNormalVolumeSlide());
	};
	let first = row;
	while(first >= 0 && !isStart(pattern.get(first, channel))) first--;
	if(first < 0) return null;
	const start = pattern.get(first, channel);
	// A value at the cursor is the start of the range
	for(let last = Math.max(row, first + 1); last < pattern.numRows; last++) if(isEnd(start, pattern.get(last, channel))) return [first, last];
	return null;
}

const HAS_TWO_NIBBLES = new Set([
	D.CMD_ARPEGGIO, D.CMD_VIBRATO, D.CMD_TONEPORTAVOL, D.CMD_VIBRATOVOL, D.CMD_TREMOLO, D.CMD_VOLUMESLIDE, D.CMD_RETRIG, D.CMD_TREMOR,
	D.CMD_MODCMDEX, D.CMD_S3MCMDEX, D.CMD_CHANNELVOLSLIDE, D.CMD_GLOBALVOLSLIDE, D.CMD_FINEVIBRATO, D.CMD_PANBRELLO, D.CMD_XFINEPORTAUPDOWN,
	D.CMD_PANNINGSLIDE, D.CMD_DELAYCUT, D.CMD_NOTESLIDEUP, D.CMD_NOTESLIDEDOWN, D.CMD_NOTESLIDEUPRETRIG, D.CMD_NOTESLIDEDOWNRETRIG,
	D.CMD_AUTO_VOLUMESLIDE,
]);

/** Interpolates one channel. Only empty cells and those with the same command are changed. */
function interpolateChannel(snd: SoundFile, pattern: Pattern, column: Column, chn: number, first: number, last: number): void {
	const start = pattern.get(first, chn), end = pattern.get(last, chn), distance = last - first;
	if(!distance || !canInterpolate(start, end, column)) return;
	/** Value between a and b in row i, rounded with a small bias towards b. */
	const between = (a: number, b: number, i: number, error = idiv(distance * 63, 128)): number => a + idiv((b - a) * i + (b < a ? -error : error), distance);
	const update = (fn: (m: ModCommand, i: number) => void): void => {
		const m = new ModCommand();
		for(let i = 0; i <= distance; i++) {
			fn(pattern.get(first + i, chn, m), i);
			pattern.set(first + i, chn, m);
		}
	};
	const fill = <K extends 'note' | 'instr' | 'param'>(key: K): [number, number] => [start[key] || end[key], end[key] || start[key]];

	switch(column) {
	case Column.Note: {
		const [a, b] = fill('note'), instr = start.note ? start.instr : end.instr;
		return update((m, i) => {
			if(isPcEvent(m) || (m.note && m.instr !== instr)) return;
			m.note = between(a, b, i, idiv(distance * (D.NOTE_MAX - 1), D.NOTE_MAX));
			m.instr ||= instr;
		});
	}
	case Column.Instrument: {
		const [a, b] = fill('instr');
		return update((m, i) => { m.instr ||= between(a, b, i); });
	}
	case Column.Volume: {
		const volcmd = start.volcmd || end.volcmd;
		const other = (m: ModCommand, vol: number): number => (volcmd === D.VOLCMD_VOLUME && m.isNote() && m.instr ? defaultVolume(snd, m) ?? 64 : vol);
		const a = start.volcmd ? start.vol : other(start, end.vol), b = end.volcmd ? end.vol : other(end, start.vol);
		return update((m, i) => {
			if((!m.volcmd || m.volcmd === volcmd) && !isPcEvent(m)) m.setVolume(volcmd, between(a, b, i));
		});
	}
	}
	if(isPcEvent(start) || isPcEvent(end)) {
		// The note and plugin are copied to all rows that don't have a complete parameter control note.
		const note = isPcEvent(start) ? start.note : end.note, instr = start.instr || end.instr;
		const param = !isPcEvent(start) || (!pcParam(start) && isPcEvent(end)) ? pcParam(end) : pcParam(start);
		const a = pcValue(start), b = pcValue(end);
		return update((m, i) => {
			if(!isPcEvent(m) || !m.instr) [m.note, m.instr] = [note, instr];
			setPcParam(m, param);
			setPcValue(m, between(a, b, i));
		});
	}
	const command = start.command || end.command, isSlide = (start.command ? start : end).isNormalVolumeSlide();
	const a = start.command ? start.param : end.param, b = end.command ? end.param : start.param;
	update((m, i) => {
		if(isPcEvent(m) || (m.command && m.command !== command && !(m.isNormalVolumeSlide() && isSlide))) return;
		if(!isSlide || !m.isNormalVolumeSlide()) m.command = command;
		m.param = HAS_TWO_NIBBLES.has(m.command)
			? (between(a & 0x0F, b & 0x0F, i) & 0x0F) | ((between(a >> 4, b >> 4, i) & 0x0F) << 4)
			: between(a, b, i);
	});
}

/**
 * Interpolates the values of a column between the first and last row of the selection in all selected channels.
 * If only a single cell is selected, the closest values above and below it are used.
 * @returns the selection of the interpolated rows, or null if interpolation was not possible
 */
export function interpolate(doc: SongDocument, pat: number, sel: Selection, column: Column = sel.firstColumn): Selection | null {
	const { snd } = doc, pattern = doc.getPattern(pat);
	sel = clipSelection(pattern, sel);
	const isEffect = column >= Column.Effect;
	const applies = (chn: number): boolean => hasColumn(sel, chn, column) || (isEffect && (hasColumn(sel, chn, Column.Effect) || hasColumn(sel, chn, Column.Param)));
	if(isSingleCell(sel) && applies(sel.firstChannel)) {
		const range = findInterpolationRange(pattern, { row: sel.firstRow, channel: sel.firstChannel, column });
		if(range) [sel.firstRow, sel.lastRow] = range;
	}
	const { firstRow, lastRow } = sel;
	const channels = Array.from({ length: pattern.numChannels }, (_, chn) => chn).filter(chn =>
		applies(chn) && firstRow < lastRow && canInterpolate(pattern.get(firstRow, chn), pattern.get(lastRow, chn), column));
	if(!channels.length) return null;
	const name = column === Column.Note ? 'Note' : column === Column.Instrument ? 'Instrument' : column === Column.Volume ? 'Volume' : 'Effect';
	doc.edit(`Interpolate ${name} Column`, patternPart(pat), () => {
		for(const chn of channels) interpolateChannel(snd, pattern, column, chn, firstRow, lastRow);
	});
	return sel;
}

// ---------------------------------------------------------------- Changing the size

/** Doubles the distance between the selected rows. Rows below the selection are overwritten. Returns the new selection. */
export function growSelection(doc: SongDocument, pat: number, sel: Selection): Selection {
	const pattern = doc.getPattern(pat);
	sel = clipSelection(pattern, sel);
	const { firstRow, firstChannel, lastChannel } = sel, last = firstRow + (sel.lastRow - firstRow) * 2;
	doc.edit('Grow Selection', patternPart(pat), () => {
		const source = pattern.cells.slice(), rowSize = pattern.cells.length / pattern.numRows;
		const src = new ModCommand(), dest = new ModCommand();
		for(let row = firstRow; row <= Math.min(last, pattern.numRows - 1); row++) {
			for(let chn = firstChannel; chn <= lastChannel; chn++) {
				if((row - firstRow) & 1) {
					src.clear();
				} else {
					const from = (firstRow + (row - firstRow) / 2) * rowSize + chn * 6;
					[src.note, src.instr, src.volcmd, src.command, src.vol, src.param] = source.subarray(from, from + 6);
				}
				pattern.get(row, chn, dest);
				for(const column of COLUMNS) if(hasColumn(sel, chn, column)) copyColumn(dest, src, column);
				pattern.set(row, chn, dest);
			}
		}
	});
	return { ...sel, lastRow: Math.min(last, pattern.numRows - 1) };
}

/** Halves the distance between the selected rows, keeping the content of odd rows where there is space. Returns the new selection. */
export function shrinkSelection(doc: SongDocument, pat: number, sel: Selection): Selection {
	const pattern = doc.getPattern(pat);
	sel = clipSelection(pattern, sel);
	const { firstRow } = sel, last = firstRow + Math.floor((sel.lastRow - firstRow) / 2);
	doc.edit('Shrink Selection', patternPart(pat), () => {
		const src = new ModCommand(), next = new ModCommand();
		forEachSelected(pattern, sel, (m, row, chn) => {
			const srcRow = firstRow + (row - firstRow) * 2;
			src.clear();
			if(row <= last) {
				pattern.get(srcRow, chn, src);
				if(srcRow + 1 < pattern.numRows) {
					pattern.get(srcRow + 1, chn, next);
					src.note ||= next.note;
					src.instr ||= next.instr;
					if(!src.volcmd) src.setVolume(next.volcmd, next.vol);
					if(!src.command) src.setEffect(next.command, next.param);
				}
			}
			for(const column of COLUMNS) if(hasColumn(sel, chn, column)) copyColumn(m, src, column);
		});
	});
	return { ...sel, lastRow: last };
}

/** Doubles the number of rows of a pattern by inserting empty rows. */
export function expandPattern(doc: SongDocument, pat: number): void {
	const old = doc.getPattern(pat);
	doc.edit('Expand Pattern', patternPart(pat), () => {
		doc.resizePattern(pat, old.numRows * 2);
		const { cells } = doc.getPattern(pat), rowSize = cells.length / old.numRows / 2;
		cells.fill(0);
		for(let row = 0; row < old.numRows; row++) cells.set(old.cells.subarray(row * rowSize, (row + 1) * rowSize), row * 2 * rowSize);
	});
}

/** Halves the number of rows of a pattern. The content of odd rows is moved to empty cells above them. */
export function shrinkPattern(doc: SongDocument, pat: number): void {
	const old = doc.getPattern(pat);
	doc.edit('Shrink Pattern', patternPart(pat), () => {
		doc.resizePattern(pat, old.numRows >> 1);
		const next = new ModCommand();
		doc.getPattern(pat).forEach((m, row, chn) => {
			old.get(row * 2, chn, m);
			if(m.note !== D.NOTE_NONE || m.instr) return;
			old.get(row * 2 + 1, chn, next);
			m.note = next.note;
			m.instr = next.instr;
			if(next.volcmd) m.setVolume(next.volcmd, next.vol);
			if(!m.command) m.setEffect(next.command, next.param);
		});
	});
}

/** Moves all rows from `row` on to a new pattern, which is inserted after every use of the pattern. Returns the index of the new pattern. */
export function splitPattern(doc: SongDocument, pat: number, row: number): number {
	const { snd, specs } = doc, old = doc.getPattern(pat);
	if(row < 1 || row >= old.numRows) fail('The pattern cannot be split at this row.');
	return doc.edit('Split Pattern', ['orders', patternPart(pat)], () => {
		const numRows = old.numRows - row, rowSize = old.cells.length / old.numRows;
		const newPat = doc.insertPattern(Math.max(numRows, specs.patternRowsMin)), second = doc.getPattern(newPat);
		second.cells.set(old.cells.subarray(row * rowSize));
		const numFirst = Math.max(specs.patternRowsMin, row);
		if(numFirst !== old.numRows) doc.resizePattern(pat, numFirst);
		const first = doc.getPattern(pat);
		first.cells.fill(0, row * rowSize);
		// Short patterns need a pattern break if the format does not support them.
		if(first.numRows !== row) first.writeEffect(row - 1, D.CMD_PATTERNBREAK, 0, { retryRow: 'next', module: snd });
		if(second.numRows !== numRows) second.writeEffect(numRows - 1, D.CMD_PATTERNBREAK, 0, { retryRow: 'next', module: snd });
		for(const seq of snd.Sequences) {
			for(let ord = 0; ord < seq.length; ord++) {
				if(seq.orders[ord] !== pat || seq.length >= specs.ordersMax) continue;
				seq.orders.splice(++ord, 0, newPat);
				if(seq.restartPos >= ord) seq.restartPos++;
			}
		}
		return newPat;
	});
}

// ---------------------------------------------------------------- Rows

/**
 * Inserts empty rows, or deletes rows, and moves the following content.
 * @param options.order moves the content across all following patterns from this order position on, up to the end of the sequence.
 *   Patterns that are used several times are duplicated.
 */
function moveRows(doc: SongDocument, pat: number, sel: Selection, remove: boolean, { order }: { order?: number } = {}): void {
	const { snd } = doc;
	sel = clipSelection(doc.getPattern(pat), sel);
	const { firstRow, firstChannel, lastChannel } = sel, count = sel.lastRow - firstRow + 1;
	doc.edit(`${remove ? 'Delete' : 'Insert'} Row${count === 1 ? '' : 's'}`, 'orders', () => {
		let patterns = [pat];
		if(order !== undefined) {
			const { orders } = snd.Order, stop = orders.indexOf(D.PATTERNINDEX_INVALID, order);
			const seen = new Set<number>();
			patterns = [];
			for(let ord = order; ord < (stop < 0 ? orders.length : stop); ord++) {
				const index = doc.makeUnique(ord);
				if(snd.isPattern(index) && !seen.has(index)) patterns.push(index);
				seen.add(index);
			}
		}
		doc.edit('Move Rows', patterns.map(patternPart), () => {
			const width = (lastChannel - firstChannel + 1) * 6;
			const rows = patterns.flatMap((index, i) => {
				const { cells, numRows, numChannels } = doc.getPattern(index);
				return Array.from({ length: numRows - (i ? 0 : firstRow) }, (_, r) => {
					const start = ((r + (i ? 0 : firstRow)) * numChannels + firstChannel) * 6;
					return cells.subarray(start, start + width);
				});
			});
			const empty = new Uint8Array(width), content = rows.map(row => row.slice());
			rows.forEach((row, i) => row.set(content[remove ? i + count : i - count] ?? empty));
		});
	});
}
export const insertRows = (doc: SongDocument, pat: number, sel: Selection, options?: { order?: number }): void => moveRows(doc, pat, sel, false, options);
export const deleteRows = (doc: SongDocument, pat: number, sel: Selection, options?: { order?: number }): void => moveRows(doc, pat, sel, true, options);

/** Moves or copies the content of the selection by a number of rows and channels. Returns its new position. */
export function moveSelection(doc: SongDocument, pat: number, sel: Selection, rows: number, channels: number, copy = false): Selection {
	const pattern = doc.getPattern(pat);
	sel = clipSelection(pattern, sel);
	// The effect cannot be separated from its parameter
	if(sel.lastColumn === Column.Effect) sel.lastColumn = Column.Param;
	if(sel.firstColumn === Column.Param) sel.firstColumn = Column.Effect;
	const target: Selection = {
		...sel, firstRow: sel.firstRow + rows, lastRow: sel.lastRow + rows,
		firstChannel: sel.firstChannel + channels, lastChannel: sel.lastChannel + channels,
	};
	if(target.lastRow < 0 || target.firstRow >= pattern.numRows || target.lastChannel < 0 || target.firstChannel >= pattern.numChannels) return sel;
	doc.edit(copy ? 'Copy Selection' : 'Move Selection', patternPart(pat), () => {
		const source = new Map<number, ModCommand>();
		forEachSelected(pattern, sel, (m, row, chn) => {
			const src = new ModCommand();
			src.assign(m);
			source.set(row * pattern.numChannels + chn, src);
		});
		pattern.forEach((m, row, channel) => {
			for(const column of COLUMNS) {
				const pos = { row, channel, column };
				if(isSelected(target, pos)) copyColumn(m, source.get((row - rows) * pattern.numChannels + channel - channels) ?? EMPTY, column);
				else if(!copy && isSelected(sel, pos)) copyColumn(m, EMPTY, column);
			}
		});
	});
	if(target.firstChannel < 0) [target.firstChannel, target.firstColumn] = [0, Column.Note];
	return clipSelection(pattern, target);
}

/** Instrument that is active at a position, looking at the previous rows if the cell has none. */
export function activeInstrument(pattern: Pattern, row: number, channel: number): number {
	for(; row >= 0; row--) {
		const m = pattern.get(row, channel);
		if(m.instr && !isPcEvent(m)) return m.instr;
	}
	return 0;
}
