// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_rtm.cpp.

import { decodeText } from '../charset.ts';
import * as D from '../defs.ts';
import { type InstrumentEnvelope, ModInstrument } from '../instrument.ts';
import { fillInTwoCommands, ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { clamp, FileReader, hex, muldivr, nullTerminated } from '../util.ts';
import { convertModCommand } from './modtools.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const SONG_LINEAR_SLIDES = 0x01, SONG_TRACK_NAMES = 0x02;
const ENV_ENABLED = 0x01, ENV_SUSTAIN = 0x02, ENV_LOOP = 0x04;
const INS_DEFAULT_PANNING = 0x01, INS_MUTE_SAMPLES = 0x02;
const SMP_16BIT = 0x02, SMP_DELTA = 0x04;

/** Header in front of the song ("RTMM"), patterns ("RTND"), instruments ("RTIN") and samples ("RTSM"). */
function readObjectHeader(file: FileReader): { id: string; valid: boolean; name: string; version: number; objectSize: number } {
	const id = file.str(4), space = file.u8(), name = nullTerminated(file.str(32)), eof = file.u8(), version = file.u16(), objectSize = file.u16();
	return { id, valid: space === 0x20 && eof === 0x1A, name, version, objectSize };
}
/** Reads a structure with a variable size; missing fields are zero. */
const readPartial = (file: FileReader, objectSize: number, size: number): FileReader => new FileReader(file.chunk(objectSize).bytes(size));

function convertEffect(m: ModCommand, command: number, param: number): void {
	// Commands not handled: M (Select MIDI controller), V (Select MIDI controller value)
	if(command === 8) {
		m.setEffect(D.CMD_PANNING8, Math.min(param * 2, 255));
	} else if(command === 28 && (param & 0xF0) === 0xA0) { // SAx
		m.setEffect(D.CMD_S3MCMDEX, param);
	} else if(command <= 33) {
		convertModCommand(m, command, param);
		m.convertXMtoIT();
	} else {
		const effect = [D.CMD_VOLUMESLIDE, D.CMD_PORTAMENTOUP, D.CMD_PORTAMENTODOWN, D.CMD_VIBRATOVOL, D.CMD_SPEED][command - 36];
		if(effect !== undefined) m.setEffect(effect, param);
	}
}

function readEnvelope(file: FileReader, env: InstrumentEnvelope, offset: number): void {
	const numPoints = file.u8();
	const points = Array.from({ length: 12 }, () => ({ tick: Math.min(file.u32(), 0xFFFF), value: clamp((file.i32() + offset) | 0, 0, 255) }));
	env.nodes = points.slice(0, numPoints);
	env.nSustainStart = env.nSustainEnd = file.u8();
	env.nLoopStart = file.u8();
	env.nLoopEnd = file.u8();
	const flags = file.u16();
	env.setFlag(D.ENV_ENABLED, (flags & ENV_ENABLED) !== 0);
	env.setFlag(D.ENV_SUSTAIN, (flags & ENV_SUSTAIN) !== 0);
	env.setFlag(D.ENV_LOOP, (flags & ENV_LOOP) !== 0);
}

export function loadRTM(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(42)) return null;
	const { id, valid, name, version, objectSize } = readObjectHeader(file);
	if(id !== 'RTMM' || !valid || version < 0x100 || version > 0x112 || objectSize < 98 || objectSize > 130 || !file.canRead(objectSize)) return null;
	const header = readPartial(file, objectSize, 130);
	const software = header.str(20), composer = header.str(32), flags = header.u16(), numChannels = header.u8(), numInstruments = header.u8();
	const numOrders = header.u16(), numPatterns = header.u16(), speed = header.u8(), tempo = header.u8(), panning = header.array(32, 'i8');
	const extraDataSize = header.u32(), originalName = nullTerminated(header.str(32));
	if(!numChannels || numChannels > 32 || numOrders > 999 || numPatterns > 999 || !speed || extraDataSize >= 0x10000 || !file.canRead(extraDataSize)) return null;

	const snd = create(D.MOD_TYPE_IT, numChannels);
	snd.m_SongFlags = D.SONG_ITCOMPATGXX | D.SONG_ITOLDEFFECTS | (flags & SONG_LINEAR_SLIDES ? D.SONG_LINEARSLIDES : 0);
	snd.Order.setDefaultTempoInt(tempo);
	snd.Order.setDefaultSpeed(speed);
	snd.m_songArtist = decodeText(nullTerminated(composer), 'cp437');
	snd.m_songName = name;
	if(version >= 0x112) {
		if(name === '') snd.m_songName = originalName;
		else snd.m_songMessage = originalName.replace(/\r/g, '\n');
	}
	const extraData = file.chunk(extraDataSize);
	if(extraData.canRead(numOrders * 2)) snd.Order.orders.push(...extraData.array(numOrders, 'u16'));
	snd.ChnSettings.forEach((chn, i) => {
		chn.nPan = ((panning[i] + 64) * 2) & 0xFFFF;
		if(flags & SONG_TRACK_NAMES) chn.szName = nullTerminated(extraData.str(16));
	});
	snd.formatName = `Real Tracker ${version >> 8}.${hex(version & 0xFF, 2)}`;
	snd.formatType = 'rtm';
	snd.trackerName = decodeText(nullTerminated(software), 'cp437');
	snd.charset = 'cp437';

	const m = new ModCommand(), other = new ModCommand();
	for(let pat = 0; pat < numPatterns; pat++) {
		if(!file.canRead(42)) return null;
		const object = readObjectHeader(file), patHeader = readPartial(file, object.objectSize, 9);
		patHeader.skip(3);
		const numRows = patHeader.u16(), patternData = file.chunk(patHeader.u32());
		if(!numRows || numRows > D.MAX_PATTERN_ROWS) continue;
		const pattern = snd.insertPattern(pat, numRows);
		pattern.name = object.name;
		let row = 0, chn = 0;
		while(row < numRows && patternData.canRead(1)) {
			const b = patternData.u8();
			if(b === 0) {
				row++;
				chn = 0;
				continue;
			}
			if(b & 0x01) chn = patternData.u8();
			if(chn >= numChannels) return null;
			pattern.get(row, chn, m);
			if(b & 0x02) {
				const note = patternData.u8();
				if(note === 0xFE) m.note = D.NOTE_KEYOFF;
				else if(note < 120) m.note = note + D.NOTE_MIDDLEC - 48;
			}
			if(b & 0x04) m.instr = patternData.u8();
			const cmd1 = b & 0x08 ? patternData.u8() : 0, param1 = b & 0x10 ? patternData.u8() : 0;
			const cmd2 = b & 0x20 ? patternData.u8() : 0, param2 = b & 0x40 ? patternData.u8() : 0;
			if(cmd1 || param1) convertEffect(m, cmd1, param1);
			if(cmd2 || param2) {
				other.clear();
				convertEffect(other, cmd2, param2);
				fillInTwoCommands(m, m.command, m.param, other.command, other.param);
			}
			pattern.set(row, chn, m);
			chn++;
		}
	}

	for(let i = 1; i <= numInstruments; i++) {
		if(!file.canRead(42)) return null;
		const object = readObjectHeader(file), h = readPartial(file, object.objectSize, 341);
		const ins = snd.Instruments[i] = new ModInstrument();
		snd.m_nInstruments = i;
		const numSamples = h.u8(), insFlags = h.u16();
		h.bytes(120).forEach((smp, note) => (ins.Keyboard[note] = snd.m_nSamples + 1 + smp));
		readEnvelope(h, ins.VolEnv, 0);
		readEnvelope(h, ins.PanEnv, D.ENVELOPE_MID);
		const vibType = h.u8(), vibSweep = h.u8(), vibDepth = (h.u8() * 2) & 0xFF, vibRate = h.u8() >> 1;
		ins.nFadeOut = h.u16() >> 1;
		h.skip(1);
		const midiChannel = h.u8(), midiProgram = h.u8(), midiEnable = h.u8();
		h.skip(1);
		const midiBenderRange = h.i8();
		if(insFlags & INS_MUTE_SAMPLES) ins.nGlobalVol = 0;
		if(midiEnable) {
			ins.nMidiChannel = (D.MidiFirstChannel + midiChannel) & 0xFF;
			ins.nMidiProgram = (midiProgram + 1) & 0xFF;
			ins.midiPWD = midiBenderRange;
		}
		ins.name = object.name.slice(0, D.MAX_INSTRUMENTNAME - 1);

		for(let s = 0; s < numSamples; s++) {
			if(!file.canRead(42)) return null;
			const smpObject = readObjectHeader(file), sh = readPartial(file, smpObject.objectSize, 26);
			const smpFlags = sh.u16(), shift = smpFlags & SMP_16BIT ? 1 : 0, baseVolume = sh.u8(), defaultVolume = sh.u8(), length = sh.u32();
			const sampleData = file.chunk(length);
			if(snd.m_nSamples >= D.MAX_SAMPLES - 1) continue;
			snd.setNumSamples(snd.m_nSamples + 1);
			const smp = snd.Samples[snd.m_nSamples];
			smp.name = smpObject.name.slice(0, D.MAX_SAMPLENAME - 1);
			smp.nVolume = defaultVolume * 4;
			smp.nGlobalVol = baseVolume;
			smp.nLength = length >>> shift;
			const loopType = sh.u8(); // 0 = no loop, 1 = forward loop, 2 = ping-pong loop
			sh.skip(3);
			smp.nLoopStart = sh.u32() >>> shift;
			smp.nLoopEnd = sh.u32() >>> shift;
			smp.setFlag(D.CHN_PANNING, (insFlags & INS_DEFAULT_PANNING) !== 0);
			smp.setFlag(D.CHN_LOOP, loopType !== 0);
			smp.setFlag(D.CHN_SUSTAINLOOP, loopType === 2);
			smp.nC5Speed = sh.u32();
			smp.Transpose((48 - sh.u8()) / 12);
			smp.nPan = ((sh.i8() + 64) * 2) & 0xFFFF;
			smp.nVibType = vibType;
			smp.nVibDepth = vibDepth;
			smp.nVibRate = vibRate;
			smp.nVibSweep = vibSweep ? Math.min(muldivr(vibDepth, 256, vibSweep), 255) : 255;
			if(sampleData.length) readSample(smp, sampleData, { bits: shift ? 16 : 8, stereo: false, encoding: smpFlags & SMP_DELTA ? 'delta' : 'signed' });
		}
	}
	return snd;
}
