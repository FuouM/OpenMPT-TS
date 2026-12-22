// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Helpers of the command line program for input, output and the text form of patterns.

import { mkdtempSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import * as D from '../defs.ts';
import { isPcEvent, noteName, parseEffectLetter, parseNote, parseVolumeLetter, pcParam, pcValue, setPcParam, setPcValue, SongDocument, volumeSliderMax } from '../editor/index.ts';
import { ModCommand } from '../modcommand.ts';
import { effectLetter, type ModSpecifications, volEffectLetter } from '../specifications.ts';
import { clamp, hex } from '../util.ts';

/** Wrong use of the program, as opposed to a problem with the files. */
export class UsageError extends Error {}
/** A problem with the content of a file or an edit that is not possible */
export class CommandError extends Error {}

export const SONG_FORMATS = ['mod', 's3m', 'xm', 'it', 'mptm'] as const;
export type SongFormat = typeof SONG_FORMATS[number];

function readStdin(): Uint8Array {
	const chunks: Buffer[] = [], buffer = Buffer.alloc(65536);
	for(;;) {
		try {
			const count = readSync(0, buffer);
			if(!count) return Buffer.concat(chunks);
			chunks.push(Buffer.from(buffer.subarray(0, count)));
		} catch(e) {
			const { code } = e as NodeJS.ErrnoException;
			if(code === 'EOF') return Buffer.concat(chunks);
			if(code !== 'EAGAIN') throw e;
			// The other program has not written anything yet.
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
		}
	}
}
export function readInput(path: string): Uint8Array {
	try {
		return path === '-' ? readStdin() : readFileSync(path);
	} catch(e) {
		const { code } = e as NodeJS.ErrnoException;
		throw new CommandError(code === 'ENOENT' ? `File not found: ${path}` : code === 'EISDIR' ? `Not a file: ${path}` : `Cannot read ${path}: ${(e as Error).message}`);
	}
}
/** Reads a WAV file as audio, as it would not be played at its original level as a module. */
export function readAudio(data: Uint8Array): { audio: Float32Array; sampleRate: number } | null {
	const tag = (pos: number): string => String.fromCharCode(...data.subarray(pos, pos + 4)), view = new DataView(data.buffer, data.byteOffset, data.byteLength);
	if(data.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;
	let format = 0, channels = 0, sampleRate = 0, bits = 0;
	for(let pos = 12; pos + 8 <= data.length;) {
		const id = tag(pos), start = pos + 8, size = Math.min(view.getUint32(pos + 4, true), data.length - start);
		if(id === 'fmt ' && size >= 16) {
			format = view.getUint16(start, true);
			[channels, sampleRate, bits] = [view.getUint16(start + 2, true), view.getUint32(start + 4, true), view.getUint16(start + 14, true)];
			if(format === 0xFFFE && size >= 26) format = view.getUint16(start + 24, true);
		} else if(id === 'data') {
			const read: ((p: number) => number) | undefined = format === 3 && bits === 32 ? p => view.getFloat32(p, true) : format !== 1 ? undefined : ({
				8: (p: number) => view.getUint8(p) / 128 - 1, 16: (p: number) => view.getInt16(p, true) / 0x8000, 24: (p: number) => ((view.getUint16(p, true) << 8) | (view.getInt8(p + 2) << 24)) / 0x80000000,
				32: (p: number) => view.getInt32(p, true) / 0x80000000,
			} as Record<number, (p: number) => number>)[bits];
			if(!read || !channels || !sampleRate) return null;
			const width = bits / 8, frames = Math.floor(size / (width * channels)), audio = new Float32Array(frames * 2);
			for(let i = 0; i < frames; i++) for(let c = 0; c < 2; c++) audio[i * 2 + c] = read(start + (i * channels + Math.min(c, channels - 1)) * width);
			return { audio, sampleRate };
		}
		pos = start + size + (size & 1);
	}
	return null;
}
export function loadSong(path: string): SongDocument {
	const data = readInput(path);
	try {
		return SongDocument.load(data);
	} catch(e) {
		throw new CommandError(`${path}: ${(e as Error).message}`);
	}
}

/** Writes a file completely or not at all. Existing files are only replaced with `force`. */
export function writeOutput(path: string, data: Uint8Array, force = false): void {
	if(path === '-') {
		process.stdout.write(data);
		return;
	}
	let dir = '';
	try {
		if(!force) {
			writeFileSync(path, data, { flag: 'wx' });
			return;
		}
		dir = mkdtempSync(join(dirname(path), '.openmpt-'));
		const temp = join(dir, basename(path));
		writeFileSync(temp, data);
		renameSync(temp, path);
	} catch(e) {
		const { code } = e as NodeJS.ErrnoException;
		throw new CommandError(code === 'EEXIST' ? `${path} already exists. Use --force to replace it.` : `Cannot write ${path}: ${(e as Error).message}`);
	} finally {
		if(dir) rmSync(dir, { recursive: true, force: true });
	}
}

export function formatOfPath(path: string): SongFormat | undefined {
	const ext = extname(path).slice(1).toLowerCase();
	return SONG_FORMATS.find(f => f === ext);
}

export function parseInteger(text: string | undefined, name: string, min = 0, max = Number.MAX_SAFE_INTEGER): number | undefined {
	if(text === undefined) return undefined;
	const value = Number(text);
	if(!/^-?\d+$/.test(text) || value < min || value > max) throw new UsageError(`${name} must be a whole number from ${min}${max < Number.MAX_SAFE_INTEGER ? ` to ${max}` : ' on'}, not "${text}"`);
	return value;
}
export function parseNumber(text: string | undefined, name: string, min = 0, max = Infinity): number | undefined {
	if(text === undefined) return undefined;
	const value = Number(text);
	if(!text.trim() || !(value >= min && value <= max)) throw new UsageError(`${name} must be a number of at least ${min}${max < Infinity ? ` and at most ${max}` : ''}, not "${text}"`);
	return value;
}

export type Span = readonly [first: number, last: number];
/** Parses `5` or `5-9`. The result is limited to `max`. */
export function parseSpan(value: string | number | undefined, name: string, min: number, max: number): Span {
	if(value === undefined) return [min, max];
	const match = /^\s*(\d+)\s*(?:-\s*(\d+)?\s*)?$/.exec(String(value));
	if(!match) throw new UsageError(`${name} must be a number or a range like 4-7, not "${value}"`);
	const first = Number(match[1]), last = match[2] !== undefined ? Number(match[2]) : String(value).includes('-') ? max : first;
	if(first < min || first > max || last < first || (match[2] !== undefined && last > max)) throw new UsageError(`${name} ${value} is outside of ${min}-${max}`);
	return [first, last];
}

// ---------------------------------------------------------------- Pattern text

const dec = (v: number, digits: number): string => String(v).padStart(digits, '0');
export const EMPTY_CELL = '... .. ... ...';

/** A cell like `C-5 01 v64 A0F`, with the letters of the format. */
export function cellText(specs: ModSpecifications, m: ModCommand): string {
	const instr = m.instr ? dec(m.instr, 2) : '..';
	if(isPcEvent(m)) return `${noteName(m.note)} ${instr} ${dec(pcParam(m), 3)} ${dec(pcValue(m), 3)}`;
	const volume = m.volcmd ? volEffectLetter(specs, m.volcmd) + dec(m.vol, 2) : '...';
	return `${noteName(m.note)} ${instr} ${volume} ${m.command ? effectLetter(specs, m.command) + hex(m.param, 2) : '...'}`;
}

/** Parses the text of a cell. Columns are separated by spaces and can be left out at the end. */
export function parseCell(specs: ModSpecifications, text: string): ModCommand {
	const m = new ModCommand(), columns = text.trim().split(/\s+/), [note, instr = '..', volume = '...', effect = '...'] = columns;
	const wrong = (what: string, hint: string): never => { throw new CommandError(`Invalid ${what} in cell "${text.trim()}". ${hint}`); };
	const isBlank = (s: string): boolean => /^\.+$/.test(s);
	if(columns.length > 4) wrong('number of columns', 'A cell looks like "C-5 01 v64 A0F", with dots for empty columns.');
	m.note = isBlank(note) ? D.NOTE_NONE : parseNote(note) ?? wrong(`note ${note}`, 'Notes look like C-5, F#4 or Bb3; === is note off, ^^^ note cut and ~~~ note fade.');
	if(!isBlank(instr)) m.instr = /^\d{1,3}$/.test(instr) && Number(instr) <= 255 ? Number(instr) : wrong(`instrument ${instr}`, 'It must be a decimal number.');
	if(isPcEvent(m)) {
		if(![volume, effect].every(s => isBlank(s) || /^\d{1,3}$/.test(s))) wrong('plugin parameter', 'After PC or PCs and the plugin, there must be a decimal parameter number and a value from 0 to 999.');
		setPcParam(m, isBlank(volume) ? 0 : Number(volume));
		setPcValue(m, isBlank(effect) ? 0 : Number(effect));
		return m;
	}
	if(!isBlank(volume)) {
		m.volcmd = (/^\D\d{1,2}$/.test(volume) ? parseVolumeLetter(specs, volume[0]) : undefined)
			?? wrong(`volume column ${volume}`, `It must be a letter and a decimal number, such as v64. This format has these letters: ${letters(specs.volcommands) || 'none'}.`);
		m.vol = Number(volume.slice(1));
		const max = volumeSliderMax(specs.type, m.volcmd);
		if(m.vol > max) wrong(`volume column ${volume}`, `The highest value is ${max}.`);
	}
	if(!isBlank(effect)) {
		m.command = (/^.[\da-f]{2}$/i.test(effect) ? parseEffectLetter(specs, effect[0]) : undefined)
			?? wrong(`effect ${effect}`, `It must be a letter and two hexadecimal digits, such as A0F. This format has these letters: ${letters(specs.commands)}. See "openmpt-ts effects ${specs.fileExtension}".`);
		m.param = parseInt(effect.slice(1), 16);
	}
	return m;
}
const letters = (list: string): string => [...new Set(list.replace(/[? ]/g, ''))].sort().join('');

/** Splits a pattern row such as `012 |C-5 01|... .. v32|` into its cells. Without a row number, a bar at the beginning follows an empty first cell. */
export function splitRow(line: string): { row?: number; cells: string[] } {
	const match = /^\s*(\d+)\s*\|/.exec(line);
	let rest = match ? line.slice(match[0].length) : line;
	rest = rest.trimEnd().replace(/\|$/, '');
	return { row: match ? Number(match[1]) : undefined, cells: rest.split('|') };
}

// ---------------------------------------------------------------- Output

export const round = (v: number, digits = 2): number => (Number.isFinite(v) ? Number(v.toFixed(digits)) : v);
export const seconds = (v: number): string => (Number.isFinite(v) ? `${Math.floor(v / 60)}:${dec(Math.floor(v % 60), 2)}.${dec(Math.floor((v % 1) * 100), 2)}` : 'endless');
/** Decibels relative to full scale; silence is limited to -120. */
export const decibels = (v: number): number => round(Math.max(-120, 20 * Math.log10(v)), 1);

/** Aligns the columns of a table. Numbers are aligned to the right. */
export function table(head: readonly string[], rows: readonly (readonly (string | number)[])[]): string {
	const widths = head.map((h, i) => Math.max(h.length, ...rows.map(r => String(r[i]).length)));
	const line = (cells: readonly (string | number)[]): string =>
		cells.map((c, i) => (typeof c === 'number' ? String(c).padStart(widths[i]) : i === cells.length - 1 ? c : c.padEnd(widths[i]))).join('  ').trimEnd();
	return [line(head), ...rows.map(line)].join('\n');
}
/** Removes control characters, as names in modules can contain anything. */
export const clean = (s: string): string => s.replace(/[\x00-\x1F\x7F-\x9F]/g, ' ').trimEnd();
export const cleanText = (s: string): string => s.split('\n').map(clean).join('\n').trimEnd();
export const percent = (v: number): number => round(clamp(v, 0, 1) * 100, 1);
