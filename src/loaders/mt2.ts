// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_mt2.cpp (MadTracker 2).
// The plugins of the module are not loaded.

import { decodeText } from '../charset.ts';
import * as D from '../defs.ts';
import { ModInstrument } from '../instrument.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { ModSample } from '../sample.ts';
import { clamp, FileReader, muldivr, nullTerminated, roundHalfAway, spacePadded } from '../util.ts';
import { readMessage } from './extensions.ts';
import { convertModCommand } from './modtools.ts';
import { convertS3MCommand } from './s3m.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

// Header flags
const PACKED_PATTERNS = 0x01, AUTOMATION = 0x02, DRUMS_AUTOMATION = 0x08, MASTER_AUTOMATION = 0x10;

const DRUMS_DATA_SIZE = 274, INSTRUMENT_SIZE = 106, ENVELOPE_SIZE = 72;
const NUM_DRUM_CHANNELS = 8;

interface Drums {
	/** Instruments that play the samples of the drum channels */
	map: number[];
	samples: number[];
}

/** Converts a pattern cell. Returns true if it contains a tempo or speed command of FastTracker or Impulse Tracker. */
function convertCommand(m: ModCommand, note: number, instr: number, vol: number, pan: number, effect: number, param1: number, param2: number): boolean {
	let hasLegacyTempo = false;
	m.clear();
	if(note) m.note = note > 96 ? D.NOTE_KEYOFF : note + D.NOTE_MIN + 11;
	m.instr = instr;
	// Volume Column
	if(vol >= 0x10 && vol <= 0x90) m.setVolume(D.VOLCMD_VOLUME, (vol - 0x10) >> 1);
	else if(vol >= 0xA0 && vol <= 0xAF) m.setVolume(D.VOLCMD_VOLSLIDEDOWN, vol & 0x0F);
	else if(vol >= 0xB0 && vol <= 0xBF) m.setVolume(D.VOLCMD_VOLSLIDEUP, vol & 0x0F);
	else if(vol >= 0xC0 && vol <= 0xCF) m.setVolume(D.VOLCMD_FINEVOLDOWN, vol & 0x0F);
	else if(vol >= 0xD0 && vol <= 0xDF) m.setVolume(D.VOLCMD_FINEVOLUP, vol & 0x0F);

	if(effect || param1 || param2) {
		const highParam = Math.min((param2 << 4) | (param1 >> 4), 255);
		switch(effect) {
		case 0x00: // FastTracker effect
			convertModCommand(m, param2, param1);
			if(param2 === 0x0F) hasLegacyTempo = true;
			break;
		case 0x01: // Portamento up (on every tick)
			m.setEffect(D.CMD_PORTAMENTOUP, highParam);
			break;
		case 0x02: // Portamento down (on every tick)
			m.setEffect(D.CMD_PORTAMENTODOWN, highParam);
			break;
		case 0x03: // Tone Portamento (on every tick)
			m.setEffect(D.CMD_TONEPORTAMENTO, highParam);
			break;
		case 0x04: // Vibrato
			m.setEffect(D.CMD_VIBRATO, (param2 & 0xF0) | (param1 >> 4));
			break;
		case 0x08: // Panning + Polarity (we can only import panning for now)
			if(param1) m.setEffect(D.CMD_PANNING8, param1);
			else if(param2 === 1 || param2 === 2) m.setEffect(D.CMD_S3MCMDEX, 0x91); // Invert left or right channel
			break;
		case 0x0C: // Set volume (0x80 = 100%)
			m.setEffect(D.CMD_VOLUME, param2 >> 1);
			break;
		case 0x0F: // Set tempo, LPB and ticks (we can only import tempo for now)
			if(param2 !== 0) m.setEffect(D.CMD_TEMPO, param2);
			else m.setEffect(D.CMD_SPEED, param1 & 0x0F);
			break;
		case 0x10: // Impulse Tracker effect
			convertS3MCommand(m, param2, param1, true);
			if(m.command === D.CMD_TEMPO || m.command === D.CMD_SPEED) hasLegacyTempo = true;
			break;
		case 0x1D: // Gapper (like IT Tremor with old FX, i.e. 1D 00 XY = ontime X + 1 ticks, offtime Y + 1 ticks)
			m.setEffect(D.CMD_TREMOR, param1);
			break;
		case 0x20: // Cutoff + Resonance (we can only import cutoff for now)
			m.setEffect(D.CMD_MIDI, param2 >> 1);
			break;
		case 0x22: // Cutoff + Resonance + Attack + Decay (we can only import cutoff for now)
			m.setEffect(D.CMD_MIDI, (param2 & 0xF0) >> 1);
			break;
		case 0x24: // Reverse
			m.setEffect(D.CMD_S3MCMDEX, 0x9F);
			break;
		case 0x80: // Track volume
			m.setEffect(D.CMD_CHANNELVOLUME, param2 >> 2);
			break;
		case 0x9D: // Offset + delay
			m.setVolume(D.VOLCMD_OFFSET, param2 >> 3);
			m.setEffect(D.CMD_S3MCMDEX, 0xD0 | Math.min(param1, 0x0F));
			break;
		}
	}

	if(pan) {
		if(m.command === D.CMD_NONE) m.setEffect(D.CMD_PANNING8, pan);
		else if(m.volcmd === D.VOLCMD_NONE) m.setVolume(D.VOLCMD_PANNING, pan >> 2);
	}
	return hasLegacyTempo;
}

/** Reads all patterns. Returns true if they contain a tempo or speed command of FastTracker or Impulse Tracker. */
function readPatterns(snd: SoundFile, file: FileReader, numPatterns: number, numChannels: number, isPacked: boolean): boolean {
	let hasLegacyTempo = false;
	const m = new ModCommand();
	for(let pat = 0; pat < numPatterns; pat++) {
		const numRows = Math.min(file.u16(), D.MAX_PATTERN_ROWS);
		const chunk = file.chunk(((file.u32() + 1) & ~1) >>> 0);
		if(!numRows) continue;
		const pattern = snd.insertPattern(pat, numRows);
		if(!isPacked) {
			for(let row = 0; row < numRows; row++) {
				for(let chn = 0; chn < numChannels; chn++) {
					const c = chunk.struct(7);
					if(convertCommand(m, c.u8(), c.u8(), c.u8(), c.u8(), c.u8(), c.u8(), c.u8())) hasLegacyTempo = true;
					pattern.set(row, chn, m);
				}
			}
			continue;
		}
		for(let row = 0, chn = 0; chn < numChannels && chunk.canRead(1);) {
			let info = chunk.u8(), repeatCount = 0;
			if(info === 0xFF) {
				repeatCount = chunk.u8();
				info = chunk.u8();
			}
			if(info & 0x7F) {
				const read = (flag: number): number => (info & flag ? chunk.u8() : 0);
				if(convertCommand(m, read(0x01), read(0x02), read(0x04), read(0x08), read(0x10), read(0x20), read(0x40))) hasLegacyTempo = true;
				for(let r = row; r < Math.min(row + repeatCount + 1, numRows); r++) pattern.set(r, chn, m);
			}
			row += repeatCount + 1;
			while(row >= numRows) {
				row -= numRows;
				chn++;
			}
		}
	}
	return hasLegacyTempo;
}

/** Reads optional information and returns the number of plugins. */
function readExtraData(snd: SoundFile, file: FileReader, numPatterns: number, hasLegacyTempo: boolean): number {
	const order = snd.Order;
	let numPlugins = 0;
	while(file.canRead(8)) {
		const id = file.str(4), chunk = file.chunk(file.u32());
		switch(id) {
		case 'BPM+':
			if(!hasLegacyTempo) {
				snd.m_nTempoMode = D.TempoMode.Modern;
				const samplesPerTick = chunk.canRead(8) ? chunk.f64() : 0;
				if(samplesPerTick > 0.00000001) order.setDefaultTempo(modernTempo(snd, samplesPerTick));
			}
			break;

		case 'TRKS':
			// 131072 is 0dB... I think (that's how MTIOModule_MT2.cpp reads)
			// Dirty workaround for modules that use track automation for a fade-in at the song start (e.g. Rock.mt2)
			snd.m_nSamplePreAmp = chunk.u16() >> 8 || 48;
			snd.m_nVSTiVolume = snd.m_nSamplePreAmp >> 1;
			for(const chn of snd.ChnSettings) {
				if(chunk.canRead(1030)) chn.nVolume = chunk.struct(1030).u16() >> 10; // 32768 is 0dB
			}
			break;

		case 'TRKL':
			for(const chn of snd.ChnSettings) {
				if(chunk.canRead(1)) chn.szName = spacePadded(chunk.cstr()).slice(0, D.MAX_CHANNELNAME - 1);
			}
			break;

		case 'PATN':
			for(let i = 0; i < numPatterns && chunk.canRead(1); i++) {
				const name = chunk.cstr(), pattern = snd.Patterns[i];
				if(pattern) pattern.name = name;
			}
			break;

		case 'MSG\0':
			chunk.skip(1); // Show message on startup
			snd.m_songMessage = readMessage(chunk, chunk.bytesLeft, 'crlf');
			break;

		case 'SUM\0': {
			chunk.struct(6); // Summary mask
			const artist = chunk.cstr();
			if(artist !== 'Unregistered') snd.m_songArtist = decodeText(artist, 'windows-1252');
			break;
		}

		case 'VST2':
			if(!numPlugins) numPlugins = chunk.u32();
			break;
		}
	}
	return numPlugins;
}

const modernTempo = (snd: SoundFile, samplesPerTick: number): number =>
	roundHalfAway((44100.0 * 60.0 / (snd.Order.defaultSpeed * snd.m_nDefaultRowsPerBeat * samplesPerTick)) * D.TEMPO_FRACT);

/** Reads the drum patterns and merges them into the regular patterns. */
function readDrums(snd: SoundFile, file: FileReader, data: FileReader, numPatterns: number): Drums {
	const h = data.struct(DRUMS_DATA_SIZE), numDrumPatterns = h.u16(), samples = h.array(NUM_DRUM_CHANNELS, 'u16'), drumOrder = h.bytes(256);

	// Allocate some instruments to handle the drum samples
	const map = samples.map((sample, i) => {
		const index = snd.m_nInstruments + 1;
		if(index >= D.MAX_INSTRUMENTS) return 0;
		const ins = (snd.Instruments[index] = new ModInstrument(sample + 1));
		ins.name = `Drum #${i + 1}`;
		return (snd.m_nInstruments = index);
	});

	// Get all the drum pattern chunks
	const chunks: FileReader[] = [];
	for(let pat = 0; pat < numDrumPatterns; pat++) chunks.push(file.chunk(file.u16() * 32));

	const { orders } = snd.Order, mapping = new Map<number, number>(), firstChannel = snd.GetNumChannels() - NUM_DRUM_CHANNELS;
	const m = new ModCommand();
	orders.forEach((pat, ord) => {
		if(drumOrder[ord] >= numDrumPatterns || pat >= numPatterns) return;
		// Figure out where to write this drum pattern
		let writePat = pat;
		const known = mapping.get(pat);
		if(known === undefined) {
			mapping.set(pat, drumOrder[ord]);
		} else if(known !== drumOrder[ord] && snd.isPattern(pat)) {
			// Damn, this pattern has previously used a different drum pattern. Duplicate it...
			const source = snd.Patterns[pat]!;
			writePat = orders[ord] = snd.insertAnyPattern(source.numRows);
			const copy = snd.Patterns[writePat]!;
			copy.name = source.name;
			source.forEach((cell, row, chn) => copy.set(row, chn, cell));
		}
		const pattern = snd.Patterns[writePat];
		if(!pattern) return;

		const chunk = chunks[drumOrder[ord]], numRows = chunk.length >> 5;
		chunk.seek(0);
		for(let row = 0; row < pattern.numRows; row++) {
			for(let chn = 0; chn < NUM_DRUM_CHANNELS; chn++) {
				m.clear();
				if(row < numRows) {
					const flags = chunk.u8(), volume = chunk.u8();
					chunk.skip(2);
					if(flags & 0x80) {
						m.note = D.NOTE_MIDDLEC;
						m.instr = map[chn];
						if(flags & 0x1F) m.setEffect(D.CMD_S3MCMDEX, 0xD0 | Math.min(flags & 0x1F, 0x0F));
						// Volume is 0...255, but 128 is equivalent to v64 - we compensate this by halving the global volume of all non-drum instruments
						m.setVolume(D.VOLCMD_VOLUME, (volume + 3) >> 2);
					}
				}
				pattern.set(row, firstChannel + chn, m);
			}
		}
	});
	return { map, samples };
}

/** Skips the automation envelopes. */
function skipAutomation(file: FileReader, version: number, numEnvelopes: number): void {
	for(let env = 0; env < numEnvelopes && file.canRead(4); env++) {
		let flags = 0;
		if(version >= 0x203) {
			flags = file.u32();
			file.u32(); // Track effect ID
		} else {
			flags = file.u16();
			file.u16();
		}
		for(; flags !== 0; flags >>>= 1) if(flags & 1) file.skip(4 + 4 * 64);
	}
}

function frequencyToCutoff(frequency: number): number {
	return roundHalfAway(clamp((Math.log(frequency) - 4.8737671609324025) * (20.0 / Math.LN2), 0, 127));
}

function readInstrument(ins: ModInstrument, file: FileReader, version: number): void {
	const h = file.struct(INSTRUMENT_SIZE);
	h.skip(2 + 96 + 4); // Number of samples, group map and vibrato are evaluated after reading the sample headers.
	ins.nFadeOut = h.u16();
	const nna = h.u16();
	const flags = version >= 0x0201 ? file.u16() : 0;
	const envMask = version >= 0x0202 ? file.u32() : 0x03; // Volume and panning
	ins.nNNA = [D.NewNoteAction.NoteCut, D.NewNoteAction.Continue, D.NewNoteAction.NoteOff, D.NewNoteAction.NoteFade][nna & 3];
	ins.nDCT = [D.DuplicateCheckType.None, D.DuplicateCheckType.Note, D.DuplicateCheckType.Sample, D.DuplicateCheckType.Instrument][(nna >> 8) & 3];
	// The second one is actually continue, but IT doesn't have that
	ins.nDNA = [D.DuplicateNoteAction.NoteCut, D.DuplicateNoteAction.NoteFade, D.DuplicateNoteAction.NoteOff, D.DuplicateNoteAction.NoteFade][(nna >> 12) & 3];

	// Volume, panning, pitch and filter envelope
	[ins.VolEnv, ins.PanEnv, ins.PitchEnv, ins.PitchEnv].forEach((env, i) => {
		if(!(envMask & (1 << i))) return;
		const e = file.struct(ENVELOPE_SIZE), envFlags = e.u8(), numPoints = Math.min(e.u8(), 16);
		env.setFlag(D.ENV_FILTER, i === 3 && (envFlags & 1) !== 0);
		env.setFlag(D.ENV_ENABLED, (envFlags & 1) !== 0);
		env.setFlag(D.ENV_SUSTAIN, (envFlags & 2) !== 0);
		env.setFlag(D.ENV_LOOP, (envFlags & 4) !== 0);
		env.nSustainStart = env.nSustainEnd = e.u8();
		env.nLoopStart = e.u8();
		env.nLoopEnd = e.u8();
		e.skip(3);
		env.nodes = Array.from({ length: numPoints }, () => ({ tick: e.u16(), value: Math.min(e.u16(), 64) }));
	});
	if(!(ins.VolEnv.dwFlags & D.ENV_ENABLED) && ins.nNNA !== D.NewNoteAction.NoteFade) ins.nFadeOut = 0x7FFF;

	ins.nIFC = 0x80 | 0x7F;
	ins.nIFR = 0x80;
	if(!flags) return;
	// Note: The order of these fields differs a bit in MTIOModule_MT2.cpp - maybe just typos, I'm not sure.
	// This follows the save format of MadTracker 2.6.1.
	const synth = file.struct(32);
	synth.skip(1); // Synth ID
	const effectID = synth.u8(); // 0 = Lowpass filter, 1 = Highpass filter
	const cutoff = synth.u16(), resonance = synth.u8(); // 100...11000 Hz, 0...128
	synth.skip(2); // Attack, decay
	const midiChannel = synth.u8();
	const device = synth.i8(); // VST slot (positive) or MIDI device (negative)
	synth.skip(3); // Unknown (missing in MTIOModule_MT2.cpp), volume, finetune
	const transpose = synth.i8(); // -48...48
	synth.skip(2);
	const midiProgram = synth.u8();
	if(flags & 2) {
		ins.nIFC = 0x80 | frequencyToCutoff(cutoff);
		ins.nIFR = 0x80 | Math.min(resonance, 0x7F);
	}
	ins.filterMode = effectID === 1 ? D.FilterMode.HighPass : D.FilterMode.LowPass;
	if(flags & 4) {
		// VSTi / MIDI synth enabled
		ins.nMidiChannel = (midiChannel + 1) & 0xFF;
		ins.nMixPlug = (device + 1) & 0xFF;
		if(device < 0) ins.nMidiProgram = (midiProgram + 1) & 0xFF; // MT2 only seems to use this for MIDI devices, not VSTis!
		if(transpose) for(let i = 0; i < 128; i++) ins.NoteMap[i] = clamp(D.NOTE_MIN + i + transpose, D.NOTE_MIN, D.NOTE_MAX);
		// Instruments with plugin assignments never play samples at the same time!
		ins.Keyboard.fill(0);
	}
}

/** Reads a sample header and returns its flags. */
function readSampleHeader(h: FileReader, smp: ModSample): number {
	smp.setDefaultCuePoints();
	smp.nLength = h.u32();
	smp.nC5Speed = h.u32();
	const depth = h.u8(), channels = h.u8(), flags = h.u8(), loopType = h.u8();
	smp.setFlag(D.CHN_16BIT, depth > 1);
	smp.setFlag(D.CHN_STEREO, channels > 1);
	smp.nLength >>>= (depth > 1 ? 1 : 0) + (channels > 1 ? 1 : 0);
	smp.setFlag(D.CHN_LOOP, loopType === 1 || loopType === 2);
	smp.setFlag(D.CHN_PINGPONGLOOP, loopType === 2);
	smp.nLoopStart = h.u32();
	smp.nLoopEnd = h.u32();
	smp.nVolume = h.u16() >> 7;
	const panning = h.i8();
	if(panning === -128) smp.setFlag(D.CHN_SURROUND);
	else smp.nPan = panning + 128;
	smp.setFlag(D.CHN_PANNING);
	smp.RelativeTone = h.i8();
	if(flags & 5) smp.setFlag(D.SMP_KEEPONDISK); // External sample
	return flags;
}

/** Reads the sample assignment of an instrument. */
function readGroups(snd: SoundFile, file: FileReader, chunk: FileReader, ins: ModInstrument | null, sampleFlags: readonly number[]): void {
	chunk.seek(0);
	const h = chunk.struct(INSTRUMENT_SIZE), numGroups = h.u16(), groupMap = h.bytes(96);
	const vibType = h.u8(), vibSweep = h.u8(), vibDepth = h.u8(), vibRate = h.u8();
	const groups = file.struct(numGroups * 8).data;
	// Instruments with plugin assignments never play samples at the same time!
	if(!ins || ins.nMixPlug !== 0) return;
	ins.nGlobalVol = 32; // Compensate for extended dynamic range of drum instruments
	ins.Keyboard.fill(0);
	groupMap.forEach((group, i) => {
		if(group >= numGroups) return;
		const note = i + 11 + D.NOTE_MIN, sample = groups[group * 8] + 1;
		ins.Keyboard[note] = sample;
		if(sample > snd.m_nSamples) return;
		const smp = snd.Samples[sample], flags = sampleFlags[sample - 1];
		smp.nVibType = vibType & 3; // In fact, MT2 only implements sine vibrato
		smp.nVibSweep = vibSweep;
		smp.nVibDepth = vibDepth;
		smp.nVibRate = vibRate;
		smp.nGlobalVol = groups[group * 8 + 1] * 2;
		smp.nFineTune = (groups[group * 8 + 2] << 24) >> 24;
		if(flags & 8) ins.resampling = D.SRCMODE_NEAREST;
		// The sample is synchronized to the beat.
		// The synchronization part is not supported, but synchronized samples also always play at the same pitch as C-5, which we CAN do!
		if(flags & 2) ins.NoteMap[note] = D.NOTE_MIDDLEC;
	});
}

export function loadMT2(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(126 + 256) || !file.magic('MT20')) return null;
	file.skip(4); // User ID
	const version = file.u16(), trackerName = file.str(32), songName = file.str(64);
	const numOrders = file.u16(), restartPos = file.u16(), numPatterns = file.u16(), numChannels = file.u16(), samplesPerTick = file.u16();
	const ticksPerLine = file.u8(), linesPerBeat = file.u8(), flags = file.u32(), numInstruments = file.u16(), numSamples = file.u16();
	if(version < 0x200 || version >= 0x300 || numChannels < 1 || numChannels > 64 || numOrders > 256
		|| numInstruments >= D.MAX_INSTRUMENTS || numSamples >= D.MAX_SAMPLES) return null;

	const orders = file.bytes(256);
	// This value is supposed to be the size of the drums data, but in old MT2.0 files it's 8 bytes too small.
	// MadTracker itself unconditionally reads 274 bytes here if the value is != 0, so we do the same.
	const hasDrums = file.u16() !== 0;
	const drumData = file.chunk(hasDrums ? DRUMS_DATA_SIZE : 0), extraData = file.chunk(file.u32());

	const snd = create(D.MOD_TYPE_MT2, numChannels + (hasDrums ? NUM_DRUM_CHANNELS : 0));
	const order = snd.Order;
	snd.formatType = 'mt2';
	snd.formatName = `MadTracker ${version >> 8}.${(version & 0xFF).toString(16).padStart(2, '0')}`;
	snd.trackerName = decodeText(nullTerminated(trackerName), 'windows-1252');
	snd.charset = 'windows-1252';
	snd.m_songName = nullTerminated(songName);
	order.setDefaultSpeed(clamp(ticksPerLine, 1, 31));
	snd.m_SongFlags = D.SONG_LINEARSLIDES | D.SONG_ITCOMPATGXX | D.SONG_EXFILTERRANGE;
	snd.m_nInstruments = numInstruments;
	for(let i = 1; i <= numInstruments; i++) snd.Instruments[i] = null;
	snd.setNumSamples(numSamples);
	snd.m_nDefaultRowsPerBeat = clamp(linesPerBeat, 1, 32);
	snd.m_nDefaultRowsPerMeasure = snd.m_nDefaultRowsPerBeat * 4;
	snd.m_nVSTiVolume = 48;
	snd.m_nSamplePreAmp = 48 * 2; // Double pre-amp because we will halve the volume of all non-drum instruments, because the volume of drum samples can exceed that of normal samples
	order.assignBytes(orders.subarray(0, numOrders));
	order.restartPos = restartPos;

	const hasLegacyTempo = readPatterns(snd, file, numPatterns, numChannels, (flags & PACKED_PATTERNS) !== 0);
	if(samplesPerTick > 1 && samplesPerTick < 5000) {
		order.setDefaultTempo(hasLegacyTempo ? muldivr(110250, D.TEMPO_FRACT, samplesPerTick) : modernTempo(snd, samplesPerTick));
		snd.m_nTempoMode = hasLegacyTempo ? D.TempoMode.Classic : D.TempoMode.Modern;
	}
	const numPlugins = readExtraData(snd, extraData, numPatterns, hasLegacyTempo);
	const drums = hasDrums ? readDrums(snd, file, drumData, numPatterns) : null;

	if(flags & AUTOMATION) {
		const numEnvelopes = (flags & DRUMS_AUTOMATION ? snd.GetNumChannels() : numChannels)
			+ (version >= 0x0250 ? numPlugins : 0) + (flags & MASTER_AUTOMATION ? 1 : 0);
		for(let pat = 0; pat < numPatterns; pat++) skipAutomation(file, version, numEnvelopes >>> 0);
	}

	const instrChunks: FileReader[] = [];
	for(let i = 0; i < 255; i++) {
		const name = file.struct(32).str(32);
		let length = file.u32();
		if(length === 32) length += 108 + ENVELOPE_SIZE * 4;
		if(version > 0x0201 && length) length = (length + 4) >>> 0;
		const chunk = file.chunk(length);
		instrChunks.push(chunk);
		if(i >= numInstruments) continue;
		// Default sample assignment if there is no data chunk? Fixes e.g. instrument 33 in Destiny - Dream Alone.mt2
		const ins = (snd.Instruments[i + 1] = new ModInstrument(i + 1));
		ins.name = nullTerminated(name).slice(0, 31);
		if(length) readInstrument(ins, chunk, version);
	}

	const sampleFlags = new Array<number>(numSamples).fill(0);
	for(let i = 0; i < 256; i++) {
		const name = file.struct(32).str(32), length = file.u32(), chunk = file.chunk(length);
		if(i >= numSamples) continue;
		const smp = (snd.Samples[i + 1] = new ModSample());
		smp.name = nullTerminated(name).slice(0, D.MAX_SAMPLENAME - 1);
		if(!length) continue;
		sampleFlags[i] = readSampleHeader(chunk.struct(26), smp);
		// No interpolation
		if(sampleFlags[i] & 8) drums?.samples.forEach((sample, drum) => {
			const ins = snd.Instruments[drums.map[drum]];
			if(sample === i && ins) ins.resampling = D.SRCMODE_NEAREST;
		});
	}

	for(let i = 0; i < numInstruments; i++) {
		if(instrChunks[i].length) readGroups(snd, file, instrChunks[i], snd.Instruments[i + 1], sampleFlags);
	}

	for(const smp of snd.Samples.slice(1)) {
		smp.Transpose(-(smp.RelativeTone - 49 - smp.nFineTune / 128.0) / 12.0);
		smp.nFineTune = smp.RelativeTone = 0;
		if(smp.uFlags & D.SMP_KEEPONDISK) {
			// External samples are not supported.
			const filenameSize = file.u32();
			file.skip(12); // Reserved
			smp.filename = nullTerminated(file.str(filenameSize)).slice(0, D.MAX_SAMPLEFILENAME - 1);
		} else {
			readSample(smp, file, { bits: smp.is16Bit ? 16 : 8, stereo: smp.numChannels === 2, encoding: 'mt2' });
		}
	}
	return snd;
}
