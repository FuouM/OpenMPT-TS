// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of mptrack/PatternClipboard.cpp. The text format is compatible with the clipboard of OpenMPT.

import * as D from '../defs.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { convertCommand } from '../savers/commands.ts';
import { hasNote, ModSpecs, specificationsOf, type ModSpecifications } from '../specifications.ts';
import { resizeTempoSwing } from '../temposwing.ts';
import { clamp, muldivr } from '../util.ts';
import type { SongDocument } from './document.ts';
import { clipSelection, Column, hasColumn, type Selection, selectChannels } from './pattern.ts';
import {
	cellToClipboard, CLIPBOARD_CELL_LENGTH, isEmptyCell, isPcEvent, MAX_COLUMN_VALUE, parseEffectLetter, parseNote, parseVolumeLetter,
	pcParam, pcValue, setPcParam, setPcValue,
} from './patternformat.ts';

const SIGNATURE = 'ModPlug Tracker ';
const header = (snd: SoundFile): string => `${SIGNATURE}${specificationsOf(snd.m_nType).fileExtension.toUpperCase().slice(0, 3).replace(/^MPTM?$/, 'MPT').padStart(3)}\r\n`;

/** Text of a part of a pattern without the header. */
function selectionText(snd: SoundFile, pat: number, selection: Selection): string {
	const pattern = snd.Patterns[pat];
	if(!pattern) return '';
	const sel = clipSelection(pattern, selection), specs = specificationsOf(snd.m_nType), m = new ModCommand();
	if(sel.firstColumn === Column.Param) sel.firstColumn = Column.Effect;
	let text = '';
	for(let row = sel.firstRow; row <= sel.lastRow; row++) {
		for(let chn = sel.firstChannel; chn <= sel.lastChannel; chn++) {
			text += '|' + cellToClipboard(specs, pattern.get(row, chn, m), column => hasColumn(sel, chn, column));
		}
		text += '\r\n';
	}
	return text;
}

/** Creates the clipboard text of a pattern selection. */
export const copySelection = (snd: SoundFile, pat: number, sel: Selection): string => header(snd) + selectionText(snd, pat, sel);

/**
 * Creates the clipboard text of a range of the order list with its patterns.
 * @param onlyOrders copies just the pattern numbers
 */
export function copyOrders(snd: SoundFile, first: number, last: number, onlyOrders = false): string {
	const numbers = new Map<number, number>(), { Order: order } = snd;
	let patterns = '';
	const items = order.orders.slice(first, last + 1).map(pat => {
		if(pat === D.PATTERNINDEX_INVALID) return '-';
		if(pat === D.PATTERNINDEX_SKIP) return '+';
		const pattern = snd.Patterns[pat];
		if(!pattern) return '';
		if(onlyOrders) return String(pat);
		if(!numbers.has(pat)) {
			numbers.set(pat, numbers.size);
			patterns += `Rows: ${pattern.numRows}\r\n`;
			if(pattern.name) patterns += `Name: ${pattern.name}\r\n`;
			if(pattern.rowsPerBeat > 0) patterns += `Signature: ${pattern.rowsPerBeat}/${pattern.rowsPerMeasure}\r\n`;
			if(pattern.tempoSwing.length) patterns += `Swing: ${pattern.tempoSwing.join(',')}\r\n`;
			patterns += selectionText(snd, pat, selectChannels(pattern));
		}
		return String(numbers.get(pat));
	});
	return `${header(snd)}Orders: ${items.join(',')}${onlyOrders ? '' : `\r\n${patterns}`}`;
}

export type PasteMode = 'overwrite'
	/** Only pastes into empty columns. */
	| 'mix'
	/** Like Impulse Tracker: Notes, instruments and volume commands are only pasted if all three are empty. */
	| 'mixIT'
	/** Repeats the clipboard until the end of the pattern. */
	| 'flood'
	/** Moves the existing content down instead of overwriting it. */
	| 'pushForward';

export interface PasteTarget {
	pattern: number;
	/** Position in the order list, which is needed for pasting across patterns and for pasting complete patterns. */
	order?: number;
	row?: number;
	channel?: number;
}
export interface PasteOptions {
	mode?: PasteMode;
	/** Continues in the pattern at the next order position at the end of the pattern. */
	overflow?: boolean;
}
export interface PasteResult {
	/** Last pattern that has been changed and its order position */
	pattern: number;
	order: number | undefined;
	/** The changed part of the pattern, or null if only orders have been inserted */
	selection: Selection | null;
}

interface Block {
	numRows: number;
	name: string;
	signature: [number, number] | null;
	swing: number[];
	/** Channel texts of each row */
	rows: string[][];
}
interface ClipboardData {
	type: number;
	/** `null` for `-` and D.PATTERNINDEX_SKIP for `+`; undefined for pattern selections */
	orders?: (number | null)[];
	onlyOrders: boolean;
	blocks: Block[];
}

const newBlock = (numRows: number): Block => ({ numRows, name: '', signature: null, swing: [], rows: [] });

/** Recognizes clipboard text. Returns null if it doesn't contain any pattern data. */
export function parseClipboard(text: string): ClipboardData | null {
	let type = 0, pos = text.indexOf(SIGNATURE);
	for(; pos >= 0; pos = text.indexOf(SIGNATURE, pos)) {
		pos += SIGNATURE.length;
		const format = text.slice(pos, pos + 3).trim().toUpperCase();
		type = format === 'MPT' ? D.MOD_TYPE_MPT : Object.values(ModSpecs).find(specs => specs.fileExtension.toUpperCase() === format)?.type ?? 0;
		if(type) break;
	}
	if(!type) return null;
	let body = text.slice(pos + 3).trimStart();
	const data: ClipboardData = { type, onlyOrders: false, blocks: [] };
	if(body.startsWith('Orders: ')) {
		const end = body.indexOf('\n'), list = (end < 0 ? body : body.slice(0, end)).slice(8).trim();
		data.onlyOrders = end < 0;
		data.orders = list.split(',').flatMap(item => {
			if(item.startsWith('-')) return [null];
			if(item.startsWith('+')) return [D.PATTERNINDEX_SKIP];
			const n = parseInt(item, 10);
			return n >= 0 ? [n] : [];
		});
		body = end < 0 ? '' : body.slice(end + 1);
	} else {
		data.blocks.push(newBlock(0));
	}
	for(const line of body.split(/\r?\n/)) {
		const trimmed = line.trimStart(), block = data.blocks.at(-1);
		if(data.orders && trimmed.startsWith('Rows: ')) data.blocks.push(newBlock(parseInt(trimmed.slice(6), 10) || 0));
		else if(!block) continue;
		else if(data.orders && trimmed.startsWith('Name: ')) block.name = trimmed.slice(6).trimEnd();
		else if(data.orders && trimmed.startsWith('Signature: ')) {
			const [beat, measure] = trimmed.slice(11).split('/').map(v => parseInt(v, 10));
			if(beat && measure) block.signature = [beat, measure];
		} else if(data.orders && trimmed.startsWith('Swing: ')) block.swing = trimmed.slice(7).split(',').map(v => parseInt(v, 10) || 0);
		else if(trimmed.startsWith('|')) block.rows.push(parseRow(trimmed));
	}
	return data.orders?.length || data.blocks.some(b => b.rows.length) ? data : null;
}

/** Cells have a fixed width, so that trailing blanks may be missing at the end of the row. */
function parseRow(line: string): string[] {
	const cells: string[] = [];
	for(let pos = 0; line[pos] === '|'; pos += CLIPBOARD_CELL_LENGTH + 1) cells.push(line.slice(pos + 1, pos + 1 + CLIPBOARD_CELL_LENGTH).padEnd(CLIPBOARD_CELL_LENGTH));
	return cells;
}

/** Pastes the text of a cell on an existing cell. Returns the first and last pasted column, or null if nothing has been pasted. */
function pasteCell(snd: SoundFile, m: ModCommand, text: string, source: ModSpecifications, mode: PasteMode): [first: Column, last: Column] | null {
	const itMix = mode === 'mixIT', mix = mode === 'mix' || itMix, wasPc = isPcEvent(m), wasEmpty = isEmptyCell(m);
	if(mix && (wasPc || (text[0] === 'P' && !wasEmpty))) return null;
	const cellFree = !m.note && !m.instr && !m.volcmd, effectFree = !m.command && !m.param;
	const canPaste = (columnFree: boolean): boolean => !mix || (itMix ? cellFree : columnFree);
	const canPasteNote = canPaste(!m.note), canPasteInstrument = canPaste(!m.instr), canPasteVolume = canPaste(!m.volcmd);
	const canPasteEffect = !mix || (itMix ? effectFree : !m.command), canPasteParam = !mix || (itMix ? effectFree : !m.command || !m.param);
	const columns: Column[] = [];
	const has = (pos: number): boolean => text[pos] > ' ';

	if(has(0) && canPasteNote) {
		columns.push(Column.Note);
		const c = text[0];
		// Octaves are single characters following '9' in the character set.
		m.note = c === '=' ? D.NOTE_KEYOFF : c === '^' ? D.NOTE_NOTECUT : c === '~' ? D.NOTE_FADE
			: c === 'P' ? (text[2].toUpperCase() === 'S' ? D.NOTE_PCS : D.NOTE_PC)
			: parseNote(text.slice(0, 2) + (text[2] === ':' ? 'A' : text[2])) ?? D.NOTE_NONE;
	}
	if(has(3) && canPasteInstrument) {
		columns.push(Column.Instrument);
		const tens = text.charCodeAt(3) - 0x30, ones = text.charCodeAt(4) - 0x30;
		m.instr = tens >= 0 && tens <= D.MAX_INSTRUMENTS / 10 ? clamp(tens * 10 + ones, 0, 255) : 0;
	}
	if(has(5) && canPasteVolume) {
		columns.push(Column.Volume);
		const value = parseInt(text.slice(6, 8), 10) || 0;
		if(text[5] === '.') m.setVolume(D.VOLCMD_NONE, 0);
		else if(isPcEvent(m)) setPcParam(m, parseInt(text.slice(5, 8), 10) || 0);
		else m.setVolume(parseVolumeLetter(source, text[5]) ?? D.VOLCMD_NONE, value);
	}
	if(isPcEvent(m)) {
		if(has(8) && text[8] !== '.') {
			columns.push(Column.Param);
			setPcValue(m, parseInt(text.slice(8), 10) || 0);
		} else if(!wasPc) {
			// No value in the clipboard
			const isMacro = (m.command === D.CMD_MIDI || m.command === D.CMD_SMOOTHMIDI) && m.param < 128;
			setPcValue(m, isMacro ? muldivr(m.param, MAX_COLUMN_VALUE, 127) : 0);
		}
	} else {
		if(wasPc) m.setEffect(D.CMD_NONE, 0);
		if(has(8) && canPasteEffect) {
			columns.push(Column.Effect);
			m.command = parseEffectLetter(source, text[8]) ?? D.CMD_NONE;
		}
		if(has(9) && canPasteParam) {
			columns.push(Column.Param);
			m.param = parseInt(text.slice(9), 16) || 0;
		}
		// MOD and XM use the same letter for both commands, and distinguish them by the parameter.
		const amiga = D.MOD_TYPE_MOD | D.MOD_TYPE_XM;
		if((m.command === D.CMD_SPEED || m.command === D.CMD_TEMPO) && ((source.type | snd.m_nType) & amiga)) {
			m.command = m.param < 32 ? D.CMD_SPEED : D.CMD_TEMPO;
		}
	}
	// The remaining parts of the cell already have the right type when mixing.
	if(source.type !== snd.m_nType && (!mix || wasEmpty)) convertCommand(m, source.type, snd.m_nType, snd);
	if(isPcEvent(m) && !hasNote(specificationsOf(snd.m_nType), m.note)) m.clear();
	if(isPcEvent(m)) {
		setPcParam(m, pcParam(m));
		setPcValue(m, pcValue(m));
	}
	return [columns[0] ?? Column.Param, columns.at(-1) ?? Column.Note];
}

/** Inserts the patterns or pattern numbers of the clipboard after an order position. */
function insertOrders(doc: SongDocument, data: ClipboardData, target: PasteTarget): PasteResult {
	const { snd, order } = doc, source = specificationsOf(data.type);
	let pos = target.order ?? order.length;
	if(snd.isPattern(order.at(pos))) pos++;
	const indices = new Map<number, number>();
	for(const item of data.orders!) {
		if(item === null || item === D.PATTERNINDEX_SKIP || indices.has(item) || data.onlyOrders) continue;
		const block = data.blocks[indices.size];
		const index = doc.insertPattern(block?.numRows ?? 64);
		indices.set(item, index);
		if(!block) continue;
		doc.setPatternProperties(index, { name: block.name, rowsPerBeat: block.signature?.[0], rowsPerMeasure: block.signature?.[1] });
		const pattern = doc.getPattern(index), m = new ModCommand();
		if(block.swing.length && doc.specs.hasPatternSignatures) pattern.tempoSwing = resizeTempoSwing(block.swing, pattern.rowsPerBeat || snd.m_nDefaultRowsPerBeat);
		block.rows.slice(0, pattern.numRows).forEach((cells, row) => {
			cells.slice(0, pattern.numChannels).forEach((text, chn) => {
				m.clear();
				pasteCell(snd, m, text, source, 'overwrite');
				pattern.set(row, chn, m);
			});
		});
	}
	const items = data.orders!.flatMap(item => {
		if(item === null || (item === D.PATTERNINDEX_SKIP && !doc.specs.hasIgnoreIndex)) return [];
		return [indices.get(item) ?? item];
	});
	if(items.length) doc.insertOrders(pos, items);
	return { pattern: indices.values().next().value ?? items.find(pat => snd.isPattern(pat)) ?? target.pattern, order: pos, selection: null };
}

/**
 * Pastes clipboard text at a position. If it contains orders, they are inserted after the order position in the `overwrite` mode;
 * otherwise their patterns are pasted one after another.
 * @returns null if the text doesn't contain any pattern data or if nothing could be pasted
 */
export function paste(doc: SongDocument, text: string, target: PasteTarget, { mode = 'overwrite', overflow = false }: PasteOptions = {}): PasteResult | null {
	const data = parseClipboard(text), { snd } = doc;
	if(!data) return null;
	if(data.orders && mode === 'overwrite') return doc.edit('Paste', 'orders', () => insertOrders(doc, data, target));

	// The patterns are numbered in the order of their first use.
	const lines = data.orders
		? data.orders.flatMap(item => (item === null ? [] : data.blocks[item]?.rows ?? []))
		: data.blocks[0].rows;
	const { channel = 0 } = target;
	let { pattern: pat, order, row = 0 } = target;
	if(!lines.length || !snd.isPattern(pat) || row >= doc.getPattern(pat).numRows || channel >= snd.GetNumChannels()) return null;
	const canOverflow = (overflow || data.orders !== undefined) && mode !== 'flood' && mode !== 'pushForward' && order !== undefined;
	const source = specificationsOf(data.type), m = new ModCommand();

	return doc.edit('Paste', 'orders', () => {
		let selection: Selection | null = null;
		for(let i = 0; ; i++, row++) {
			if(i >= lines.length && (mode !== 'flood' || !selection)) break;
			if(row >= doc.getPattern(pat).numRows) {
				if(!canOverflow) break;
				let next = order! + 1;
				while(doc.order.at(next) === D.PATTERNINDEX_SKIP) next++;
				if(!snd.isPattern(doc.order.at(next))) {
					if(!data.orders || doc.order.length >= doc.specs.ordersMax) break;
					next = order! + 1;
					doc.insertPattern(doc.getPattern(pat).numRows, next);
				}
				order = next;
				pat = doc.order.at(next);
				row = 0;
				selection = null;
			}
			const pattern = doc.getPattern(pat), cells = lines[i % lines.length];
			doc.edit('Paste', `pattern:${pat}`, () => {
				cells.slice(0, pattern.numChannels - channel).forEach((cell, c) => {
					const chn = channel + c;
					if(mode === 'pushForward') {
						for(let r = pattern.numRows - 1; r > row; r--) pattern.set(r, chn, pattern.get(r - 1, chn, m));
						m.clear();
					} else {
						pattern.get(row, chn, m);
					}
					const columns = pasteCell(snd, m, cell, source, mode);
					if(!columns) return;
					pattern.set(row, chn, m);
					selection ??= { firstRow: row, lastRow: row, firstChannel: channel, firstColumn: Column.Param, lastChannel: chn, lastColumn: Column.Note };
					selection.lastRow = row;
					if(chn === channel && columns[0] < selection.firstColumn) selection.firstColumn = columns[0];
					if(chn * 5 + columns[1] > selection.lastChannel * 5 + selection.lastColumn) [selection.lastChannel, selection.lastColumn] = [chn, columns[1]];
				});
			});
		}
		return selection && { pattern: pat, order, selection };
	});
}
