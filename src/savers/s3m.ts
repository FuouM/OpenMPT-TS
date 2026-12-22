// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of the writing parts of soundlib/Load_s3m.cpp and soundlib/S3MTools.cpp.

import * as D from '../defs.ts';
import { ModCommand, type Pattern } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { type ModSample, transposeToFrequency } from '../sample.ts';
import { clamp } from '../util.ts';
import { s3mSaveCommand } from './commands.ts';
import { writeSample } from './sample.ts';
import { isEmptyPattern, numPatterns, orderBytes, SAVE_VERSION, Writer } from './writer.ts';

const NUM_CHANNELS = 32, NUM_ROWS = 64;
const HEADER_SIZE = 96, SAMPLE_HEADER_SIZE = 80;
const FILLER = 0x80;
const NOTE_PRESENT = 0x20, VOLUME_PRESENT = 0x40, EFFECT_PRESENT = 0x80, ANY_PRESENT = 0xE0;
const NOTE_OFF = 0xFE, NO_NOTE = 0xFF;
const PATTERN_BREAK = 3;
const HAS_PCM = 1, HAS_ADLIB = 2;

/** Packs a pattern, including its size and padding, and collects the kinds of instruments that every channel uses. */
function packPattern(snd: SoundFile, pattern: Pattern, channelType: Uint8Array): number[] {
	const out = [0, 0];
	const numChannels = Math.min(NUM_CHANNELS, snd.GetNumChannels());
	const m = new ModCommand();
	for(let row = 0; row < NUM_ROWS; row++) {
		let writePatternBreak = pattern.numRows < NUM_ROWS && row + 1 === pattern.numRows && !pattern.rowHasJump(row);
		for(let chn = 0; row < pattern.numRows && chn < numChannels; chn++) {
			pattern.get(row, chn, m);
			let info = chn, note = NO_NOTE, vol = Math.min(m.vol, 64), command = 0, param = 0;
			if(m.note !== D.NOTE_NONE || m.instr) {
				info |= NOTE_PRESENT;
				if(m.note >= D.NOTE_MIN_SPECIAL) {
					note = NOTE_OFF;
				} else if(m.note >= D.NOTE_MIN + 12 && m.note <= D.NOTE_MIN + 107) {
					note = m.note - D.NOTE_MIN - 12;
					note = (note % 12) + (Math.trunc(note / 12) << 4);
				}
				if(m.instr && m.instr <= snd.m_nSamples) {
					const smp = snd.Samples[m.instr];
					if(smp.uFlags & D.CHN_ADLIB) channelType[chn] |= HAS_ADLIB;
					else if(smp.HasSampleData()) channelType[chn] |= HAS_PCM;
				}
			}
			if(m.volcmd === D.VOLCMD_VOLUME) {
				info |= VOLUME_PRESENT;
			} else if(m.volcmd === D.VOLCMD_PANNING) {
				info |= VOLUME_PRESENT;
				vol |= 0x80;
			} else if(m.command === D.CMD_VOLUME) {
				info |= VOLUME_PRESENT;
				vol = Math.min(m.param, 64);
			}
			if(m.command !== D.CMD_VOLUME) {
				[command, param] = s3mSaveCommand(snd, m, false, true);
				if(command || param) info |= EFFECT_PRESENT;
			}
			if(writePatternBreak && !(info & EFFECT_PRESENT)) {
				info |= EFFECT_PRESENT;
				command = PATTERN_BREAK;
				writePatternBreak = false;
			}
			if(!(info & ANY_PRESENT)) continue;
			out.push(info);
			if(info & NOTE_PRESENT) out.push(note, m.instr);
			if(info & VOLUME_PRESENT) out.push(vol);
			if(info & EFFECT_PRESENT) out.push(command, param);
		}
		out.push(0);
	}
	out[0] = out.length & 0xFF;
	out[1] = out.length >> 8;
	while(out.length % 16) out.push(0);
	return out;
}

/** `dataOffset` is the position of the waveform in the file. */
export function sampleHeader(smp: ModSample, dataOffset: number): Uint8Array {
	const f = new Writer();
	const isAdlib = (smp.uFlags & D.CHN_ADLIB) !== 0, isPCM = !isAdlib && smp.HasSampleData();
	f.u8(isAdlib ? 2 : isPCM ? 1 : 0);
	f.field(smp.filename, 12);
	f.write([(dataOffset >>> 20) & 0xFF, (dataOffset >>> 4) & 0xFF, (dataOffset >>> 12) & 0xFF]);
	if(isAdlib) {
		f.write(smp.adlib.subarray(0, 12));
	} else {
		for(const v of [smp.nLength, smp.nLoopStart, smp.nLoopEnd]) f.u32(isPCM ? v : 0);
	}
	f.u8(Math.min(smp.nVolume >> 2, 64));
	f.zeros(2);
	f.u8(isPCM ? (smp.uFlags & D.CHN_LOOP ? 1 : 0) | (smp.uFlags & D.CHN_STEREO ? 2 : 0) | (smp.uFlags & D.CHN_16BIT ? 4 : 0) : 0);
	f.u32(smp.nC5Speed || transposeToFrequency(smp.RelativeTone, smp.nFineTune));
	f.zeros(12);
	f.fieldZ(smp.name, 28);
	f.str(isAdlib ? 'SCRI' : 'SCRS');
	return f.bytes();
}

/**
 * Pattern channels are assigned to the channels of ST3. It has 16 PCM channels, whose order determines the order of evaluation
 * (all left ones, then all right ones), and nine AdLib channels.
 */
function channelTable(snd: SoundFile, channelType: Uint8Array): Uint8Array {
	const out = new Uint8Array(NUM_CHANNELS).fill(0xFF);
	let sampleChn = 0, adlibChn = 0;
	for(let chn = 0; chn < Math.min(NUM_CHANNELS, snd.GetNumChannels()); chn++) {
		out[chn] = sampleChn % 16;
		if(channelType[chn] & HAS_PCM) sampleChn++;
		else if(channelType[chn] & HAS_ADLIB) out[chn] = 16 + (adlibChn++ % 9);
		if(snd.ChnSettings[chn].dwFlags & D.CHN_MUTE) out[chn] |= 0x80;
	}
	return out;
}

/** Saves a module in the Scream Tracker 3 format. Only S3M features are kept. */
export function saveS3M(snd: SoundFile): Uint8Array {
	const f = new Writer();
	const order = snd.Order;
	const writeOrders = Math.min((Math.max(order.lengthTailTrimmed(), 2) + 1) & ~1, 256); // Must be even
	const writeSamples = clamp(snd.m_nInstruments || snd.m_nSamples, 1, 99);
	const writePatterns = Math.min(numPatterns(snd), 100);

	const flags = (snd.m_SongFlags & D.SONG_FASTVOLSLIDES ? 0x40 : 0)
		| (snd.m_nMaxPeriod < 20000 || snd.m_SongFlags & D.SONG_AMIGALIMITS ? 0x10 : 0)
		| (snd.m_SongFlags & D.SONG_S3MOLDVIBRATO ? 0x01 : 0);
	f.fieldZ(snd.m_songName, 28);
	f.u8(0x1A);
	f.u8(0x10);
	f.u16(0);
	f.u16(writeOrders);
	f.u16(writeSamples);
	f.u16(writePatterns);
	f.u16(flags);
	f.u16(0x5000 | ((SAVE_VERSION >> 16) & 0x0FFF));
	f.u16(2); // Unsigned samples
	f.str('SCRM');
	f.u8(Math.min(snd.m_nDefaultGlobalVolume >> 2, 64));
	f.u8(clamp(order.defaultSpeed, 1, 254));
	f.u8(clamp(Math.trunc(order.defaultTempo / D.TEMPO_FRACT), 33, 255));
	f.u8(clamp(snd.m_nSamplePreAmp, 16, 127) | 0x80);
	f.u8(16); // Ultra click removal
	f.u8(0xFC); // Has panning table
	f.u16(SAVE_VERSION & 0xFFFF);
	f.u32(Math.min(snd.m_fileHistory.reduce((sum, { openTime }) => sum + Math.trunc((openTime * 18.2) / 18.2), 0), 0xFFFFFFFF)); // Edit timer of Impulse Tracker
	f.u32(0);
	const channelTableOffset = f.tell();
	f.seek(HEADER_SIZE);
	f.write(orderBytes(order, writeOrders));

	// All parapointers omit the lowest 4 bits. Sample headers and patterns are restricted to the first megabyte
	// of the file, so the waveforms are written last.
	const samplePointers = f.tell();
	const sampleHeaderOffset = (samplePointers + (writeSamples + writePatterns) * 2 + 32 + 15) & ~15;
	for(let i = 0; i < writeSamples; i++) f.u16((sampleHeaderOffset + i * SAMPLE_HEADER_SIZE) / 16);
	const patternPointers = f.tell();
	f.zeros(writePatterns * 2);
	for(let chn = 0; chn < NUM_CHANNELS; chn++) {
		f.u8(chn < snd.GetNumChannels() ? (((snd.ChnSettings[chn].nPan * 15 + 128) >> 8) | 0x20) & 0xFF : 0x08);
	}
	f.write(new Uint8Array(sampleHeaderOffset - f.tell()).fill(FILLER));
	f.zeros(writeSamples * SAMPLE_HEADER_SIZE);

	const channelType = new Uint8Array(NUM_CHANNELS);
	const patternOffsets = new Array<number>(writePatterns).fill(0);
	for(let pat = 0; pat < writePatterns; pat++) {
		const pattern = snd.Patterns[pat];
		if(pattern && isEmptyPattern(pattern)) continue;
		if(f.tell() > 0xFFFF0) break; // Too much pattern data
		patternOffsets[pat] = f.tell() / 16;
		f.write(pattern ? packPattern(snd, pattern, channelType) : [NUM_ROWS + 2, ...new Array<number>(80 - 1).fill(0)]);
	}

	const sampleHeaders: Uint8Array[] = [];
	for(let i = 0; i < writeSamples; i++) {
		// The instruments are looked up with an offset of one.
		const ins = snd.m_nInstruments ? snd.Instruments[i] : null;
		const smpIndex = ins?.Keyboard.find(smp => smp > 0 && smp <= snd.m_nSamples) ?? i + 1;
		if(smpIndex > snd.m_nSamples) {
			sampleHeaders.push(new Uint8Array(SAMPLE_HEADER_SIZE));
			continue;
		}
		const smp = snd.Samples[smpIndex];
		const hasWaveform = !(smp.uFlags & D.CHN_ADLIB) && smp.HasSampleData();
		const tooLarge = hasWaveform && f.tell() > 0xFFFFFF0;
		sampleHeaders.push(sampleHeader(smp, hasWaveform && !tooLarge ? f.tell() : 0));
		if(tooLarge) break;
		if(!hasWaveform) continue;
		const written = writeSample(f, smp, { bits: smp.is16Bit ? 16 : 8, stereo: smp.numChannels === 2, encoding: 'unsigned' });
		if(written % 16) f.write(new Uint8Array(16 - (written % 16)).fill(FILLER));
	}

	f.seek(channelTableOffset);
	f.write(channelTable(snd, channelType));
	f.seek(patternPointers);
	for(const offset of patternOffsets) f.u16(offset);
	f.seek(sampleHeaderOffset);
	for(const header of sampleHeaders) f.write(header);
	return f.bytes();
}
