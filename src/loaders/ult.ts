// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_ult.cpp (UltraTracker).
// Original author: Storlek - http://schismtracker.org/ - code ported with permission

import * as D from '../defs.ts';
import { combineEffects, type Effect, effectWeight, fillInTwoCommands, isGlobalCommand, ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { FileReader, spacePadded } from '../util.ts';
import { readFixedLineMessage } from './extensions.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const SMP_16BIT = 4, SMP_LOOP = 8, SMP_PINGPONGLOOP = 16;

const EFFECTS: readonly number[] = [
	D.CMD_ARPEGGIO, D.CMD_PORTAMENTOUP, D.CMD_PORTAMENTODOWN, D.CMD_TONEPORTAMENTO,
	D.CMD_VIBRATO, D.CMD_NONE, D.CMD_NONE, D.CMD_TREMOLO,
	D.CMD_NONE, D.CMD_OFFSET, D.CMD_VOLUMESLIDE, D.CMD_PANNING8,
	D.CMD_VOLUME8, D.CMD_PATTERNBREAK, D.CMD_NONE /* extended effects, processed separately */, D.CMD_SPEED,
];

/*
 * Unhandled effects:
 * 5x1 - do not loop sample (x is unused)
 * E0x - set vibrato strength (2 is normal)
 *
 * The logarithmic volume scale used in older format versions here, or pretty much anywhere for that matter.
 * I don't even think Ultra Tracker tries to convert them.
 */
function translateCommand(e: number, param: number, version: number): Effect {
	const effect = EFFECTS[e], lo = param & 0x0F, hi = param & 0xF0;
	switch(e) {
	case 0x00:
		return !param || version < 3 ? [D.CMD_NONE, param] : [effect, param];
	case 0x05:
		if(lo === 0x02 || hi === 0x20) return [D.CMD_S3MCMDEX, 0x9F]; // play backwards
		if((lo === 0x0C || hi === 0xC0) && version >= 3) return [D.CMD_KEYOFF, 0];
		return [effect, param];
	case 0x07:
		return [version < 4 ? D.CMD_NONE : effect, param];
	case 0x0A:
		return [effect, hi || param];
	case 0x0B:
		return [effect, lo * 0x11];
	case 0x0D: // pattern break
		return [effect, 10 * (param >> 4) + lo];
	case 0x0E: // special
		switch(param >> 4) {
		case 0x01: return [D.CMD_PORTAMENTOUP, 0xF0 | lo];
		case 0x02: return [D.CMD_PORTAMENTODOWN, 0xF0 | lo];
		case 0x08: return version >= 4 ? [D.CMD_S3MCMDEX, 0x60 | lo] : [effect, param];
		case 0x09: return [D.CMD_RETRIG, lo];
		case 0x0A: return [D.CMD_VOLUMESLIDE, (lo << 4) | 0x0F];
		case 0x0B: return [D.CMD_VOLUMESLIDE, 0xF0 | lo];
		case 0x0C:
		case 0x0D: return [D.CMD_S3MCMDEX, param];
		}
		return [effect, param];
	case 0x0F:
		return [param > 0x2F ? D.CMD_TEMPO : effect, param];
	}
	return [effect, param];
}

/** Reads an event into `m`, and returns how often it is repeated and an effect that did not fit into it. */
function readEvent(m: ModCommand, file: FileReader, version: number): { repeat: number; lost: Effect } {
	let repeat = 1, b = file.u8();
	if(b === 0xFC) { // repeat event
		repeat = file.u8();
		b = file.u8();
	}
	m.note = b > 0 && b < 97 ? b + 23 + D.NOTE_MIN : D.NOTE_NONE;
	const [instr, cmd, para1, para2] = file.exact(4);
	m.instr = instr;
	let first = translateCommand(cmd & 0x0F, para1, version), second = translateCommand(cmd >> 4, para2, version);
	const nothingLost: Effect = [D.CMD_NONE, 0];
	const setOffset = (offset: number): void => {
		m.setEffect(D.CMD_OFFSET, offset & 0xFF);
		if(offset > 0xFF) m.setVolume(D.VOLCMD_OFFSET, offset >> 8);
	};

	// sample offset -- this is even more special than digitrakker's
	if(first[0] === D.CMD_OFFSET && second[0] === D.CMD_OFFSET) {
		setOffset(((second[1] << 8) | first[1]) >> 6);
		return { repeat, lost: nothingLost };
	} else if(first[0] === D.CMD_OFFSET || second[0] === D.CMD_OFFSET) {
		const [offsetCommand, other] = first[0] === D.CMD_OFFSET ? [first, second] : [second, first];
		const offset = offsetCommand[1] * 4;
		offsetCommand[1] = Math.min(offset, 0xFF);
		if(offset > 0xFF && effectWeight(other[0]) < effectWeight(D.CMD_OFFSET)) {
			setOffset(offset);
			return { repeat, lost: nothingLost };
		}
	} else if(first[0] === second[0]) {
		// don't try to figure out how ultratracker does this, it's quite random
		second[0] = D.CMD_NONE;
	}
	if(second[0] === D.CMD_VOLUME || (second[0] === D.CMD_NONE && first[0] !== D.CMD_VOLUME)) [first, second] = [second, first];

	// Combine slide commands, if possible
	const combined = combineEffects(second, first);
	if(combined) {
		second = combined;
		first[0] = D.CMD_NONE;
	}
	return { repeat, lost: fillInTwoCommands(m, first[0], first[1], second[0], second[1]) };
}

export function loadULT(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(48) || !file.magic('MAS_UTrack_V00')) return null;
	const version = file.u8() - 0x30;
	const songName = file.str(32), messageLength = file.u8();
	if(version < 1 || version > 4 || !file.canRead(messageLength * 32 + 3 + 256)) return null;

	const snd = create(D.MOD_TYPE_ULT, 0);
	snd.m_songName = spacePadded(songName);
	snd.formatName = 'UltraTracker';
	snd.formatType = 'ult';
	snd.trackerName = 'UltraTracker ' + ['<1.4', '1.4', '1.5', '1.6'][version - 1];
	snd.charset = 'cp437';
	snd.m_SongFlags = D.SONG_AUTO_TONEPORTA | D.SONG_AUTO_TONEPORTA_CONT | D.SONG_ITCOMPATGXX | D.SONG_ITOLDEFFECTS;
	for(const b of [D.kITClearPortaTarget, D.kITPortaTargetReached, D.kITNoSustainOnPortamento]) snd.m_playBehaviour[b] = 0;
	snd.m_playBehaviour[D.kFT2PortaTargetNoReset] = 1;

	// Lines of 32 characters
	snd.m_songMessage = readFixedLineMessage(file, messageLength * 32, 32);

	const numSamples = file.u8();
	snd.setNumSamples(numSamples);
	for(let i = 1; i <= numSamples; i++) {
		const smp = snd.Samples[i];
		smp.cues = smp.cues.map((_, cue) => (cue + 1) << 16); // Useful for extending the regular offset command
		// Annoying: v4 added a field before the end of the struct
		const header = version >= 4 ? file.struct(66) : new FileReader(file.bytes(64));
		smp.name = spacePadded(header.str(32)).slice(0, D.MAX_SAMPLENAME - 1);
		smp.filename = spacePadded(header.str(12));
		const loopStart = header.u32(), loopEnd = header.u32(), sizeStart = header.u32(), sizeEnd = header.u32();
		const volume = header.u8(); // apparently prior to 1.4 this was logarithmic?
		const flags = header.u8(), speed = version >= 4 ? header.u16() : 8363, finetune = header.i16();
		if(sizeEnd <= sizeStart) continue;

		smp.nLength = sizeEnd - sizeStart;
		smp.nSustainStart = loopStart;
		smp.nSustainEnd = loopEnd;
		smp.nVolume = volume;
		smp.nC5Speed = speed * 2; // Doubled to fit the note range
		if(finetune) smp.Transpose(finetune / (12.0 * 32768.0));
		if(flags & SMP_LOOP) smp.uFlags |= D.CHN_SUSTAINLOOP;
		if(flags & SMP_PINGPONGLOOP) smp.uFlags |= D.CHN_PINGPONGSUSTAIN;
		if(flags & SMP_16BIT) {
			smp.uFlags |= D.CHN_16BIT;
			smp.nSustainStart >>>= 1;
			smp.nSustainEnd >>>= 1;
		}
	}

	if(file.canRead(256)) snd.Order.assignBytes(file.bytes(256), 0xFF, 0xFE);

	const numChannels = file.u8() + 1;
	if(numChannels > D.MAX_BASECHANNELS) return null;
	snd.setNumChannels(numChannels);
	const numPatterns = file.u8() + 1;
	snd.ChnSettings.forEach((chn, i) => (chn.nPan = version >= 3 ? ((file.u8() & 0x0F) << 4) + 8 : i & 1 ? 192 : 64));

	for(let pat = 0; pat < numPatterns; pat++) snd.insertPattern(pat, 64);

	let postFixSpeedCommands = false;
	const m = new ModCommand();
	for(let chn = 0; chn < numChannels; chn++) {
		// The volume column is not reset between events that use the sample offset.
		m.clear();
		for(let pat = 0; pat < numPatterns && file.canRead(5); pat++) {
			const pattern = snd.Patterns[pat]!;
			for(let row = 0; row < 64;) {
				const { repeat, lost } = readEvent(m, file, version);
				if(lost[0] !== D.CMD_NONE && isGlobalCommand(lost[0], lost[1])) pattern.writeEffect(row, lost[0], lost[1], { retryRow: 'next', module: snd });
				if(repeat === 0) break;
				if(m.command === D.CMD_SPEED && m.param === 0) postFixSpeedCommands = true;
				for(const end = Math.min(row + repeat, 64); row < end; row++) pattern.set(row, chn, m);
			}
		}
	}
	if(postFixSpeedCommands) {
		for(const pattern of snd.Patterns) {
			for(let row = 0; row < 64; row++) {
				for(let chn = 0; chn < numChannels; chn++) {
					pattern!.get(row, chn, m);
					if(m.command !== D.CMD_SPEED || m.param !== 0) continue;
					m.param = 6;
					pattern!.set(row, chn, m);
					pattern!.writeEffect(row, D.CMD_TEMPO, 125, { retryRow: 'next', module: snd });
				}
			}
		}
	}

	for(let i = 1; i <= numSamples; i++) {
		const smp = snd.Samples[i];
		readSample(smp, file, { bits: smp.is16Bit ? 16 : 8, stereo: false, encoding: 'signed' });
	}
	return snd;
}
