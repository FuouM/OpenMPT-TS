// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of the text representation of pattern cells in mptrack/PatternClipboard.cpp, mptrack/Draw_pat.cpp and soundlib/Sndfile.cpp.

import * as D from '../defs.ts';
import { isNote, isPcNote, ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { effectLetter, genericVolEffectLetter, type ModSpecifications, volEffectLetter } from '../specifications.ts';
import { clamp, hex } from '../util.ts';

/** Largest parameter number and value of parameter control notes. */
export const MAX_COLUMN_VALUE = 999;

export type NoteNames = 'sharp' | 'flat';
const SHARPS = ['C-', 'C#', 'D-', 'D#', 'E-', 'F-', 'F#', 'G-', 'G#', 'A-', 'A#', 'B-'];
const FLATS = ['C-', 'Db', 'D-', 'Eb', 'E-', 'F-', 'Gb', 'G-', 'Ab', 'A-', 'Bb', 'B-'];
const SPECIAL_NOTES: Readonly<Record<number, string>> = {
	[D.NOTE_NONE]: '...', [D.NOTE_PCS]: 'PCs', [D.NOTE_PC]: 'PC ', [D.NOTE_FADE]: '~~~', [D.NOTE_NOTECUT]: '^^^', [D.NOTE_KEYOFF]: '===',
};

/** Three characters, such as `C#5`. */
export function noteName(note: number, names: NoteNames = 'sharp'): string {
	if(!isNote(note)) return SPECIAL_NOTES[note] ?? '???';
	const n = note - D.NOTE_MIN;
	return (names === 'sharp' ? SHARPS : FLATS)[n % 12] + hex(Math.floor(n / 12), 1);
}

/** Name of a note as played by an instrument, which may have a tuning with its own note names. */
export function instrumentNoteName(snd: SoundFile, note: number, instr: number, names?: NoteNames): string {
	const tuning = isNote(note) && snd.m_nType === D.MOD_TYPE_MPT && instr <= snd.m_nInstruments ? snd.Instruments[instr]?.pTuning : null;
	return tuning ? tuning.GetNoteName(note - D.NOTE_MIDDLEC) : noteName(note, names);
}

/** Inverse of {@link noteName}, for both sharps and flats. Undefined if the text is not a note. */
export function parseNote(text: string): number | undefined {
	const special = Object.keys(SPECIAL_NOTES).find(n => SPECIAL_NOTES[Number(n)].toLowerCase() === text.toLowerCase());
	if(special !== undefined) return Number(special);
	if(text.toLowerCase() === 'pc') return D.NOTE_PC;
	const name = text.slice(0, 1).toUpperCase() + text.slice(1, 2).toLowerCase();
	const n = Math.max(SHARPS.indexOf(name), FLATS.indexOf(name)), octave = parseInt(text.slice(2), 16);
	const note = n + octave * 12 + D.NOTE_MIN;
	return n >= 0 && isNote(note) ? note : undefined;
}

// Parameter control notes: The plugin is in the instrument column, the parameter number in the volume column and its value in the effect column.

export const isPcEvent = (m: ModCommand): boolean => isPcNote(m.note);
export const isEmptyCell = (m: ModCommand): boolean => m.note === D.NOTE_NONE && !m.instr && !m.volcmd && !m.command;
export const pcParam = (m: ModCommand): number => (m.volcmd << 8) + m.vol;
export const pcValue = (m: ModCommand): number => (m.command << 8) + m.param;
export function setPcParam(m: ModCommand, param: number): void {
	param = clamp(param, 0, MAX_COLUMN_VALUE);
	m.volcmd = param >> 8;
	m.vol = param & 0xFF;
}
export function setPcValue(m: ModCommand, value: number): void {
	value = clamp(value, 0, MAX_COLUMN_VALUE);
	m.command = value >> 8;
	m.param = value & 0xFF;
}

export interface CellFormat {
	noteNames?: NoteNames;
	/** Shows the parameter of the volume column in hexadecimal. */
	hexVolume?: boolean;
	/** Volume that is shown if the volume column is empty, see `defaultVolume`. */
	defaultVolume?: number | null;
}

/** Text of each column for display. Empty columns consist of dots. */
export interface CellText {
	/** 3 characters */
	note: string;
	/** 2 characters. The first one is a letter for numbers from 100 on. */
	instr: string;
	/** 3 characters */
	volume: string;
	/** 1 character */
	effect: string;
	/** 2 characters */
	param: string;
}

const dec = (v: number, digits: number): string => String(v).padStart(digits, '0');

export const instrumentText = (instr: number): string => (instr ? hexDigit(Math.floor(instr / 10)) + (instr % 10) : '..');
const hexDigit = (v: number): string => (v < 10 ? String(v) : String.fromCharCode(55 + v));

/** Formats a cell for the pattern editor. */
export function formatCell(specs: ModSpecifications, m: ModCommand, options: CellFormat = {}): CellText {
	const note = noteName(m.note, options.noteNames), instr = instrumentText(m.instr);
	if(isPcEvent(m)) {
		const value = dec(Math.min(pcValue(m), MAX_COLUMN_VALUE), 3);
		return { note, instr, volume: dec(Math.min(pcParam(m), MAX_COLUMN_VALUE), 3), effect: value[0], param: value.slice(1) };
	}
	let { volcmd } = m, vol = m.vol & 0x7F;
	if(!volcmd && typeof options.defaultVolume === 'number') [volcmd, vol] = [D.VOLCMD_VOLUME, options.defaultVolume];
	return {
		note, instr,
		volume: volcmd ? genericVolEffectLetter(volcmd) + (options.hexVolume ? hex(vol, 2) : dec(vol, 2).slice(-2)) : '...',
		effect: m.command ? effectLetter(specs, m.command) : '.',
		param: m.command || m.param ? hex(m.param, 2) : '..',
	};
}

/** Finds the command of a letter in the effect column of a format, or undefined. */
export function parseEffectLetter(specs: ModSpecifications, letter: string): number | undefined {
	const command = letter === '?' || letter === ' ' ? -1 : specs.commands.indexOf(letter, 1);
	return command > 0 ? command : undefined;
}
export function parseVolumeLetter(specs: ModSpecifications, letter: string): number | undefined {
	const volcmd = letter === '?' || letter === ' ' ? -1 : specs.volcommands.indexOf(letter, 1);
	return volcmd > 0 ? volcmd : undefined;
}

// ---------------------------------------------------------------- Clipboard format

/** Which columns of a cell are part of the text; all others are left blank. */
export type ColumnFilter = (column: number) => boolean;

/** Number of characters of a cell in the clipboard format, without the leading `|`. */
export const CLIPBOARD_CELL_LENGTH = 11;

/** The 11 characters of a cell in the text format that is used by the clipboard. */
export function cellToClipboard(specs: ModSpecifications, m: ModCommand, has: ColumnFilter = () => true): string {
	const isPc = isPcEvent(m);
	const note = isNote(m.note) ? SHARPS[(m.note - D.NOTE_MIN) % 12] + String.fromCharCode(0x30 + Math.floor((m.note - D.NOTE_MIN) / 12)) : noteName(m.note);
	const instr = m.instr ? String.fromCharCode(0x30 + Math.floor(m.instr / 10)) + (m.instr % 10) : '..';
	const volume = isPc ? dec(pcParam(m), 3) : m.volcmd && m.vol <= 99 ? volEffectLetter(specs, m.volcmd) + dec(m.vol, 2) : '...';
	const effect = isPc ? dec(pcValue(m), 3) : m.command ? effectLetter(specs, m.command) + (m.param ? hex(m.param, 2) : '..') : '...';
	return (has(0) ? note : '   ') + (has(1) ? instr : '  ') + (has(2) ? volume : '   ') + (has(3) ? effect : '   ');
}
