// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/MODTools.cpp, which is shared by the loaders of SoundTracker-like formats.

import * as D from '../defs.ts';
import { MOD2XMFineTune } from '../effects.ts';
import type { ModCommand } from '../modcommand.ts';
import type { ModSample } from '../sample.ts';
import type { SoundFile } from '../module.ts';
import { ProTrackerPeriodTable } from '../tables.ts';
import { type FileReader, spacePadded } from '../util.ts';

/** Sets up the hard left / right / right / left panning of the Amiga, which is softened a bit. */
export function setupMODPanning(snd: SoundFile): void {
	snd.ChnSettings.forEach((chn, i) => {
		chn.dwFlags &= ~D.CHN_SURROUND;
		chn.nPan = (i & 3) === 1 || (i & 3) === 2 ? 0xC0 : 0x40;
	});
}

/** Suggested thresholds for rejecting files based on the sum of {@link invalidByteScore}. The fragile one is for files without reliable magic bytes. */
export const INVALID_BYTE_THRESHOLD = 40, INVALID_BYTE_FRAGILE_THRESHOLD = 1;

const EFFECTS = [
	D.CMD_ARPEGGIO, D.CMD_PORTAMENTOUP, D.CMD_PORTAMENTODOWN, D.CMD_TONEPORTAMENTO,
	D.CMD_VIBRATO, D.CMD_TONEPORTAVOL, D.CMD_VIBRATOVOL, D.CMD_TREMOLO,
	D.CMD_PANNING8, D.CMD_OFFSET, D.CMD_VOLUMESLIDE, D.CMD_POSITIONJUMP,
	D.CMD_VOLUME, D.CMD_PATTERNBREAK, D.CMD_MODCMDEX, D.CMD_TEMPO,
	// XM only
	D.CMD_GLOBALVOLUME, D.CMD_GLOBALVOLSLIDE, D.CMD_NONE, D.CMD_NONE,
	D.CMD_KEYOFF, D.CMD_SETENVPOSITION, D.CMD_NONE, D.CMD_NONE,
	D.CMD_NONE, D.CMD_PANNINGSLIDE, D.CMD_NONE, D.CMD_RETRIG,
	D.CMD_NONE, D.CMD_TREMOR, D.CMD_NONE, D.CMD_NONE,
	D.CMD_DUMMY, D.CMD_XFINEPORTAUPDOWN, D.CMD_PANBRELLO, D.CMD_MIDI,
	D.CMD_SMOOTHMIDI, D.CMD_SMOOTHMIDI, D.CMD_XPARAM,
];

/** Converts a MOD or XM effect. */
export function convertModCommand(m: ModCommand, command: number, param: number): void {
	m.command = D.CMD_NONE;
	m.param = param;
	if(command === 0 && param === 0) return;
	if(command === 0x0F && param < 0x20) {
		m.command = D.CMD_SPEED;
	} else if(command < EFFECTS.length) {
		m.command = EFFECTS[command];
		if(m.command === D.CMD_PATTERNBREAK) m.param = ((param >> 4) * 10 + (param & 0x0F)) & 0xFF;
	}
}

/** Decodes note and instrument of a pattern entry. The effect is found in data[2] & 0x0F and data[3]. */
export function decodeMODPatternEntry(data: Uint8Array, m: ModCommand): void {
	const table = ProTrackerPeriodTable;
	const period = ((data[0] & 0x0F) << 8) | data[1];
	let note: number = D.NOTE_NONE;
	if(period > 0 && period !== 0xFFF) {
		note = table.length + 23 + D.NOTE_MIN;
		for(let i = 0; i < table.length; i++) {
			if(period >= table[i]) {
				if(period !== table[i] && i !== 0 && table[i - 1] - period < period - table[i]) {
					note = i + 23 + D.NOTE_MIN;
				} else {
					note = i + 24 + D.NOTE_MIN;
				}
				break;
			}
		}
	}
	m.note = note;
	m.instr = (data[2] >> 4) | (data[0] & 0x10);
	m.setEffect(D.CMD_NONE, 0);
}

/** Reads note and instrument of a pattern entry and returns the effect, to be converted by the caller. */
export function readMODPatternEntry(file: FileReader, m: ModCommand): [command: number, param: number] {
	const data = file.exact(4);
	decodeMODPatternEntry(data, m);
	return [data[2] & 0x0F, data[3]];
}

/** Counts bytes that cannot be part of 4-channel pattern data. The extended format allows up to 32 instruments and any period. */
export function countMalformedMODPatternData(data: Uint8Array, extendedFormat: boolean): number {
	const mask = extendedFormat ? 0xE0 : 0xF0;
	let malformed = 0;
	for(let i = 0; i < 1024; i += 4) {
		if(data[i] & mask) malformed++;
		if(extendedFormat) continue;
		const period = ((data[i] & 0x0F) << 8) | data[i + 1];
		// Allow periods to deviate by +/-1 as found in some files
		if(period && period !== 0xFFF && !ProTrackerPeriodTable.slice(24, 60).some(v => Math.abs(v - period) <= 1)) malformed += 2;
	}
	return malformed;
}
export function validateMODPatternData(file: FileReader, threshold: number, extendedFormat: boolean): boolean {
	return file.canRead(1024) && countMalformedMODPatternData(file.bytes(1024), extendedFormat) <= threshold;
}

/** Parses the order list, which must contain 128 entries, to determine how many patterns are used in the file. */
export function getNumPatterns(file: FileReader, snd: SoundFile, numOrders: number, totalSampleLen: number, wowSampleLen: number, validateHiddenPatterns: boolean): number {
	const orders = snd.Order.orders;
	let numPatterns = 0, official = 0, illegal = 0;
	for(let ord = 0; ord < 128; ord++) {
		const pat = orders[ord];
		if(pat < 128 && numPatterns <= pat) {
			numPatterns = pat + 1;
			if(ord < numOrders) official = numPatterns;
		}
		if(pat >= illegal) illegal = pat + 1;
	}
	orders.length = numOrders;

	const start = file.position, chns = snd.GetNumChannels();
	const fileSize = file.length & ~1;
	const withoutPatterns = totalSampleLen + start;
	const withOfficial = withoutPatterns + official * chns * 256;
	if(wowSampleLen && wowSampleLen + start + numPatterns * 8 * 256 === fileSize) {
		// Mod's Grave WOW files have the M.K. signature but are actually 8-channel files.
		file.seek(start + numPatterns * 4 * 256);
		if(validateMODPatternData(file, 16, true)) snd.setNumChannels(8);
		file.seek(start);
	} else if(numPatterns !== official && (validateHiddenPatterns || withOfficial === fileSize)) {
		file.seek(start + official * chns * 256);
		if(!validateMODPatternData(file, 64, true)) numPatterns = official;
		file.seek(start);
	}
	if(illegal > numPatterns && withoutPatterns + illegal * snd.GetNumChannels() * 256 === fileSize) {
		numPatterns = illegal;
	} else if(illegal >= 0xFF) {
		for(let i = 0; i < orders.length; i++) {
			if(orders[i] === 0xFE) orders[i] = D.PATTERNINDEX_SKIP;
			else if(orders[i] === 0xFF) orders[i] = D.PATTERNINDEX_INVALID;
		}
	}
	return numPatterns;
}

export interface MODSampleHeader {
	name: string;
	length: number;
	finetune: number;
	volume: number;
	loopStart: number;
	loopLength: number;
}

export function convertMODSample(h: MODSampleHeader, smp: ModSample, is4Chn: boolean): void {
	smp.nLength = h.length * 2;
	smp.nFineTune = MOD2XMFineTune(h.finetune & 0x0F);
	smp.nVolume = 4 * Math.min(h.volume, 64);
	let start = h.loopStart * 2;
	const length = h.loopLength * 2;
	// See if loop start is incorrect as words, but correct as bytes (like in Soundtracker modules)
	if(length > 2 && start + length > smp.nLength && start / 2 + length <= smp.nLength) start /= 2;
	if(smp.nLength === 2) smp.nLength = 0;
	if(!smp.nLength) return;
	smp.nLoopStart = Math.min(start, smp.nLength - 1);
	smp.nLoopEnd = start + length;
	if(smp.nLoopStart > smp.nLoopEnd || smp.nLoopEnd < 4 || smp.nLoopEnd - smp.nLoopStart < 4) smp.nLoopStart = smp.nLoopEnd = 0;
	// Fix for most likely broken sample loops. This fixes super_sufm_-_new_life.mod (M.K.) which has a long sample which is looped from 0 to 4.
	if(smp.nLoopEnd <= 8 && smp.nLoopStart === 0 && smp.nLength > smp.nLoopEnd && is4Chn) smp.nLoopEnd = 0;
	if(smp.nLoopEnd > smp.nLoopStart) smp.setFlag(D.CHN_LOOP);
}

/** Parses a 30-byte sample header. Length and loop are in words. */
export function parseMODSampleHeader(b: Uint8Array): MODSampleHeader {
	const word = (o: number): number => (b[o] << 8) | b[o + 1];
	return { name: String.fromCharCode(...b.subarray(0, 22)), length: word(22), finetune: b[24], volume: b[25], loopStart: word(26), loopLength: word(28) };
}
/** Rates a sample header by counting invalid data, to ultimately reject garbage files. */
export const invalidByteScore = (h: MODSampleHeader): number => (h.volume > 64 ? 1 : 0) + (h.finetune > 15 ? 1 : 0) + (h.loopStart > h.length * 2 ? 1 : 0);
export const hasDiskName = (h: MODSampleHeader): boolean => /^(st|ST)-..:/s.test(h.name);

/** Reads and converts a sample header (ReadMODSample). */
export function readMODSample(file: FileReader, smp: ModSample, is4Chn: boolean): { header: MODSampleHeader; invalidBytes: number } {
	const header = parseMODSampleHeader(file.bytes(30));
	convertMODSample(header, smp, is4Chn);
	smp.name = cleanSampleName(header.name);
	return { header, invalidBytes: invalidByteScore(header) };
}
export const cleanSampleName = (name: string): string => spacePadded(name).replace(/[\x01-\x1F]/g, ' ');

/** Number of extended ASCII and control characters in a name. */
export const countInvalidChars = (name: string): number => name.replace(/[\0\x20-\x7F]/g, '').length;
/** Checks if a name is a valid null-terminated ASCII string with no garbage after the null terminator, or if it's empty. */
export function classifyName(name: string): 'empty' | 'ascii' | 'invalid' {
	return /^\0+$/.test(name) ? 'empty' : /^[\x20-\x7F]+\0+$/.test(name) ? 'ascii' : 'invalid';
}
