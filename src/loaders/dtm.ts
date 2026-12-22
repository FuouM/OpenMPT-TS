// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_dtm.cpp (Digital Tracker / Digital Home Studio).

import * as D from '../defs.ts';
import { MOD2XMFineTune } from '../effects.ts';
import { ModInstrument } from '../instrument.ts';
import { ModCommand, type Pattern } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { ModSample } from '../sample.ts';
import { FileReader, muldivr, nullTerminated, roundHalfAway } from '../util.ts';
import { readMessage } from './extensions.ts';
import { convertModCommand, decodeMODPatternEntry } from './modtools.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const FORMAT_PT = '\0\0\0\0', FORMAT_204 = '2.04', FORMAT_206 = '2.06';

function readSampleHeader(file: FileReader, forcedSampleRate: number, format: string): ModSample {
	const smp = new ModSample();
	file.skip(4); // 0x204 for first sample, 0x208 for second, etc...
	smp.nLength = file.u32be();
	smp.nFineTune = MOD2XMFineTune(file.u8());
	smp.nVolume = Math.min(file.u8(), 64) * 4;
	smp.nLoopStart = file.u32be();
	smp.nLoopEnd = (smp.nLoopStart + file.u32be()) >>> 0;
	smp.name = nullTerminated(file.str(22));
	const stereo = (file.u8() & 1) !== 0, is16 = file.u8() > 8, transpose = file.u16be();
	file.skip(2);
	const sampleRate = file.u32be();
	// In revolution to come.dtm, the file header says samples rate is 24512 Hz, but samples say it's 50000 Hz
	// Digital Home Studio ignores the header setting in 2.04-/2.06-style modules
	smp.nC5Speed = format === FORMAT_PT && forcedSampleRate > 0 ? forcedSampleRate : sampleRate;
	// Digital Home Studio applies this unconditionally, but some old songs sound wrong then (delirium.dtm).
	// Digital Tracker 2.03 ignores the setting.
	// Maybe this should not be applied for "real" Digital Tracker modules?
	if(format === FORMAT_206 && transpose > 0 && transpose !== 48) smp.Transpose((48 - transpose) * 128 * (1.0 / (12.0 * 128.0)));
	smp.setFlag(D.CHN_STEREO, stereo);
	smp.setFlag(D.CHN_16BIT, is16);
	const shift = (stereo ? 1 : 0) + (is16 ? 1 : 0);
	smp.nLength >>>= shift;
	smp.nLoopStart >>>= shift;
	smp.nLoopEnd >>>= shift;
	if(smp.nLoopEnd > smp.nLoopStart + 1) smp.setFlag(D.CHN_LOOP);
	else smp.nLoopStart = smp.nLoopEnd = 0;
	return smp;
}

/** Digital Home Studio instruments */
function readInstruments(snd: SoundFile, file: FileReader, envelopes: FileReader): void {
	snd.m_nInstruments = Math.min(snd.m_nSamples, D.MAX_INSTRUMENTS - 1);
	for(let i = 1; i <= snd.m_nInstruments; i++) snd.Instruments[i] = null;
	while(file.canRead(15)) {
		const h = file.struct(15), index = h.u16be() + 1;
		h.skip(1);
		const envelope = h.u8(), sustain = h.u8(), fadeOut = h.u16be(), vibRate = h.u8(), vibDepth = h.u8();
		if(index > snd.m_nInstruments) continue;
		const smp = snd.Samples[index];
		smp.nVibDepth = vibDepth;
		smp.nVibRate = vibRate;
		smp.nVibSweep = 255;

		const ins = (snd.Instruments[index] = new ModInstrument(index)), env = ins.VolEnv;
		ins.nFadeOut = Math.min(fadeOut, 0xFFF);
		if(envelope === 0xFF || !envelopes.seek(2 + 34 * envelope)) continue;
		const e = envelopes.struct(34);
		env.setFlag(D.ENV_ENABLED);
		for(let numPoints = Math.min(e.u16be(), 16); numPoints > 0; numPoints--) {
			const value = Math.min(e.u8(), 64);
			env.nodes.push({ tick: e.u8(), value });
		}
		if(sustain !== 0xFF) {
			env.setFlag(D.ENV_SUSTAIN);
			env.nSustainStart = env.nSustainEnd = sustain;
		}
		if(!env.empty()) {
			env.setFlag(D.ENV_LOOP);
			env.nLoopStart = env.nLoopEnd = env.lastPoint();
		}
	}
}

/** Reads the tick-based patterns of Digital Home Studio, which are stored channel by channel. */
function readTickPattern(pattern: Pattern, file: FileReader, speed: number): void {
	const m = new ModCommand();
	file.skip(4);
	for(let chn = 0; chn < pattern.numChannels; chn++) {
		let length = file.u16be();
		length = (length + (length & 1)) & 0xFFFF;
		const chunk = file.chunk(length);
		let tick = 0, row = 0;
		while(chunk.canRead(6) && row < pattern.numRows) {
			const note = chunk.u8(), volume = chunk.u8(), instr = chunk.u8(), command = chunk.u8(), param = chunk.u8(), delay = chunk.u8();
			const tickInRow = Math.min(tick % speed, 15);
			pattern.get(row, chn, m);
			if(note > 0 && note <= 96) {
				m.note = note + D.NOTE_MIN + 12;
				if(tickInRow) m.setEffect(D.CMD_MODCMDEX, 0xD0 | tickInRow);
			} else if(note & 0x80) {
				// Lower 7 bits contain note, probably intended for MIDI-like note-on/note-off events
				if(tickInRow) m.setEffect(D.CMD_MODCMDEX, 0xC0 | tickInRow);
				else m.note = D.NOTE_NOTECUT;
			}
			// Volume can go up to 255, but we do not support over-amplification at the moment.
			if(volume) m.setVolume(D.VOLCMD_VOLUME, Math.min(volume, 64));
			if(instr) m.instr = instr;
			// G is 8-bit volume, P is tremor (need to disable oldfx)
			if(command || param) convertModCommand(m, command, param);
			pattern.set(row, chn, m);
			tick += delay & 0x80 ? (delay & 0x7F) * 0x100 + chunk.u8() : delay;
			row = Math.trunc(tick / speed);
		}
	}
}

function readRowPattern(pattern: Pattern, file: FileReader, format: string): void {
	pattern.forEach(m => {
		const data = file.struct(4).data;
		const command = data[2] & 0x0F;
		if(format === FORMAT_204) {
			const note = data[0], volume = data[1] >> 2;
			if(note > 0 && note < 0x80) m.note = (note >> 4) * 12 + (note & 0x0F) + D.NOTE_MIN + 11;
			if(volume) m.setVolume(D.VOLCMD_VOLUME, volume - 1);
			m.instr = ((data[1] & 0x03) << 4) | (data[2] >> 4);
		} else {
			decodeMODPatternEntry(data, m);
			m.instr |= data[0] & 0x30; // Allow more than 31 instruments
		}
		convertModCommand(m, command, data[3]);
		// Fix commands without memory and slide nibble precedence
		switch(m.command) {
		case D.CMD_PORTAMENTOUP:
		case D.CMD_PORTAMENTODOWN:
			if(!m.param) m.command = D.CMD_NONE;
			break;
		case D.CMD_VOLUMESLIDE:
		case D.CMD_TONEPORTAVOL:
		case D.CMD_VIBRATOVOL:
			if(m.param & 0xF0) m.param &= 0xF0;
			else if(!m.param) m.command = D.CMD_NONE;
			break;
		}
	});
}

export function loadDTM(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(22) || !file.magic('D.T.')) return null;
	const headerSize = file.u32be();
	if(headerSize < 14 || headerSize > 256 || file.u16be() !== 0) return null;
	const stereoMode = file.u8(); // FF = panoramic stereo, 00 = old stereo
	file.skip(3); // Bit depth (typically 8, sometimes 16, but is not actually used anywhere?), reserved
	const speed = file.u16be(), tempo = file.u16be();
	const forcedSampleRate = file.u32be(); // Seems to be ignored in newer files
	const songName = nullTerminated(file.str(headerSize - 14));

	const chunks = new Map<string, FileReader[]>();
	while(file.canRead(8)) {
		const id = file.str(4), chunk = file.chunk(file.u32be()), list = chunks.get(id);
		if(list) list.push(chunk);
		else chunks.set(id, [chunk]);
	}
	const getChunk = (id: string): FileReader | undefined => chunks.get(id)?.[0];

	const pattChunk = getChunk('PATT'), orderChunk = getChunk('S.Q.');
	if(!pattChunk || !orderChunk) return null;
	const numChannels = pattChunk.u16be();
	const numPatterns = pattChunk.u16be(); // Number of stored patterns, may be lower than highest pattern number
	const format = pattChunk.canRead(4) ? pattChunk.str(4) : FORMAT_PT;
	if(numChannels < 1 || numChannels > 32 || (format !== FORMAT_PT && format !== FORMAT_204 && format !== FORMAT_206)) return null;

	const snd = create(D.MOD_TYPE_DTM, numChannels);
	const order = snd.Order;
	snd.m_SongFlags |= D.SONG_ITCOMPATGXX | D.SONG_ITOLDEFFECTS | D.SONG_FASTPORTAS;
	snd.m_playBehaviour[D.kPeriodsAreHertz] = 0;
	snd.m_playBehaviour[D.kITVibratoTremoloPanbrello] = 0;
	// Various files have a default speed or tempo of 0
	if(tempo) order.setDefaultTempoInt(tempo);
	if(speed) order.setDefaultSpeed(speed);
	if(stereoMode === 0) snd.ChnSettings.forEach((chn, i) => (chn.nPan = (i & 3) === 1 || (i & 3) === 2 ? 0xC0 : 0x40));
	snd.m_songName = songName;

	const numOrders = orderChunk.u16be(), restartPos = orderChunk.u16be();
	orderChunk.skip(4); // Reserved
	if(orderChunk.canRead(numOrders)) order.assignBytes(orderChunk.bytes(numOrders));
	order.restartPos = restartPos;

	const globalInfo = getChunk('SV19');
	if(globalInfo) {
		globalInfo.skip(2); // Ticks per quarter note, typically 24
		const fractionalTempo = globalInfo.u32be();
		order.setDefaultTempo(roundHalfAway((Math.trunc(order.defaultTempo / D.TEMPO_FRACT) + fractionalTempo / 4294967296.0) * D.TEMPO_FRACT));
		// Panning is in range 0...180, 90 = center
		const panning = globalInfo.struct(32 * 2);
		for(const chn of snd.ChnSettings) chn.nPan = 128 + muldivr(Math.min(panning.u16be(), 180) - 90, 128, 90);
		globalInfo.skip(16);
		// Chunk ends here for old DTM modules
		if(globalInfo.canRead(2)) snd.m_nDefaultGlobalVolume = Math.min(globalInfo.u16be(), D.MAX_GLOBAL_VOLUME);
		globalInfo.skip(128);
		if(globalInfo.canRead(32 * 2)) {
			// Volume is in range 0...128, 64 = normal
			for(const chn of snd.ChnSettings) chn.nVolume = Math.min(globalInfo.u16be(), 128) >> 1;
			snd.m_nSamplePreAmp *= 2; // Compensate for channel volume range
		}
	}

	const text = getChunk('TEXT');
	if(text) {
		const h = text.struct(12);
		h.skip(10);
		if(h.u16be() === 0xFFFF) text.skip(1); // Odd text length
		snd.m_songMessage = readMessage(text, text.bytesLeft, 'crlf');
	}

	const samples = getChunk('INST');
	if(samples) {
		let numSamples = samples.u16be();
		const newSamples = numSamples >= 0x8000;
		numSamples &= 0x7FFF;
		if(numSamples >= D.MAX_SAMPLES || !samples.canRead(numSamples * (newSamples ? 52 : 50))) return null;
		snd.setNumSamples(numSamples);
		for(let i = 1; i <= numSamples; i++) {
			const index = newSamples ? (samples.u16be() + 1) & 0xFFFF : i;
			const smp = readSampleHeader(samples.struct(50), forcedSampleRate, format);
			if(index < 1 || index >= D.MAX_SAMPLES) continue;
			snd.setNumSamples(Math.max(snd.m_nSamples, index));
			// Sample format flags are not reset if a sample is defined more than once.
			smp.uFlags |= snd.Samples[index].uFlags & (D.CHN_16BIT | D.CHN_STEREO);
			snd.Samples[index] = smp;
		}
		if(samples.u16be() === 0x0004) readInstruments(snd, samples, getChunk('IENV') ?? new FileReader(new Uint8Array(0)));
	}

	for(const chunk of chunks.get('DAPT') ?? []) {
		chunk.skip(4); // FF FF FF FF
		const pat = chunk.u16be();
		let numRows = chunk.u16be();
		// The stored data is actually not row-based, but tick-based.
		if(format === FORMAT_206) numRows = Math.trunc(numRows / order.defaultSpeed);
		if(pat > 255 || snd.isPattern(pat) || numRows < 1 || numRows > D.MAX_PATTERN_ROWS) continue;
		const pattern = snd.insertPattern(pat, numRows);
		if(format === FORMAT_206) readTickPattern(pattern, chunk, order.defaultSpeed);
		else readRowPattern(pattern, chunk, format);
	}

	const patternNames = getChunk('PATN');
	const maxPatterns = Math.max(numPatterns, snd.Patterns.length);
	for(let pat = 0; patternNames?.canRead(1) && pat < maxPatterns; pat++) {
		const name = patternNames.cstr(32), pattern = snd.Patterns[pat];
		if(pattern) pattern.name = name;
	}
	const channelNames = getChunk('TRKN');
	for(const chn of snd.ChnSettings) {
		if(channelNames?.canRead(1)) chn.szName = channelNames.cstr(32).slice(0, D.MAX_CHANNELNAME - 1);
	}

	for(const chunk of chunks.get('DAIT') ?? []) {
		const index = chunk.u16be();
		if(index >= snd.m_nSamples) continue;
		const smp = snd.Samples[index + 1];
		readSample(smp, chunk, {
			bits: smp.is16Bit ? 16 : 8, stereo: smp.numChannels === 2, interleaved: true, bigEndian: true, encoding: 'signed',
		});
	}

	// Is this accurate?
	if(format === FORMAT_206) {
		snd.trackerName = 'Digital Home Studio';
	} else if(format === FORMAT_PT) {
		snd.trackerName = 'Digital Tracker 2.3';
	} else {
		const version = getChunk('VERS')?.u32be();
		snd.trackerName = version === undefined ? 'Digital Tracker' : `Digital Tracker ${version >>> 4}.${version & 0x0F}`;
	}
	snd.formatType = 'dtm';
	snd.formatName = 'Digital Tracker';
	snd.charset = 'amiga_no_c1';
	return snd;
}
