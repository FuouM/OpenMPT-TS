// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_xmf.cpp: Music files from the DOS game "Imperium Galactica" and various Astroidea demos.
// This format has nothing to do with the XMF format by the MIDI foundation.

import * as D from '../defs.ts';
import { fillInTwoCommands, ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { FileReader } from '../util.ts';
import { convertModCommand } from './modtools.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const SMP_16BIT = 0x04, SMP_LOOP = 0x08, SMP_BIDI = 0x10;

interface SampleHeader {
	loopStart: number;
	loopEnd: number;
	length: number;
	volume: number;
	flags: number;
	sampleRate: number;
}

function readSampleHeader(file: FileReader, type: number): SampleHeader | null {
	const loopStart = file.u24(), loopEnd = file.u24(), dataStart = file.u24(), dataEnd = file.u24();
	const volume = file.u8(), flags = file.u8(), sampleRate = file.u16(), length = dataEnd - dataStart;
	if((flags & ~(SMP_16BIT | SMP_LOOP | SMP_BIDI)) || (flags & (SMP_LOOP | SMP_BIDI)) === SMP_BIDI) return null;
	if(length < 0) return null;
	if(type !== 2 && length > 0 && sampleRate < 100) return null;
	// Any values != 0 are not really usable but when they turn negative, playback really goes haywire
	if(type === 2 && length > 0 && sampleRate >= 0x8000) return null;
	if((flags & SMP_16BIT) && (length & 1)) return null;
	if((flags & SMP_LOOP) && !loopEnd) return null;
	if(loopStart > loopEnd || loopStart > length) return null;
	if(loopEnd !== 0 && (loopEnd >= length || loopStart >= loopEnd)) return null;
	return { loopStart, loopEnd, length, volume, flags, sampleRate };
}

function translateEffect(m: ModCommand, command: number, param: number, type: number): boolean {
	if(command === 0x0B && param < 0xFF) {
		param++;
	} else if(command === 0x10 || command === 0x11) {
		param = 0x80 | ((command << 4) & 0xF0) | (param & 0x0F);
		command = 0x0E;
	} else if(command === 0x12) {
		// The ULT to XMF converter uses this to translate ULT command 5 but the player does not handle this command. Thus we will simply ignore it.
		command = param = 0;
	} else if(command > 0x12) {
		return false;
	}
	convertModCommand(m, command, param);
	if(type === 4 && m.command === D.CMD_VOLUME && (!(m.param & 0x03) || m.param === 0xFF)) m.param = (m.param + 3) >> 2;
	else if(m.command === D.CMD_VOLUME) m.command = D.CMD_VOLUME8;
	if(type !== 4 && m.command === D.CMD_TEMPO && m.param === 0x20) m.command = D.CMD_SPEED;
	return true;
}

export function loadXMF(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	// Type 2: Old UltraTracker finetune behaviour, automatic tone portamento
	// Type 3: Normal finetune behaviour, automatic tone portamento (like in ULT)
	// Type 4: Normal finetune behaviour, manual tone portamento (like in MOD)
	const type = file.u8();
	if(type < 2 || type > 4 || !file.canRead(256 * 16 + 256 + 3)) return null;
	const headers: SampleHeader[] = [];
	let numSamples = 0;
	for(let i = 0; i < 256; i++) {
		const h = readSampleHeader(file, type);
		if(!h) return null;
		headers.push(h);
		if(h.length) numSamples = i + 1;
	}
	if(!numSamples) return null;
	const orders = file.bytes(256), numChannels = file.u8() + 1, numPatterns = file.u8() + 1;
	if(numChannels > 32 || !file.canRead(numChannels + numPatterns * numChannels * 64 * 6)) return null;

	const snd = create(D.MOD_TYPE_MOD, numChannels);
	snd.m_SongFlags = D.SONG_IMPORTED | (type < 4 ? D.SONG_AUTO_TONEPORTA | D.SONG_AUTO_TONEPORTA_CONT : 0);
	snd.m_nSamplePreAmp = type === 3 ? 192 : 48; // Imperium Galactica files are really quiet, no other XMFs appear to use type 3
	snd.setNumSamples(numSamples);
	for(let i = 1; i <= numSamples; i++) {
		const smp = snd.Samples[i], h = headers[i - 1];
		smp.nLength = h.flags & SMP_16BIT ? h.length / 2 : h.length;
		smp.nLoopStart = h.loopStart + 1;
		smp.nLoopEnd = h.loopEnd + 1;
		smp.setFlag(D.CHN_LOOP, (h.flags & SMP_LOOP) !== 0);
		smp.setFlag(D.CHN_PINGPONGLOOP, (h.flags & SMP_BIDI) !== 0);
		smp.setFlag(D.CHN_16BIT, (h.flags & SMP_16BIT) !== 0);
		smp.nVolume = h.volume;
		if(type !== 2) smp.nC5Speed = h.sampleRate;
		smp.frequencyToTranspose();
	}
	snd.Order.assignBytes(orders, 0xFF);
	for(const chn of snd.ChnSettings) chn.nPan = file.u8() * 0x11;

	const other = new ModCommand();
	for(let pat = 0; pat < numPatterns; pat++) {
		let valid = true;
		snd.insertPattern(pat, 64).forEach(m => {
			const [note, instr, command1, command2, param2, param1] = file.bytes(6);
			if(note > 0 && note <= 77) m.note = D.NOTE_MIN + 35 + note;
			m.instr = instr;
			valid = valid && translateEffect(m, command1, param1, type) && translateEffect(other, command2, param2, type);
			if(other.command !== D.CMD_NONE) fillInTwoCommands(m, m.command, m.param, other.command, other.param);
		});
		if(!valid) return null;
	}
	for(let i = 1; i <= numSamples; i++) readSample(snd.Samples[i], file, { bits: snd.Samples[i].is16Bit ? 16 : 8, stereo: false, encoding: 'signed' });

	snd.formatName = 'Astroidea XMF';
	snd.formatType = 'xmf';
	snd.charset = 'cp437'; // No strings in this format...
	return snd;
}
