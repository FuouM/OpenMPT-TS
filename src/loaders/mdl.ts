// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_mdl.cpp.

import { decodeText } from '../charset.ts';
import * as D from '../defs.ts';
import { type EnvelopeNode, type InstrumentEnvelope, ModInstrument } from '../instrument.ts';
import { combineEffects, type Effect, effectWeight, fillInTwoCommands, ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { ModSample } from '../sample.ts';
import { clamp, FileReader, muldivr, spacePadded } from '../util.ts';
import { readMessage } from './extensions.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const NOTE_NOTE = 0x01, NOTE_SAMPLE = 0x02, NOTE_VOLUME = 0x04, NOTE_EFFECTS = 0x08, NOTE_PARAM1 = 0x10, NOTE_PARAM2 = 0x20;

const VIBRATO_TYPES = [D.VIB_SINE, D.VIB_RAMP_DOWN, D.VIB_SQUARE, D.VIB_SINE];

const EFFECTS: readonly number[] = [
	/* 0 */ D.CMD_NONE,
	/* 1st column only */
	/* 1 */ D.CMD_PORTAMENTOUP,
	/* 2 */ D.CMD_PORTAMENTODOWN,
	/* 3 */ D.CMD_TONEPORTAMENTO,
	/* 4 */ D.CMD_VIBRATO,
	/* 5 */ D.CMD_ARPEGGIO,
	/* 6 */ D.CMD_NONE,
	/* Either column */
	/* 7 */ D.CMD_TEMPO,
	/* 8 */ D.CMD_PANNING8,
	/* 9 */ D.CMD_S3MCMDEX,
	/* A */ D.CMD_NONE,
	/* B */ D.CMD_POSITIONJUMP,
	/* C */ D.CMD_GLOBALVOLUME,
	/* D */ D.CMD_PATTERNBREAK,
	/* E */ D.CMD_S3MCMDEX,
	/* F */ D.CMD_SPEED,
	/* 2nd column only */
	/* G */ D.CMD_VOLUMESLIDE, // up
	/* H */ D.CMD_VOLUMESLIDE, // down
	/* I */ D.CMD_RETRIG,
	/* J */ D.CMD_TREMOLO,
	/* K */ D.CMD_TREMOR,
	/* L */ D.CMD_NONE,
];

/** Receives an MDL effect, gives back a 'normal' one. */
function convertCommand(command: number, param: number): Effect {
	const cmd = EFFECTS[command], lo = param & 0x0F;
	switch(command) {
	case 0x08: // Panning
		return [cmd, (param & 0x7F) * 2];
	case 0x09: // Set Envelope (we can only have one envelope per type...)
		return param < 0x40 ? [cmd, 0x78] : param < 0x80 ? [cmd, 0x7A] : param < 0xC0 ? [cmd, 0x7C] : [D.CMD_NONE, param];
	case 0x0C: // Global volume
		return [cmd, (param + 1) >> 1];
	case 0x0D: // Pattern Break: Convert from BCD
		return [cmd, 10 * (param >> 4) + lo];
	case 0x0E: // Special
		switch(param >> 4) {
		case 0x1: return [D.CMD_PANNINGSLIDE, (Math.min(lo, 0x0E) << 4) | 0x0F]; // Pan Slide Left
		case 0x2: return [D.CMD_PANNINGSLIDE, 0xF0 | Math.min(lo, 0x0E)]; // Pan Slide Right
		case 0x4: return [cmd, 0x30 | lo]; // Vibrato Waveform
		case 0x5: return [D.CMD_FINETUNE, (lo << 4) ^ 0x80]; // Set Finetune
		case 0x6: return [cmd, 0xB0 | lo]; // Pattern Loop
		case 0x7: return [cmd, 0x40 | lo]; // Tremolo Waveform
		case 0x9: return [D.CMD_RETRIG, lo]; // Retrig
		case 0xA: return [D.CMD_GLOBALVOLSLIDE, 0xF0 & ((lo + 1) << 3)]; // Global vol slide up
		case 0xB: return [D.CMD_GLOBALVOLSLIDE, (lo + 1) >> 1]; // Global vol slide down
		case 0xC: // Note cut
		case 0xD: // Note delay
		case 0xE: // Pattern delay
			return [cmd, param];
		case 0xF: return [D.CMD_OFFSET, param]; // Offset -- further mangled later.
		default: return [D.CMD_NONE, param]; // Unused, or Set Samplestatus (loop type)
		}
	case 0x10: // Volslide up
		if(param < 0xE0) return [cmd, Math.min(param >> 2, 0x0F) << 4]; // 00...DF regular slide - four times more precise than in XM
		if(param < 0xF0) return [cmd, (lo << 2) | 0x0F]; // E0...EF extra fine slide (on first tick, 4 times finer)
		return [cmd, (lo << 4) | 0x0F]; // F0...FF regular fine slide (on first tick) - like in XM
	case 0x11: // Volslide down
		if(param < 0xE0) return [cmd, Math.min(param >> 2, 0x0F)];
		if(param < 0xF0) return [cmd, (lo >> 2) | 0xF0];
		return [cmd, param];
	default:
		return [cmd, param];
	}
}

function importCommands(m: ModCommand, vol: number, cmd1: number, cmd2: number, param1: number, param2: number): void {
	// Map second effect values 1-6 to effects G-L
	if(cmd2 >= 1 && cmd2 <= 6) cmd2 += 15;
	let effect1 = convertCommand(cmd1, param1), effect2 = convertCommand(cmd2, param2);
	/* From the Digitrakker documentation:
		* EFx -xx - Set Sample Offset
		This  is a  double-command.  It starts the
		sample at adress xxx*256.
		Example: C-5 01 -- EF1 -23 ->starts sample
		01 at address 12300 (in hex).
	What's more is, if there's another effect in the second column, it's ALSO processed in addition to the
	offset, and the second data byte is shared between the two effects. */
	let offset = -1, other: number = D.CMD_NONE;
	if(effect1[0] === D.CMD_OFFSET) {
		// EFy -xx => offset yxx00
		const hi = effect1[1] & 0x0F;
		offset = (hi << 8) | effect2[1];
		effect1[1] = hi ? 0xFF : effect2[1];
		if(effect2[0] === D.CMD_OFFSET) effect2[0] = D.CMD_NONE;
		else other = effect2[0];
	} else if(effect2[0] === D.CMD_OFFSET) {
		// --- EFy => offset y0000
		const hi = effect2[1] & 0x0F;
		offset = hi << 8;
		effect2[1] = hi ? 0xFF : 0;
		other = effect1[0];
	}
	if(offset > 0xFF && effectWeight(other) < effectWeight(D.CMD_OFFSET)) {
		m.setEffect(D.CMD_OFFSET, offset & 0xFF);
		m.setVolume(D.VOLCMD_OFFSET, offset >> 8);
		return;
	}
	if(vol) m.setVolume(D.VOLCMD_VOLUME, (vol + 2) >> 2);

	// If we have Dxx + G00, or Dxx + H00, combine them into Lxx/Kxx.
	const combined = combineEffects(effect1, effect2);
	if(combined) [effect1, effect2] = [combined, [D.CMD_NONE, effect2[1]]];

	// Try to preserve the "best" effect.
	const [e1, p1] = effect1, [e2, p2] = effect2;
	if(e1 === D.CMD_NONE || (e1 === e2 && e1 !== D.CMD_S3MCMDEX)) {
		// Digitrakker processes the effects left-to-right, so if both effects are the same, the second essentially overrides the first.
		m.setEffect(e2, p2);
	} else if(e2 === D.CMD_NONE) {
		m.setEffect(e1, p1);
	} else if(!vol) {
		fillInTwoCommands(m, e1, p1, e2, p2);
	} else {
		m.setEffect(...(effectWeight(e1) > effectWeight(e2) ? effect1 : effect2));
	}
}

interface Envelope {
	nodes: EnvelopeNode[];
	flags: number;
	loop: number;
}

/** Reads up to 64 envelopes. The result is indexed by the envelope number. */
function readEnvelopes(file: FileReader): (Envelope | undefined)[] {
	const envelopes: (Envelope | undefined)[] = [];
	for(let count = file.u8(); count > 0 && file.canRead(33); count--) {
		const num = file.u8(), points = file.bytes(30), flags = file.u8(), loop = file.u8();
		if(num > 63) continue;
		const nodes: EnvelopeNode[] = [];
		// Ticks are relative to the last point, 0 means no more points defined
		for(let i = 0, tick = -points[0]; i < 30 && points[i]; i += 2) nodes.push({ tick: tick += points[i], value: Math.min(points[i + 1], 64) });
		envelopes[num] = { nodes, flags, loop };
	}
	return envelopes;
}

function copyEnvelope(env: InstrumentEnvelope, flags: number, envelopes: readonly (Envelope | undefined)[] | null): void {
	if(envelopes) {
		const { nodes, flags: envFlags, loop } = envelopes[flags & 0x3F] ?? { nodes: [], flags: 0, loop: 0 };
		env.nodes = nodes.map(n => ({ ...n }));
		env.nLoopStart = loop & 0x0F;
		env.nLoopEnd = loop >> 4;
		env.nSustainStart = env.nSustainEnd = envFlags & 0x0F;
		env.dwFlags = (envFlags & 0x10 ? D.ENV_SUSTAIN : 0) | (envFlags & 0x20 ? D.ENV_LOOP : 0);
	}
	env.setFlag(D.ENV_ENABLED, (flags & 0x80) !== 0 && !env.empty());
}

/** Finds the last channel that contains data, as muted channels can be used as well. */
function getPatternChannelCount(chunk: FileReader, numChannels: number, version: number): number {
	const numPats = chunk.u8();
	for(let pat = 0; pat < numPats && numChannels < 32; pat++) {
		const readChans = version >= 0x10 ? chunk.struct(18).u8() : 32;
		for(let chn = 0; chn < readChans; chn++) {
			if(chunk.u16() > 0 && chn >= numChannels && chn < 32) numChannels = chn + 1;
		}
	}
	return numChannels;
}

/** Unpacks a track into a channel of a pattern. */
function readTrack(snd: SoundFile, pat: number, chn: number, track: FileReader): void {
	const pattern = snd.Patterns[pat]!, numRows = pattern.numRows;
	const m = new ModCommand();
	let row = 0;
	while(row < numRows && track.canRead(1)) {
		const b = track.u8();
		let x = b >> 2;
		switch(b & 3) {
		case 0: // (x + 1) empty notes follow
			row += x + 1;
			break;
		case 1: // Repeat previous note (x + 1) times
			if(row === 0) break;
			pattern.get(row - 1, chn, m);
			do {
				pattern.set(row++, chn, m);
			} while(row < numRows && x--);
			break;
		case 2: // Copy note from row x
			if(row > x) pattern.set(row, chn, pattern.get(x, chn, m));
			row++;
			break;
		case 3: { // New note data
			m.clear();
			if(x & NOTE_NOTE) {
				const note = track.u8();
				m.note = note > 120 ? D.NOTE_KEYOFF : note;
			}
			if(x & NOTE_SAMPLE) m.instr = track.u8();
			const vol = x & NOTE_VOLUME ? track.u8() : 0, effects = x & NOTE_EFFECTS ? track.u8() : 0;
			const param1 = x & NOTE_PARAM1 ? track.u8() : 0, param2 = x & NOTE_PARAM2 ? track.u8() : 0;
			importCommands(m, vol, effects & 0x0F, effects >> 4, param1, param2);
			pattern.set(row++, chn, m);
			break;
		}
		}
	}
}

export function loadMDL(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(5) || !file.magic('DMDL')) return null;
	const version = file.u8();
	if(version >= 0x20) return null;
	const chunks = new Map<string, FileReader>();
	while(file.canRead(6)) {
		const id = file.str(2), chunk = file.chunk(file.u32());
		if(!chunks.has(id)) chunks.set(id, chunk);
	}
	/** Empty chunks are treated like missing ones. */
	const getChunk = (id: string): FileReader | null => {
		const chunk = chunks.get(id);
		return chunk?.length ? chunk.sub(0) : null;
	};

	const info = getChunk('IN');
	if(!info?.canRead(91)) return null;
	const title = info.str(32), composer = info.str(20), numOrders = info.u16(), restartPos = info.u16();
	const globalVol = info.u8(), speed = info.u8(), tempo = info.u8(), chnSetup = info.bytes(32);
	// In case any muted channels contain data, be sure that we import them as well.
	let numChannels = 0;
	chnSetup.forEach((c, i) => { if(!(c & 0x80)) numChannels = i + 1; });
	const patterns = getChunk('PA');
	if(patterns) numChannels = getPatternChannelCount(patterns.sub(0), numChannels, version);

	const snd = create(D.MOD_TYPE_MDL, Math.max(numChannels, 1));
	const behaviour = snd.m_playBehaviour;
	snd.m_SongFlags = D.SONG_ITCOMPATGXX;
	behaviour[D.kPerChannelGlobalVolSlide] = 1;
	behaviour[D.kApplyOffsetWithoutNote] = 1;
	behaviour[D.kPeriodsAreHertz] = 0;
	behaviour[D.kITVibratoTremoloPanbrello] = 0;
	behaviour[D.kITSCxStopsSample] = 0; // Gate effect in underbeat.mdl
	snd.formatName = 'Digitrakker';
	snd.formatType = 'mdl';
	snd.trackerName = 'Digitrakker ' + (version === 0x11 ? '3' // really could be 2.99b - close enough
		: version === 0x10 ? '2.3'
			: version === 0x00 ? '2.0 - 2.2b' // there was no 1.x release
				: '');
	snd.charset = 'cp437';
	snd.m_songName = spacePadded(title);
	snd.m_songArtist = decodeText(spacePadded(composer), 'cp437');
	snd.m_nDefaultGlobalVolume = globalVol + 1;
	snd.Order.setDefaultSpeed(Math.max(speed, 1));
	snd.Order.setDefaultTempoInt(Math.max(tempo, 4));
	if(info.canRead(numOrders)) snd.Order.assignBytes(info.bytes(numOrders));
	snd.Order.restartPos = restartPos;
	snd.ChnSettings.forEach((chn, i) => {
		chn.nPan = (chnSetup[i] & 0x7F) * 2;
		if(chn.nPan === 254) chn.nPan = 256;
		if(chnSetup[i] & 0x80) chn.dwFlags |= D.CHN_MUTE;
		chn.szName = spacePadded(info.str(8));
	});

	const message = getChunk('ME');
	if(message) snd.m_songMessage = readMessage(message, message.length, 'cr');

	const sampleInfo = getChunk('IS');
	if(sampleInfo) {
		const sampleData = getChunk('SA');
		const numSamples = sampleInfo.u8();
		for(let i = 0; i < numSamples; i++) {
			const index = sampleInfo.u8();
			if(index === 0 || !sampleInfo.canRead(32 + 8 + 2 + 12 + 2)) break;
			if(index > snd.m_nSamples) snd.setNumSamples(index);
			const smp = snd.Samples[index] = new ModSample();
			smp.set16BitCuePoints();
			smp.name = spacePadded(sampleInfo.str(32)).slice(0, D.MAX_SAMPLENAME - 1);
			smp.filename = spacePadded(sampleInfo.str(8));
			smp.nC5Speed = ((version < 0x10 ? sampleInfo.u16() : sampleInfo.u32()) * 2) >>> 0;
			smp.nLength = sampleInfo.u32();
			smp.nLoopStart = sampleInfo.u32();
			smp.nLoopEnd = sampleInfo.u32();
			if(smp.nLoopEnd !== 0) {
				smp.setFlag(D.CHN_LOOP);
				smp.nLoopEnd = (smp.nLoopEnd + smp.nLoopStart) >>> 0;
			}
			const volume = sampleInfo.u8(), flags = sampleInfo.u8();
			if(version < 0x10) smp.nVolume = volume;
			if(flags & 0x01) {
				smp.setFlag(D.CHN_16BIT);
				smp.nLength >>>= 1;
				smp.nLoopStart >>>= 1;
				smp.nLoopEnd >>>= 1;
			}
			smp.setFlag(D.CHN_PINGPONGLOOP, (flags & 0x02) !== 0);
			if(sampleData) readSample(smp, sampleData, { bits: flags & 0x01 ? 16 : 8, stereo: false, encoding: flags & 0x0C ? 'mdl' : 'signed' });
		}
	}

	const instruments = getChunk('II');
	if(instruments) {
		const [volEnvs, panEnvs, pitchEnvs] = ['VE', 'PE', 'FE'].map(id => {
			const chunk = getChunk(id);
			return chunk && readEnvelopes(chunk);
		});
		const numInstruments = instruments.u8();
		for(let i = 0; i < numInstruments; i++) {
			const [index, numSamples] = instruments.exact(2);
			if(index === 0 || !instruments.canRead(32 + 14 * numSamples)) {
				instruments.skip(32 + 14 * numSamples);
				continue;
			}
			while(snd.Instruments.length < index) snd.Instruments.push(null);
			const ins = snd.Instruments[index] = new ModInstrument();
			snd.m_nInstruments = Math.max(snd.m_nInstruments, index);
			ins.name = spacePadded(instruments.str(32)).slice(0, D.MAX_INSTRUMENTNAME - 1);
			let firstNote = 0;
			for(let s = 0; s < numSamples; s++) {
				const h = instruments.chunk(14);
				const smpNum = h.u8(), lastNote = Math.min(h.u8(), ins.Keyboard.length - 1), volume = h.u8(), volEnvFlags = h.u8();
				const panning = h.u8(), panEnvFlags = h.u8(), fadeout = h.u16();
				const vibSpeed = h.u8(), vibDepth = h.u8(), vibSweep = h.u8(), vibType = h.u8();
				h.skip(1);
				const freqEnvFlags = h.u8();
				if(smpNum === 0 || smpNum > snd.m_nSamples) continue;
				for(let n = firstNote; n <= lastNote; n++) ins.Keyboard[n] = smpNum;
				firstNote = lastNote + 1;
				copyEnvelope(ins.VolEnv, volEnvFlags, volEnvs);
				copyEnvelope(ins.PanEnv, panEnvFlags, panEnvs);
				copyEnvelope(ins.PitchEnv, freqEnvFlags, pitchEnvs);
				ins.nFadeOut = (fadeout + 1) >> 1;

				// Samples were already initialized above. Let's hope they are not going to be re-used with different volume / panning / vibrato...
				const smp = snd.Samples[smpNum];
				// This flag literally enables and disables the default volume of a sample. If you disable this flag,
				// the sample volume of a previously sample is re-used, even if you put an instrument number next to the note.
				if(volEnvFlags & 0x40) smp.nVolume = volume;
				else smp.setFlag(D.SMP_NODEFAULTVOLUME);
				smp.nPan = Math.min(panning * 2, 254);
				smp.nVibType = VIBRATO_TYPES[vibType & 3];
				smp.nVibDepth = (vibDepth + 3) >> 2;
				smp.nVibRate = vibSpeed;
				// Convert to IT-like vibrato sweep
				smp.nVibSweep = vibSweep ? clamp(muldivr(smp.nVibDepth, 256, vibSweep), 0, 255) : 255;
				if(panEnvFlags & 0x40) smp.setFlag(D.CHN_PANNING);
			}
		}
	}

	const trackChunk = getChunk('TR'), tracks: FileReader[] = [];
	if(trackChunk) {
		const numTracks = trackChunk.u16();
		for(let i = 1; i <= numTracks; i++) tracks[i] = trackChunk.chunk(trackChunk.u16());
	}
	if(patterns) {
		const numPats = patterns.u8();
		for(let pat = 0; pat < numPats; pat++) {
			let numChans = 32, numRows = 64, name = '';
			if(version >= 0x10) {
				const h = patterns.struct(18);
				numChans = h.u8();
				numRows = h.u8() + 1;
				name = spacePadded(h.str(16));
			}
			snd.insertPattern(pat, numRows).name = name;
			for(let chn = 0; chn < numChans; chn++) {
				const track = tracks[patterns.u16()];
				if(track && chn < snd.GetNumChannels()) readTrack(snd, pat, chn, track.sub(0));
			}
		}
	}
	const names = getChunk('PN');
	for(let i = 0; names && i < snd.Patterns.length && names.canRead(16); i++) {
		const name = spacePadded(names.str(16));
		if(snd.Patterns[i]) snd.Patterns[i]!.name = name;
	}
	return snd;
}
