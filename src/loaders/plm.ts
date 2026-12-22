// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_plm.cpp.

import * as D from '../defs.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { FileReader, nullTerminated, spacePadded } from '../util.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const SMP_16BIT = 0x01, SMP_PINGPONG = 0x02;
/** PLM is basically one huge continuous pattern, so we split it up into smaller patterns. */
const ROWS_PER_PATTERN = 64;

const EFFECTS: readonly number[] = [
	D.CMD_NONE,
	D.CMD_PORTAMENTOUP,
	D.CMD_PORTAMENTODOWN,
	D.CMD_TONEPORTAMENTO,
	D.CMD_VOLUMESLIDE,
	D.CMD_TREMOLO,
	D.CMD_VIBRATO,
	D.CMD_S3MCMDEX,			// Tremolo Waveform
	D.CMD_S3MCMDEX,			// Vibrato Waveform
	D.CMD_TEMPO,
	D.CMD_SPEED,
	D.CMD_POSITIONJUMP,		// Jump to order
	D.CMD_POSITIONJUMP,		// Break to end of this order
	D.CMD_OFFSET,
	D.CMD_S3MCMDEX,			// GUS Panning
	D.CMD_RETRIG,
	D.CMD_S3MCMDEX,			// Note Delay
	D.CMD_S3MCMDEX,			// Note Cut
	D.CMD_S3MCMDEX,			// Pattern Delay
	D.CMD_FINEVIBRATO,
	D.CMD_VIBRATOVOL,
	D.CMD_TONEPORTAVOL,
	D.CMD_OFFSETPERCENTAGE,
];

export function loadPLM(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(96) || !file.magic('PLM\x1A')) return null;
	const headerSize = file.u8(), version = file.u8(), songName = file.str(48), numChannels = file.u8();
	file.skip(2);
	const amplify = file.u8(), tempo = file.u8(), speed = file.u8(), panPos = file.bytes(32);
	const numSamples = file.u8(), numPatterns = file.u8(), numOrders = file.u16();
	if(version !== 0x10 || !numChannels || numChannels > 32 || headerSize < 96) return null;
	if(!file.canRead(headerSize - 96 + 4 * (numOrders + numPatterns + numSamples))) return null;
	file.seek(headerSize);

	const snd = create(D.MOD_TYPE_PLM, numChannels + 1); // Additional channel for writing pattern breaks
	snd.m_SongFlags = D.SONG_ITOLDEFFECTS;
	snd.m_playBehaviour[D.kApplyOffsetWithoutNote] = 1;
	snd.formatName = 'Disorder Tracker 2';
	snd.formatType = 'plm';
	snd.charset = 'cp437';
	// Some PLMs use ASCIIZ, some space-padding strings...weird. Oh, and the file browser stops at 0 bytes in the name, the main GUI doesn't.
	snd.m_songName = spacePadded(songName);
	snd.m_nSamplePreAmp = amplify;
	snd.Order.setDefaultTempoInt(tempo);
	snd.Order.setDefaultSpeed(speed);
	for(let i = 0; i < numChannels; i++) snd.ChnSettings[i].nPan = panPos[i] * 0x11;

	// Starting position (row) of the pattern, number of its first channel
	const order = Array.from({ length: numOrders }, () => ({ x: file.u16(), y: file.u8(), pattern: file.u8() }));
	const patternPos = file.array(numPatterns, 'u32'), samplePos = file.array(numSamples, 'u32');

	snd.setNumSamples(numSamples);
	for(let i = 0; i < numSamples; i++) {
		if(samplePos[i] === 0 || !file.seek(samplePos[i]) || !file.canRead(71)) continue;
		const smp = snd.Samples[i + 1];
		file.skip(4);
		const smpHeaderSize = file.u8();
		file.skip(1);
		smp.name = nullTerminated(file.str(32)).slice(0, D.MAX_SAMPLENAME - 1);
		smp.filename = nullTerminated(file.str(12));
		const panning = file.u8();
		if(panning <= 15) {
			smp.setFlag(D.CHN_PANNING);
			smp.nPan = panning * 0x11;
		}
		smp.nGlobalVol = Math.min(file.u8(), 64);
		const flags = file.u8(), shift = flags & SMP_16BIT ? 1 : 0;
		smp.nC5Speed = file.u16();
		file.skip(4);
		smp.nLoopStart = file.u32() >>> shift;
		smp.nLoopEnd = file.u32() >>> shift;
		smp.nLength = file.u32() >>> shift;
		if(smp.nLoopEnd > smp.nLoopStart) {
			smp.setFlag(D.CHN_LOOP);
			if(flags & SMP_PINGPONG) smp.setFlag(D.CHN_PINGPONGLOOP);
		}
		smp.sanitizeLoops();
		file.seek(samplePos[i] + smpHeaderSize);
		readSample(smp, file, { bits: shift ? 16 : 8, stereo: false, encoding: 'unsigned' });
	}

	const { orders } = snd.Order;
	const m = new ModCommand();
	let maxPos = 0;
	for(const ord of order) {
		if(ord.pattern >= numPatterns || ord.y > numChannels || !file.seek(patternPos[ord.pattern])) continue;
		const patHeader = file.struct(32);
		patHeader.skip(4);
		const patRows = patHeader.u8(), patChannels = patHeader.u8();
		if(!patRows) continue;

		let curOrd = Math.trunc(ord.x / ROWS_PER_PATTERN), curRow = ord.x % ROWS_PER_PATTERN;
		const channels = Math.min(patChannels, numChannels - ord.y);
		const patternEnd = ord.x + patRows;
		maxPos = Math.max(maxPos, patternEnd);
		const lastNote = new Uint8Array(32);
		for(let r = 0; r < patRows; r++, curRow++) {
			if(curRow >= ROWS_PER_PATTERN) {
				curRow = 0;
				curOrd++;
			}
			if(curOrd >= orders.length) {
				while(orders.length < curOrd) orders.push(D.PATTERNINDEX_INVALID);
				orders.push(snd.insertAnyPattern(ROWS_PER_PATTERN));
			}
			const pattern = snd.Patterns[orders[curOrd]];
			if(!pattern) break;
			const jumpTo = (target: number): void => {
				m.param = Math.trunc(target / ROWS_PER_PATTERN) & 0xFF;
				const brk = pattern.get(curRow, numChannels);
				brk.setEffect(D.CMD_PATTERNBREAK, target % ROWS_PER_PATTERN);
				pattern.set(curRow, numChannels, brk);
			};
			for(let c = 0; c < channels; c++) {
				const [note, instr, volume, command, param] = file.exact(5);
				pattern.get(curRow, ord.y + c, m);
				if(note > 0 && note < 0x90) lastNote[c] = m.note = (note >> 4) * 12 + (note & 0x0F) + 12 + D.NOTE_MIN;
				else m.note = D.NOTE_NONE;
				m.instr = instr;
				if(volume !== 0xFF) m.setVolume(D.VOLCMD_VOLUME, volume);
				else m.volcmd = D.VOLCMD_NONE;
				if(command < EFFECTS.length) m.setEffect(EFFECTS[command], param);

				switch(command) {
				case 0x07: m.param = 0x40 | (param & 0x03); break; // Tremolo waveform
				case 0x08: m.param = 0x30 | (param & 0x03); break; // Vibrato waveform
				case 0x0B: // Jump to order
					if(param < order.length) jumpTo(order[param].x);
					break;
				case 0x0C: jumpTo(patternEnd); break; // Jump to end of order
				case 0x0E: m.param = 0x80 | (param & 0x0F); break; // GUS Panning
				case 0x10: m.param = 0xD0 | Math.min(param, 0x0F); break; // Delay Note
				case 0x11: m.param = 0xC0 | Math.min(param, 0x0F); break; // Cut Note
				case 0x12: m.param = 0xE0 | Math.min(param, 0x0F); break; // Pattern Delay
				case 0x04: // Volume Slide
				case 0x14: // Vibrato + Volume Slide
				case 0x15: // Tone Portamento + Volume Slide
					// If both nibbles of a volume slide are set, act as fine volume slide up
					if((param & 0xF0) && (param & 0x0F) && (param & 0xF0) !== 0xF0) m.param |= 0x0F;
					break;
				case 0x0D:
				case 0x16:
					// Offset without note
					if(m.note === D.NOTE_NONE) m.note = lastNote[c];
					break;
				}
				pattern.set(curRow, ord.y + c, m);
			}
			if(patChannels > channels) file.skip(5 * (patChannels - channels));
		}
	}
	// Module ends with the last row of the last order item
	const endPatSize = maxPos % ROWS_PER_PATTERN, endPat = snd.Order.at(Math.trunc(maxPos / ROWS_PER_PATTERN));
	if(endPatSize > 0 && snd.Patterns[endPat]) snd.resizePattern(endPat, endPatSize);
	// If there are still any non-existent patterns in our order list, insert some blank patterns.
	if(orders.includes(D.PATTERNINDEX_INVALID)) snd.Order.replace(D.PATTERNINDEX_INVALID, snd.insertAnyPattern(ROWS_PER_PATTERN));
	return snd;
}
