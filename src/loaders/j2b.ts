// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/load_j2b.cpp.
// RIFF AM(FF) is the native format of Galaxy Sound System; J2B is a compressed variant of it that is used in Jazz Jackrabbit 2.

import * as D from '../defs.ts';
import { inflate } from '../inflate.ts';
import { type InstrumentEnvelope, ModInstrument } from '../instrument.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { ModSample } from '../sample.ts';
import { clamp, FileReader, nullTerminated } from '../util.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const AUTO_VIBRATO: readonly number[] = [D.VIB_SINE, D.VIB_SQUARE, D.VIB_RAMP_UP, D.VIB_RAMP_DOWN, D.VIB_RANDOM];

const EFFECTS: readonly number[] = [
	D.CMD_ARPEGGIO, D.CMD_PORTAMENTOUP, D.CMD_PORTAMENTODOWN, D.CMD_TONEPORTAMENTO,
	D.CMD_VIBRATO, D.CMD_TONEPORTAVOL, D.CMD_VIBRATOVOL, D.CMD_TREMOLO,
	D.CMD_PANNING8, D.CMD_OFFSET, D.CMD_VOLUMESLIDE, D.CMD_POSITIONJUMP,
	D.CMD_VOLUME, D.CMD_PATTERNBREAK, D.CMD_MODCMDEX, D.CMD_TEMPO,
	D.CMD_GLOBALVOLUME, D.CMD_GLOBALVOLSLIDE, D.CMD_KEYOFF, D.CMD_SETENVPOSITION,
	D.CMD_CHANNELVOLUME, D.CMD_CHANNELVOLSLIDE, D.CMD_PANNINGSLIDE, D.CMD_RETRIG,
	D.CMD_TREMOR, D.CMD_XFINEPORTAUPDOWN,
];

interface Chunk {
	id: string;
	data: FileReader;
}

function readChunks(file: FileReader, alignment: number): Chunk[] {
	const chunks: Chunk[] = [];
	while(file.canRead(8)) {
		const id = file.str(4), length = file.u32();
		chunks.push({ id, data: file.chunk(length) });
		if(length % alignment !== 0) file.skip(1);
	}
	return chunks;
}

// Envelopes

/** Sets the flags and limits of an envelope and moves its points so that they are in order. */
function finishEnvelope(env: InstrumentEnvelope, flags: number, sustain: number, loopStart: number, loopEnd: number): void {
	const { nodes } = env;
	nodes.forEach((node, i) => {
		if(i === 0) node.tick = 0;
		else if(node.tick < nodes[i - 1].tick) node.tick = nodes[i - 1].tick + 1;
	});
	env.nSustainStart = env.nSustainEnd = sustain;
	env.nLoopStart = loopStart;
	env.nLoopEnd = loopEnd;
	env.setFlag(D.ENV_ENABLED, (flags & 0x01) !== 0);
	env.setFlag(D.ENV_SUSTAIN, (flags & 0x02) !== 0 && sustain <= nodes.length);
	env.setFlag(D.ENV_LOOP, (flags & 0x04) !== 0 && loopStart <= loopEnd && loopStart <= nodes.length);
}

/** Reads the volume and panning envelopes of the old format. */
function readAMFFEnvelopes(file: FileReader, ins: ModInstrument): void {
	// Interleaved envelope data... meh. Gotta split it up here and decode it separately.
	// Note: mod2j2b is BUGGY and always writes ($original_num_points & 0x0F) in the header, but just has room for 10 envelope points.
	// That means that long (>= 16 points) envelopes are cut off, and envelopes have to be trimmed to 10 points, even if the header claims that they are longer.
	// For XM files the number of points also appears to be off by one, but luckily there are no official J2Bs using envelopes anyway.
	const header = file.bytes(5); // Flags, number of points, sustain points, loop starts, loop ends
	[ins.VolEnv, ins.PanEnv].forEach((env, i) => {
		// High nibble = panning envelope, low nibble = volume envelope
		const [flags, numPoints, sustain, loopStart, loopEnd] = Array.from(header, v => (i ? v >> 4 : v & 0x0F));
		const points = Array.from({ length: 10 }, () => ({ tick: file.u16() >> 4, value: Math.min(file.u8(), 64) }));
		env.nodes = points.slice(0, numPoints);
		finishEnvelope(env, flags, sustain, loopStart, loopEnd);
	});
}

/** Reads an envelope of the new format and returns the fadeout, which is only needed for the volume envelope. */
function readAMEnvelope(file: FileReader, env: InstrumentEnvelope, scale: number, offset: number): number {
	const flags = file.u16();
	const numPoints = file.u8(); // Actually, it's num. points - 1, and 0xFF if there is no envelope
	const sustain = file.u8(), loopStart = file.u8(), loopEnd = file.u8();
	const points = Array.from({ length: 10 }, () => {
		const tick = file.u16() >> 4, value = file.i16() + offset;
		return { tick, value: clamp(Math.trunc((value + (scale >> 1)) / scale), 0, D.ENVELOPE_MAX) };
	});
	if(numPoints !== 0xFF && numPoints !== 0) {
		env.nodes = points.slice(0, numPoints + 1);
		finishEnvelope(env, flags, sustain, loopStart, loopEnd);
	}
	return file.u16();
}

// Samples

interface AutoVibrato {
	type: number;
	sweep: number;
	depth: number;
	rate: number;
}

const readAutoVibrato = (file: FileReader): AutoVibrato => ({ type: file.u8(), sweep: file.u16(), depth: file.u16(), rate: file.u16() });

/** Reads the fields that both sample headers have in common. */
function readSampleHeader(smp: ModSample, file: FileReader, flags: number, vibrato: AutoVibrato): void {
	smp.nLength = file.u32();
	smp.nLoopStart = file.u32();
	smp.nLoopEnd = file.u32();
	smp.nC5Speed = file.u32();
	smp.nVibType = AUTO_VIBRATO[vibrato.type] ?? smp.nVibType;
	smp.nVibSweep = vibrato.sweep & 0xFF;
	smp.nVibRate = (vibrato.rate >> 4) & 0xFF;
	smp.nVibDepth = (vibrato.depth >> 2) & 0xFF;
	// Convert XM-style vibrato sweep to IT
	if((smp.nVibRate | smp.nVibDepth) !== 0) smp.nVibSweep = 255 - smp.nVibSweep;
	// Some flags are still missing... what is e.g. 0x8000? 0x80 is set if the sample exists.
	smp.setFlag(D.CHN_16BIT, (flags & 0x04) !== 0);
	smp.setFlag(D.CHN_LOOP, (flags & 0x08) !== 0);
	smp.setFlag(D.CHN_PINGPONGLOOP, (flags & 0x10) !== 0);
	smp.setFlag(D.CHN_PANNING, (flags & 0x20) !== 0);
}

const readSampleData = (smp: ModSample, file: FileReader): void => readSample(smp, file, { bits: smp.is16Bit ? 16 : 8, stereo: false, encoding: 'signed' });

// Instruments

function addInstrument(snd: SoundFile, index: number): ModInstrument {
	while(snd.Instruments.length <= index) snd.Instruments.push(null);
	snd.m_nInstruments = Math.max(snd.m_nInstruments, index);
	return (snd.Instruments[index] = new ModInstrument());
}

/** Reads an instrument of the old format. This is a rather "flat" format compared to RIFF AM and has no nested RIFF chunks. */
function readAMFFInstrument(snd: SoundFile, file: FileReader): void {
	if(!file.canRead(225)) return;
	file.skip(1);
	const index = file.u8() + 1;
	if(index >= D.MAX_INSTRUMENTS) return;
	const ins = addInstrument(snd, index), baseSample = snd.m_nSamples + 1;
	ins.name = nullTerminated(file.str(28));
	const numSamples = file.u8();
	file.bytes(120).forEach((sample, i) => (ins.Keyboard[i] = sample + baseSample));
	const vibrato = readAutoVibrato(file);
	readAMFFEnvelopes(file, ins);
	ins.nFadeOut = file.u16() << 5;

	for(let i = 0; i < numSamples && snd.m_nSamples < D.MAX_SAMPLES - 1 && file.canRead(64); i++) {
		const h = file.struct(64);
		snd.setNumSamples(snd.m_nSamples + 1);
		if(!h.magic('SAMP')) continue;
		h.skip(4); // Header + sample size
		const smp = snd.Samples[snd.m_nSamples];
		smp.name = nullTerminated(h.str(28));
		smp.nPan = h.u8() * 4;
		smp.nVolume = h.u8() * 4;
		readSampleHeader(smp, h, h.u16(), vibrato);
		readSampleData(smp, file);
	}
}

/** Reads an instrument of the new format, which consists of nested RIFF chunks. */
function readAMInstrument(snd: SoundFile, file: FileReader): void {
	if(file.str(4) !== 'AI  ' || !file.canRead(8) || file.str(4) !== 'INST') return;
	file.skip(4);
	if(!file.canRead(326)) return;
	file.skip(5); // Header size, unknown
	const index = file.u8() + 1;
	if(index >= D.MAX_INSTRUMENTS) return;
	const ins = addInstrument(snd, index), baseSample = snd.m_nSamples + 1;
	ins.name = nullTerminated(file.str(32)).slice(0, 31);
	file.bytes(128).forEach((sample, i) => (ins.Keyboard[i] = sample + baseSample));
	const vibrato = readAutoVibrato(file);
	file.skip(7);
	ins.nFadeOut = readAMEnvelope(file, ins.VolEnv, Math.trunc(32767 / D.ENVELOPE_MAX), 0) << 5; // 0...32767
	readAMEnvelope(file, ins.PitchEnv, 8192 / D.ENVELOPE_MAX, 4096); // -4096...4096
	readAMEnvelope(file, ins.PanEnv, 65536 / D.ENVELOPE_MAX, 32768); // -32768...32767
	const numSamples = file.u16();
	if(numSamples === 0) ins.Keyboard.fill(0);

	// RIFF nesting ftw
	let samplesLeft = numSamples;
	for(const { id, data: chunk } of readChunks(file, 2)) {
		if(id !== 'RIFF' || chunk.str(4) !== 'AS  ' || snd.m_nSamples >= D.MAX_SAMPLES - 1) continue;
		// Don't read more samples than the instrument header claims to have.
		if(samplesLeft-- === 0) break;
		snd.setNumSamples(snd.m_nSamples + 1);
		// Aaand even more nested chunks! Great, innit?
		if(!chunk.canRead(8) || chunk.str(4) !== 'SAMP') break;
		const data = chunk.chunk(chunk.u32());
		if(!data.canRead(60)) break;
		const headerSize = data.u32(); // Apparently not including the size field itself
		const smp = snd.Samples[snd.m_nSamples];
		smp.name = nullTerminated(data.str(32)).slice(0, D.MAX_SAMPLENAME - 1);
		smp.nPan = Math.trunc((Math.min(data.u16(), 32767) * 256) / 32767);
		smp.nVolume = Math.trunc((Math.min(data.u16(), 32767) * 256) / 32767);
		const flags = data.u16();
		data.skip(2); // 0x0000 / 0x0080?
		readSampleHeader(smp, data, flags, vibrato);
		data.seek(headerSize + 4);
		readSampleData(smp, data);
	}
}

// Patterns

function convertEffect(m: ModCommand, command: number, param: number, hasVolume: boolean): void {
	if(command < EFFECTS.length) m.setEffect(EFFECTS[command], param);
	else m.command = D.CMD_NONE;

	switch(m.command) {
	case D.CMD_ARPEGGIO:
		if(m.param === 0) m.command = D.CMD_NONE;
		break;
	case D.CMD_VOLUME:
		if(m.volcmd === D.VOLCMD_NONE && !hasVolume) {
			m.setVolume(D.VOLCMD_VOLUME, Math.min(m.param, 64));
			m.command = D.CMD_NONE;
		}
		break;
	case D.CMD_TONEPORTAVOL:
	case D.CMD_VIBRATOVOL:
	case D.CMD_VOLUMESLIDE:
	case D.CMD_GLOBALVOLSLIDE:
	case D.CMD_PANNINGSLIDE:
		if(m.param & 0xF0) m.param &= 0xF0;
		break;
	case D.CMD_PANNING8:
		if(m.param <= 0x80) m.param = Math.min(m.param * 2, 255);
		else if(m.param === 0xA4) m.setEffect(D.CMD_S3MCMDEX, 0x91);
		break;
	case D.CMD_PATTERNBREAK:
		m.param = (m.param >> 4) * 10 + (m.param & 0x0F);
		break;
	case D.CMD_MODCMDEX:
		m.extendedMODtoS3MEffect();
		break;
	case D.CMD_TEMPO:
		if(m.param <= 0x1F) m.command = D.CMD_SPEED;
		break;
	case D.CMD_XFINEPORTAUPDOWN:
		if((m.param & 0xF0) === 0x10) m.command = D.CMD_PORTAMENTOUP;
		else if((m.param & 0xF0) === 0x20) m.command = D.CMD_PORTAMENTODOWN;
		m.param = (m.param & 0x0F) | 0xE0;
		break;
	}
}

function readPattern(snd: SoundFile, pat: number, file: FileReader, isAM: boolean): void {
	if(!file.canRead(1) || snd.isPattern(pat)) return;
	const pattern = snd.insertPattern(pat, file.u8() + 1), m = new ModCommand();
	for(let row = 0; row < pattern.numRows && file.canRead(1);) {
		const flags = file.u8();
		if(flags === 0) {
			row++;
			continue;
		}
		if(!(flags & 0xE0)) continue;
		const chn = Math.min(flags & 0x1F, pattern.numChannels - 1);
		pattern.get(row, chn, m);
		if(flags & 0x80) {
			const data = file.struct(2), param = data.u8();
			convertEffect(m, data.u8(), param, (flags & 0x20) !== 0);
		}
		if(flags & 0x40) {
			const data = file.struct(2);
			m.instr = data.u8();
			m.note = data.u8();
			if(m.note === 0x80) m.note = D.NOTE_KEYOFF;
			else if(m.note > 0x80) m.note = D.NOTE_FADE; // I guess the support for IT "note fade" notes was not intended in mod2j2b, but hey, it works! :-D
		}
		if(flags & 0x20) {
			const volume = file.u8();
			m.setVolume(D.VOLCMD_VOLUME, isAM ? Math.trunc((volume * 64) / 127) : volume);
		}
		pattern.set(row, chn, m);
	}
}

export function loadAM(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(12) || !file.magic('RIFF') || file.u32() < 81) return null;
	const format = file.str(4), isAM = format === 'AM  ';
	if(!isAM && format !== 'AMFF') return null;

	// RIFF AM has a padding byte so that all chunks have an even size.
	const chunks = readChunks(file, isAM ? 2 : 1);
	const getChunks = (id: string): FileReader[] => chunks.filter(c => c.id === id).map(c => c.data);
	// The main chunk is almost identical in both formats but uses different chunk IDs.
	const main = getChunks(isAM ? 'INIT' : 'MAIN')[0];
	if(!main?.canRead(73)) return null;
	const songName = main.str(64), flags = main.u8(), numChannels = main.u8(), speed = main.u8(), tempo = main.u8();
	main.skip(4); // 16x Amiga period limits, but we should ignore them - otherwise some high notes in Medivo.j2b won't sound correct.
	const globalVolume = main.u8();
	if(numChannels < 1 || !main.canRead(numChannels)) return null;

	const snd = create(D.MOD_TYPE_J2B, Math.min(numChannels, D.MAX_BASECHANNELS));
	snd.m_SongFlags = D.SONG_ITOLDEFFECTS | D.SONG_ITCOMPATGXX;
	snd.setSongFlag(D.SONG_LINEARSLIDES, !(flags & 0x01));
	snd.Order.setDefaultSpeed(speed);
	snd.Order.setDefaultTempoInt(tempo);
	snd.m_nDefaultGlobalVolume = globalVolume * 2;
	snd.formatType = 'j2b';
	snd.formatName = `Galaxy Sound System (${isAM ? 'new' : 'old'} version)`;
	snd.charset = 'cp437';
	snd.m_songName = nullTerminated(songName);

	// It seems like there's no way to differentiate between
	// Muted and Surround channels (they're all 0xA0) - might
	// be a limitation in mod2j2b.
	for(const chn of snd.ChnSettings) {
		const pan = main.u8();
		if(isAM ? pan > 128 : pan >= 128) chn.dwFlags = D.CHN_MUTE;
		else chn.nPan = isAM ? pan * 2 : Math.min(pan * 4, 256);
	}

	const orders = getChunks('ORDR')[0];
	if(orders) {
		const numOrders = (orders.u8() + 1) & 0xFF;
		if(orders.canRead(numOrders)) snd.Order.assignBytes(orders.bytes(numOrders), 0xFF, 0xFE);
	}

	let maxPattern = 0;
	for(const chunk of getChunks('PATT')) {
		const pat = chunk.u8();
		readPattern(snd, pat, chunk.chunk(chunk.u32()), isAM);
		maxPattern = Math.max(maxPattern, pat);
	}
	for(let pat = 0; pat < maxPattern; pat++) if(!snd.isPattern(pat)) snd.insertPattern(pat, 64);

	if(isAM) for(const chunk of getChunks('RIFF')) readAMInstrument(snd, chunk);
	else for(const chunk of getChunks('INST')) readAMFFInstrument(snd, chunk);
	return snd;
}

function crc32(data: Uint8Array): number {
	let crc = 0xFFFFFFFF;
	for(const byte of data) {
		crc ^= byte;
		for(let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xEDB88320 : 0);
	}
	return ~crc >>> 0;
}

export function loadJ2B(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(24) || !file.magic('MUSE')) return null;
	const magic = file.u32(); // 0xDEADBEAF (AM) or 0xDEADBABE (AMFF)
	if(magic !== 0xAFBEADDE && magic !== 0xBEBAADDE) return null;
	const fileLength = file.u32(), checksum = file.u32(), packedLength = file.u32(), unpackedLength = file.u32();
	if(packedLength === 0 || fileLength !== file.length || packedLength !== file.bytesLeft) return null;

	const packed = file.bytes(packedLength), unpacked = inflate(packed, unpackedLength);
	if(!unpacked || unpacked.data.length === 0 || unpacked.data.length !== unpackedLength) return null;
	// Files are unpacked in blocks of 1 KiB until all data has been written.
	// The end of the compressed stream must have been reached by then, and the checksum only covers the blocks up to that point.
	const { bytesRead, dataEnd } = unpacked, blockEnd = Math.ceil(dataEnd / 1024) * 1024;
	if(bytesRead > blockEnd || checksum !== crc32(packed.subarray(0, blockEnd))) return null;
	return loadAM(unpacked.data, create);
}
