// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of the writing parts of soundlib/Load_it.cpp and soundlib/ITTools.cpp.

import * as D from '../defs.ts';
import { type InstrumentEnvelope, ModInstrument } from '../instrument.ts';
import { saveMPTMProperties } from '../loaders/mptm.ts';
import { ModCommand, type Pattern } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import type { ModSample } from '../sample.ts';
import { type ModSpecifications, ModSpecs } from '../specifications.ts';
import { AutoVibratoXM2IT } from '../tables.ts';
import { clamp, muldivr } from '../util.ts';
import { s3mSaveCommand } from './commands.ts';
import { messageBytes, writeChannelNames, writeInstrumentExtensions, writeMixPlugins, writePatternNames, writeSongExtensions } from './extensions.ts';
import { writeSample } from './sample.ts';
import { isEmptyPattern, numPatterns, orderBytes, SAVE_VERSION, type SaveOptions, Writer } from './writer.ts';

const HEADER_CHANNELS = 64, INSTRUMENT_NOTES = 120, ENVELOPE_NODES = 25;
const SAMPLE_HEADER_SIZE = 80;
const PAN_DISABLED = 0xA0, PAN_SURROUND = 100, MUTED = 0x80;
const PATTERN_BREAK = 3;

/** First value and largest parameter of the commands in the volume column */
const VOLUME_COMMANDS: Readonly<Record<number, readonly [base: number, max: number]>> = {
	[D.VOLCMD_VOLUME]: [0, 64],
	[D.VOLCMD_PANNING]: [128, 64],
	[D.VOLCMD_VOLSLIDEUP]: [85, 9],
	[D.VOLCMD_VOLSLIDEDOWN]: [95, 9],
	[D.VOLCMD_FINEVOLUP]: [65, 9],
	[D.VOLCMD_FINEVOLDOWN]: [75, 9],
	[D.VOLCMD_VIBRATODEPTH]: [203, 9],
	[D.VOLCMD_VIBRATOSPEED]: [203, 0],
	[D.VOLCMD_TONEPORTAMENTO]: [193, 9],
	[D.VOLCMD_PORTADOWN]: [105, 9],
	[D.VOLCMD_PORTAUP]: [115, 9],
	[D.VOLCMD_OFFSET]: [223, 9],
};

function writeEnvelope(f: Writer, env: InstrumentEnvelope, isFilter: boolean, offset: number, defaultValue: number): void {
	const has = (flag: number): boolean => (env.dwFlags & flag) !== 0;
	f.u8((has(D.ENV_ENABLED) ? 1 : 0) | (has(D.ENV_LOOP) ? 2 : 0) | (has(D.ENV_SUSTAIN) ? 4 : 0) | (has(D.ENV_CARRY) ? 8 : 0) | (isFilter ? 0x80 : 0));
	// Impulse Tracker cannot edit envelopes without any nodes.
	const nodes = env.empty() ? [{ tick: 0, value: defaultValue }, { tick: 10, value: defaultValue }] : env.nodes.slice(0, ENVELOPE_NODES);
	f.write([nodes.length, env.nLoopStart, env.nLoopEnd, env.nSustainStart, env.nSustainEnd]);
	for(let i = 0; i < ENVELOPE_NODES; i++) {
		f.u8(nodes[i] ? nodes[i].value - offset : 0);
		f.u16(nodes[i]?.tick ?? 0);
	}
	f.u8(0);
}

export function writeInstrument(f: Writer, snd: SoundFile, ins: ModInstrument, compat: boolean): void {
	const keyboard = [...ins.Keyboard.subarray(0, INSTRUMENT_NOTES)].map(smp => (smp < D.MAX_SAMPLES ? smp : 0));
	const numSamples = new Set(keyboard.filter(smp => smp > 0 && smp <= snd.m_nSamples)).size;
	const bank = ins.wMidiBank - 1;
	f.str('IMPI');
	f.fieldZ(ins.filename, 13);
	f.u8(ins.nNNA);
	f.u8(ins.nDCT === D.DuplicateCheckType.Plugin && compat ? D.DuplicateCheckType.None : ins.nDCT);
	f.u8(ins.nDNA);
	f.u16(Math.min(ins.nFadeOut >> 5, 256));
	f.u8(ins.nPPS);
	f.u8(ins.nPPC);
	f.u8(Math.min(ins.nGlobalVol * 2, 128));
	f.u8(Math.min(ins.nPan >> 2, 64) | (ins.dwFlags & D.INS_SETPANNING ? 0 : 0x80));
	f.u8(Math.min(ins.nVolSwing, 100));
	f.u8(Math.min(ins.nPanSwing, 64));
	f.u16(0x5000 | (SAVE_VERSION >> 16));
	f.u8(numSamples);
	f.u8(0);
	f.fieldZ(ins.name, 26);
	f.u8(ins.nIFC);
	f.u8(ins.nIFR);
	// The MIDI channel is preferred over the plugin. XMPlay / BASS also use this representation of the latter.
	const hasPlugin = ins.nMidiChannel === 0 && ins.nMixPlug > 0 && ins.nMixPlug <= 127 && !compat;
	f.u8(hasPlugin ? ins.nMixPlug + 128 : ins.nMidiChannel);
	f.u8(ins.nMidiProgram ? ins.nMidiProgram - 1 : 0xFF);
	f.u8(bank >= 0 ? bank & 0x7F : 0xFF);
	f.u8(bank >= 0 ? (bank >> 7) & 0xFF : 0xFF);
	for(let i = 0; i < INSTRUMENT_NOTES; i++) {
		const note = ins.NoteMap[i] - D.NOTE_MIN;
		f.u8(note >= 0 && note < INSTRUMENT_NOTES ? note : i);
		f.u8(keyboard[i] & 0xFF);
	}
	writeEnvelope(f, ins.VolEnv, false, 0, 64);
	writeEnvelope(f, ins.PanEnv, false, 32, 32);
	writeEnvelope(f, ins.PitchEnv, (ins.PitchEnv.dwFlags & D.ENV_FILTER) !== 0, 32, 32);
	if(keyboard.some(smp => smp >= 256)) {
		// Extension for the upper bytes of the sample map
		f.str('XTPM');
		f.write(keyboard.map(smp => smp >> 8));
	} else {
		f.zeros(4);
	}
}

export function writeSampleHeader(f: Writer, snd: SoundFile, smp: ModSample, dataOffset: number, compression: number): void {
	const isAdlib = (smp.uFlags & D.CHN_ADLIB) !== 0;
	const hasWaveform = !isAdlib && smp.HasSampleData();
	const has = (flag: number): boolean => (smp.uFlags & flag) !== 0;
	const lengths = has(D.SMP_KEEPONDISK) && !isAdlib && !hasWaveform ? [0, 0, 0, 0, 0]
		: [isAdlib ? 12 : smp.nLength, smp.nLoopStart, smp.nLoopEnd, smp.nSustainStart, smp.nSustainEnd];
	const [length, loopStart, loopEnd, sustainStart, sustainEnd] = lengths;
	const vibRate = Math.min(smp.nVibRate, 64), vibDepth = Math.min(smp.nVibDepth, 32);
	let sweep = smp.nVibSweep;
	// Sweep is upside down in XM.
	if(vibRate | vibDepth && snd.m_nType === D.MOD_TYPE_XM) sweep = sweep ? Math.min(muldivr(smp.nVibDepth, 256, sweep), 255) : 255;
	f.str('IMPS');
	f.fieldZ(smp.filename, 13);
	f.u8(smp.nGlobalVol);
	f.u8(isAdlib ? 1 : !hasWaveform ? 0 : 1 | (smp.is16Bit ? 2 : 0) | (smp.numChannels === 2 ? 4 : 0) | (compression ? 8 : 0)
		| (has(D.CHN_LOOP) ? 0x10 : 0) | (has(D.CHN_SUSTAINLOOP) ? 0x20 : 0) | (has(D.CHN_PINGPONGLOOP) ? 0x40 : 0) | (has(D.CHN_PINGPONGSUSTAIN) ? 0x80 : 0));
	f.u8((smp.nVolume >> 2) & 0xFF);
	f.fieldZ(smp.name, 26);
	f.u8(isAdlib ? 0x40 : !hasWaveform ? 0 : 1 | (compression === 215 ? 4 : 0));
	f.u8((smp.nPan >> 2) & 0xFF | (has(D.CHN_PANNING) ? 0x80 : 0));
	f.u32(length);
	f.u32(loopStart);
	f.u32(loopEnd);
	f.u32(smp.nC5Speed || 8363);
	f.u32(sustainStart);
	f.u32(sustainEnd);
	f.u32(dataOffset);
	f.write([vibRate, vibDepth, sweep, AutoVibratoXM2IT[smp.nVibType & 7]]);
}

function writePattern(f: Writer, snd: SoundFile, pattern: Pattern, specs: ModSpecifications, compat: boolean): void {
	const writeRows = compat ? clamp(pattern.numRows, 32, 200) : Math.min(pattern.numRows, 0xFFFF);
	const readRows = Math.min(writeRows, pattern.numRows);
	const start = f.tell();
	f.u16(0);
	f.u16(writeRows);
	f.u32(0);

	const states = Array.from({ length: Math.min(specs.channelsMax, snd.GetNumChannels()) }, () => ({ note: -1, instr: -1, vol: -1, effect: -1, mask: 0xFF }));
	const m = new ModCommand();
	let size = 0;
	for(let row = 0; row < readRows; row++) {
		const out: number[] = [];
		let writePatternBreak = readRows < writeRows && row + 1 === readRows && !pattern.rowHasJump(row);
		states.forEach((state, chn) => {
			pattern.get(row, chn, m);
			let note = -1, vol = -1, command = 0, param = 0;
			if(m.note === D.NOTE_PC || m.note === D.NOTE_PCS) return; // Stored in the MPTM extensions
			if(m.note === D.NOTE_FADE) note = snd.m_nType === D.MOD_TYPE_MPT ? 0xFD : 0xF6;
			else if(m.note === D.NOTE_NOTECUT || m.note === D.NOTE_KEYOFF) note = m.note;
			else if(m.note >= D.NOTE_MIN && m.note < D.NOTE_MIN + INSTRUMENT_NOTES) note = m.note - D.NOTE_MIN;
			const volumeCommand = VOLUME_COMMANDS[m.volcmd];
			if(volumeCommand && !(compat && m.volcmd === D.VOLCMD_OFFSET)) vol = volumeCommand[0] + Math.min(m.vol, volumeCommand[1]);
			if(m.command === D.CMD_VOLUME && vol < 0) vol = Math.min(m.param, 64);
			else [command, param] = s3mSaveCommand(snd, m, true, compat);
			if(writePatternBreak && !command) {
				command = PATTERN_BREAK;
				writePatternBreak = false;
			}

			// Values that are the same as the last ones on this channel are not repeated.
			const effect = command * 256 + param;
			const mask = (note < 0 ? 0 : note === state.note ? 0x10 : 0x01) | (!m.instr ? 0 : m.instr === state.instr ? 0x20 : 0x02)
				| (vol < 0 ? 0 : vol === state.vol ? 0x40 : 0x04) | (!command ? 0 : effect === state.effect ? 0x80 : 0x08);
			if(!mask) return;
			if(mask !== state.mask) out.push((chn + 1) | 0x80, mask);
			else out.push(chn + 1);
			state.mask = mask;
			if(mask & 1) out.push(state.note = note);
			if(mask & 2) out.push(state.instr = m.instr);
			if(mask & 4) out.push(state.vol = vol);
			if(mask & 8) {
				out.push(command, param);
				state.effect = effect;
			}
		});
		out.push(0);
		if(size > 0xFFFF - out.length) break; // Size limit of the file format
		// If there is no free effect column for the pattern break, put it on the next row instead.
		if(writePatternBreak) out.push(0x81, 8, PATTERN_BREAK, 0);
		size += out.length;
		f.write(out);
	}
	f.zeros(writeRows - readRows);
	size += writeRows - readRows;
	const end = f.tell();
	f.seek(start);
	f.u16(size);
	f.seek(end);
}

/**
 * Saves a module in the Impulse Tracker format, or as MPTM if this is the type of the module.
 * This includes the extensions of OpenMPT unless `compat` is set.
 */
export function saveIT(snd: SoundFile, { compat = false, compress = false }: SaveOptions = {}): Uint8Array {
	const isMPTM = snd.m_nType === D.MOD_TYPE_MPT;
	const specs = isMPTM ? ModSpecs.mptm : compat ? ModSpecs.it : ModSpecs.itEx;
	const f = new Writer();
	const order = snd.Order, orderLength = order.lengthTailTrimmed();
	const patternCount = numPatterns(snd);
	// Impulse Tracker ignores the last order item unless there is a separator item after it, and it always saves at least two orders.
	let writeOrders = Math.max(Math.min(orderLength, specs.ordersMax) + 1, 2);
	if(isMPTM) writeOrders = patternCount > 0xFD ? Math.min(orderLength, 256) : orderLength;
	const writeInstruments = Math.min(snd.m_nInstruments, specs.instrumentsMax);
	const writeSamples = Math.min(snd.m_nSamples, specs.samplesMax);
	const writePatterns = Math.min(patternCount, specs.patternsMax);
	const instruments = snd.Instruments.slice(1, snd.m_nInstruments + 1);
	const usesFilterEnvelope = instruments.some(ins => ins && ins.PitchEnv.dwFlags & D.ENV_FILTER);
	const compatibleWith = isMPTM ? 0x888 : usesFilterEnvelope ? 0x216 : 0x214;
	const hasMacros = !snd.m_MidiCfg.isDefault();
	const message = messageBytes(snd);
	const messageLength = message ? Math.min(message.length + 1, 0xFFFF) : 0;
	const songFlag = (flag: number, value: number): number => (snd.m_SongFlags & flag ? value : 0);
	// There is only one Pitch Wheel Depth for the whole song.
	const pitchWheelDepth = Math.abs(instruments.find(ins => ins && ins.midiPWD !== 0)?.midiPWD ?? 0);

	f.str('IMPM');
	f.fieldZ(snd.m_songName, 26);
	f.u8(Math.min(snd.m_nDefaultRowsPerBeat, 255));
	f.u8(Math.min(snd.m_nDefaultRowsPerMeasure, 255));
	f.u16(writeOrders);
	f.u16(writeInstruments);
	f.u16(writeSamples);
	f.u16(writePatterns);
	f.u16(isMPTM ? 0x891 : 0x5000 | ((SAVE_VERSION >> 16) & 0x0FFF));
	f.u16(compatibleWith);
	f.u16(0x01 | 0x40 | (snd.m_nInstruments ? 0x04 : 0) | songFlag(D.SONG_LINEARSLIDES, 0x08) | songFlag(D.SONG_ITOLDEFFECTS, 0x10)
		| songFlag(D.SONG_ITCOMPATGXX, 0x20) | (hasMacros ? 0x80 : 0) | (compat ? 0 : songFlag(D.SONG_EXFILTERRANGE, 0x1000)));
	f.u16(0x02 | 0x04 | (message ? 0x01 : 0) | (hasMacros ? 0x08 : 0)); // Edit history and pattern highlights are always embedded
	f.u8(snd.m_nDefaultGlobalVolume >> 1);
	f.u8(Math.min(snd.m_nSamplePreAmp, 128));
	f.u8(Math.min(order.defaultSpeed, 255));
	f.u8(Math.min(Math.trunc(order.defaultTempo / D.TEMPO_FRACT), 255));
	f.u8(128); // Pan separation
	f.u8(pitchWheelDepth);
	f.u16(messageLength);
	const messagePointer = f.tell();
	f.u32(0);
	if(isMPTM) f.u32(0);
	else if(compat) f.u32(SAVE_VERSION & 0xFFFF);
	else f.str('OMPT');
	const headerChannels = snd.ChnSettings.slice(0, HEADER_CHANNELS);
	const channelPan = new Uint8Array(HEADER_CHANNELS).fill(PAN_DISABLED), channelVolume = new Uint8Array(HEADER_CHANNELS).fill(64);
	headerChannels.forEach((chn, i) => {
		channelPan[i] = (chn.dwFlags & D.CHN_SURROUND ? PAN_SURROUND : chn.nPan >> 2) | (chn.dwFlags & D.CHN_MUTE ? MUTED : 0);
		channelVolume[i] = chn.nVolume;
	});
	f.write(channelPan);
	f.write(channelVolume);
	f.write(orderBytes(order, writeOrders));

	const pointerPosition = f.tell();
	const pointers = new Array<number>(writeInstruments + writeSamples + writePatterns).fill(0);
	f.zeros(pointers.length * 4);
	const history = snd.m_fileHistory.slice(-0xFFFF);
	f.u16(history.length);
	for(const { fatDate, fatTime, openTime } of history) {
		f.u16(fatDate);
		f.u16(fatTime);
		f.u32(openTime);
	}
	if(hasMacros) f.write(snd.m_MidiCfg.serialize());
	if(!compat) {
		writePatternNames(f, snd);
		writeChannelNames(f, snd);
		writeMixPlugins(f, snd);
	}
	const messagePosition = f.tell();
	if(message) f.field(message, messageLength);

	const defaultInstrument = new ModInstrument();
	for(let i = 0; i < writeInstruments; i++) {
		pointers[i] = f.tell();
		writeInstrument(f, snd, instruments[i] ?? defaultInstrument, compat);
	}
	// The sample headers are completed when the positions of the waveforms are known.
	const sampleHeaders = f.tell();
	for(let i = 0; i < writeSamples; i++) pointers[writeInstruments + i] = sampleHeaders + i * SAMPLE_HEADER_SIZE;
	f.zeros(writeSamples * SAMPLE_HEADER_SIZE);

	for(let i = 0; i < writePatterns; i++) {
		const pattern = snd.Patterns[i];
		if(!pattern || (pattern.numRows === 64 && isEmptyPattern(pattern))) continue;
		pointers[writeInstruments + writeSamples + i] = f.tell();
		writePattern(f, snd, pattern, specs, compat);
	}

	for(let i = 0; i < writeSamples; i++) {
		const smp = snd.Samples[i + 1];
		const position = f.tell();
		// Many players only consider the IT 2.15 compression flag if the header version also indicates it.
		const compression = !compress ? 0 : compatibleWith >= 0x215 ? 215 : 214;
		f.seek(sampleHeaders + i * SAMPLE_HEADER_SIZE);
		writeSampleHeader(f, snd, smp, position, compression);
		f.seek(position);
		writeSample(f, smp, {
			bits: smp.is16Bit ? 16 : 8, stereo: smp.numChannels === 2, encoding: compression === 215 ? 'it215' : compression ? 'it214' : 'signed',
		});
	}
	if(!compat) {
		if(snd.m_nInstruments) writeInstrumentExtensions(f, snd, snd.m_nType);
		writeSongExtensions(f, snd);
	}

	const end = f.tell();
	if(message) {
		f.seek(messagePointer);
		f.u32(messagePosition);
	}
	f.seek(pointerPosition);
	for(const pointer of pointers) f.u32(pointer);
	f.seek(end);
	if(isMPTM) {
		f.write(saveMPTMProperties(snd));
		f.u32(end);
	}
	return f.bytes();
}
/** Saves a module in the Impulse Tracker format without any extensions of OpenMPT. */
export const saveCompatIT = (snd: SoundFile): Uint8Array => saveIT(snd, { compat: true });
/** Saves a module in the native format of OpenMPT. The type of the module must be MPTM. */
export const saveMPTM = (snd: SoundFile, options: SaveOptions = {}): Uint8Array => saveIT(snd, { ...options, compat: false });
