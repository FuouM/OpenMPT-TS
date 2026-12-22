// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/InstrumentExtensions.cpp and the extension chunks read in soundlib/Load_it.cpp.

import * as D from '../defs.ts';
import type { InstrumentEnvelope, ModInstrument } from '../instrument.ts';
import type { SoundFile } from '../module.ts';
import { clamp, FileReader, muldivr, toInt8 } from '../util.ts';

type Reader = (ins: ModInstrument, file: FileReader, size: number) => void;

const int = (set: (ins: ModInstrument, value: number) => void, bytes = 1): Reader => (ins, file, size) => set(ins, file.sizedInt(size, bytes));
const signed = (set: (ins: ModInstrument, value: number) => void): Reader => (ins, file, size) => set(ins, toInt8(file.sizedInt(size, 1)));

function resize(env: InstrumentEnvelope, size: number): void {
	size = Math.min(size, D.MAX_ENVPOINTS);
	env.nodes.length = Math.min(env.nodes.length, size);
	while(env.nodes.length < size) env.nodes.push({ tick: 0, value: 0 });
}

function envelopeFields(get: (ins: ModInstrument) => InstrumentEnvelope, loop: string, sustain: string, ticks: string, values: string, length: string, release: string, flags: string): Record<string, Reader> {
	const isPitch = flags === 'PFLG';
	return {
		[`${loop}LS`.padEnd(4, '.')]: int((i, v) => (get(i).nLoopStart = v)),
		[`${loop}LE`.padEnd(4, '.')]: int((i, v) => (get(i).nLoopEnd = v)),
		[`${sustain}SB`.padEnd(4, '.')]: int((i, v) => (get(i).nSustainStart = v)),
		[`${sustain}SE`.padEnd(4, '.')]: int((i, v) => (get(i).nSustainEnd = v)),
		[ticks]: (ins, file, size) => {
			const nodes = get(ins).nodes;
			for(let i = 0; i < Math.min(nodes.length, size >> 1); i++) nodes[i].tick = file.u16();
		},
		[values]: (ins, file, size) => {
			const nodes = get(ins).nodes;
			for(let i = 0; i < Math.min(nodes.length, size); i++) nodes[i].value = file.u8();
		},
		[length]: int((i, v) => resize(get(i), v), 4),
		[release]: int((i, v) => (get(i).nReleaseNode = v)),
		[flags]: int((i, v) => {
			const env = get(i);
			env.setFlag(D.ENV_ENABLED, (v & 0x01) !== 0);
			env.setFlag(D.ENV_LOOP, (v & 0x02) !== 0);
			env.setFlag(D.ENV_SUSTAIN, (v & 0x04) !== 0);
			env.setFlag(D.ENV_CARRY, (v & 0x08) !== 0);
			env.setFlag(D.ENV_FILTER, isPitch && (v & 0x10) !== 0);
		}, 4),
	};
}

function convertInstrumentFlags(ins: ModInstrument, flags: number): void {
	const set = (env: InstrumentEnvelope, enabled: number, sustain: number, loop: number, carry: number): void => {
		env.setFlag(D.ENV_ENABLED, (flags & enabled) !== 0);
		env.setFlag(D.ENV_SUSTAIN, (flags & sustain) !== 0);
		env.setFlag(D.ENV_LOOP, (flags & loop) !== 0);
		env.setFlag(D.ENV_CARRY, (flags & carry) !== 0);
	};
	set(ins.VolEnv, 0x0001, 0x0002, 0x0004, 0x0800);
	set(ins.PanEnv, 0x0008, 0x0010, 0x0020, 0x1000);
	set(ins.PitchEnv, 0x0040, 0x0080, 0x0100, 0x2000);
	ins.PitchEnv.setFlag(D.ENV_FILTER, (flags & 0x0400) !== 0);
	ins.dwFlags = (flags & 0x0200 ? D.INS_SETPANNING : 0) | (flags & 0x4000 ? D.INS_MUTE : 0);
}

const INSTRUMENT_FIELDS: Readonly<Record<string, Reader>> = {
	...envelopeFields(i => i.VolEnv, 'V', 'V', 'VP[.', 'VE[.', 'VE..', 'VERN', 'VFLG'),
	...envelopeFields(i => i.PanEnv, 'P', 'P', 'PP[.', 'PE[.', 'PE..', 'AERN', 'AFLG'),
	...envelopeFields(i => i.PitchEnv, 'Pi', 'Pi', 'PiP[', 'PiE[', 'PiE.', 'PERN', 'PFLG'),
	'FO..': int((i, v) => (i.nFadeOut = v), 4),
	'GV..': int((i, v) => (i.nGlobalVol = v), 4),
	'P...': int((i, v) => (i.nPan = v), 4),
	'NNA.': int((i, v) => (i.nNNA = v)),
	'DCT.': int((i, v) => (i.nDCT = v)),
	'DNA.': int((i, v) => (i.nDNA = v)),
	'PS..': int((i, v) => (i.nPanSwing = v)),
	'VS..': int((i, v) => (i.nVolSwing = v)),
	'IFC.': int((i, v) => (i.nIFC = v)),
	'IFR.': int((i, v) => (i.nIFR = v)),
	'MB..': int((i, v) => (i.wMidiBank = v), 2),
	'MP..': int((i, v) => (i.nMidiProgram = v)),
	'MC..': int((i, v) => (i.nMidiChannel = v)),
	'PPS.': signed((i, v) => (i.nPPS = v)),
	'PPC.': int((i, v) => (i.nPPC = v)),
	'MiP.': int((i, v) => (i.nMixPlug = v)),
	'VR..': int((i, v) => (i.nVolRampUp = v), 2),
	'CS..': int((i, v) => (i.nCutSwing = v)),
	'RS..': int((i, v) => (i.nResSwing = v)),
	'FM..': int((i, v) => (i.filterMode = v)),
	'MPWD': signed((i, v) => (i.midiPWD = v)),
	'dF..': int(convertInstrumentFlags, 4),
	'NM[.': (ins, file, size) => { for(let i = 0; i < Math.min(size, 128); i++) ins.NoteMap[i] = file.u8(); },
	'n[..': (ins, file, size) => { ins.name = file.str(size).split('\0')[0].slice(0, 31); },
	'fn[.': (ins, file, size) => { ins.filename = file.str(size).split('\0')[0].slice(0, 31); },
	'R...': int((i, v) => { if(v < D.SRCMODE_DEFAULT) i.resampling = v; }, 4),
	'PTTL': int((i, v) => (i.pitchToTempoLock = v * D.TEMPO_FRACT + (i.pitchToTempoLock % D.TEMPO_FRACT)), 2),
	'PTTF': int((i, v) => (i.pitchToTempoLock = i.pitchToTempoLock - (i.pitchToTempoLock % D.TEMPO_FRACT) + v), 2),
};

/**
 * Codes are 32-bit numbers, so most of them are stored byte-reversed. Newer ones are stored as they are.
 * Returns null at the end of the block.
 */
function readCode(file: FileReader, literal: readonly string[]): string | null {
	const raw = file.str(4);
	const bytes = [...raw].map(c => c.charCodeAt(0));
	if(raw === '228\x04' || raw === 'STPM' || bytes.some(b => b & 0x80) || !bytes.some(b => b & 0x60)) {
		file.skipBack(4);
		return null;
	}
	return literal.includes(raw) ? raw : [...raw].reverse().join('');
}

export function loadExtendedInstrumentProperties(snd: SoundFile, file: FileReader): boolean {
	if(!file.magic('XTPM')) return false;
	while(file.canRead(6)) {
		const code = readCode(file, ['PTTF']);
		if(code === null) break;
		const size = file.u16();
		for(let i = 1; i <= snd.m_nInstruments; i++) {
			const chunk = file.chunk(size), ins = snd.Instruments[i];
			if(ins && chunk.length === size) INSTRUMENT_FIELDS[code]?.(ins, chunk, size);
		}
	}
	return true;
}

/** Sets the state of a channel from the initial panning and volume bytes of an IT file. */
export function setInitialChannelState(snd: SoundFile, channel: number, pan: number, volume: number): void {
	const chn = snd.ChnSettings[channel];
	chn.nVolume = volume;
	chn.dwFlags = pan & 0x80 ? D.CHN_MUTE : 0;
	pan &= 0x7F;
	if(pan <= 64) chn.nPan = pan * 4;
	if(pan === 100) chn.dwFlags |= D.CHN_SURROUND;
}

export function loadExtendedSongProperties(snd: SoundFile, file: FileReader, ignoreChannelCount: boolean): boolean {
	if(!file.magic('STPM')) return false;
	const behaviour = snd.m_playBehaviour, order = snd.Order;
	behaviour.fill(0);
	while(file.canRead(7)) {
		const code = readCode(file, ['DTFR', 'RSMP', 'AUTH', 'CUES', 'SWNG']);
		if(code === null) break;
		const size = file.u16();
		if(!file.canRead(size)) break;
		const chunk = file.chunk(size);
		const value = (bytes = 4): number => chunk.sizedInt(size, bytes);
		switch(code) {
		case 'DT..': order.defaultTempo = value() * D.TEMPO_FRACT + (order.defaultTempo % D.TEMPO_FRACT); break;
		case 'DTFR': order.defaultTempo = order.defaultTempo - (order.defaultTempo % D.TEMPO_FRACT) + value(); break;
		case 'RPB.': snd.m_nDefaultRowsPerBeat = value(); break;
		case 'RPM.': snd.m_nDefaultRowsPerMeasure = value(); break;
		case 'C...': if(!ignoreChannelCount) snd.setNumChannels(Math.max(value(2), snd.GetNumChannels())); break;
		case 'TM..': snd.m_nTempoMode = value(1); break;
		case 'PMM.': snd.m_nMixLevels = value(1); break;
		case 'CWV.': snd.m_dwCreatedWithVersion = value(); break;
		case 'LSWV': snd.m_dwLastSavedWithVersion = value() || snd.m_dwLastSavedWithVersion; break;
		case 'SPA.': snd.m_nSamplePreAmp = value(); break;
		case 'DGV.': snd.m_nDefaultGlobalVolume = value(); break;
		case 'RP..': if(snd.m_nType !== D.MOD_TYPE_XM) order.restartPos = value(2); break;
		case 'RSMP': {
			const mode = value(1);
			snd.m_nResampling = mode < D.SRCMODE_DEFAULT ? mode : D.SRCMODE_DEFAULT;
			break;
		}
		case 'AUTH': snd.m_songArtist = new TextDecoder().decode(chunk.data).replace(/[\0 ]+$/, ''); break;
		case 'ChnS':
			if(size <= (D.MAX_BASECHANNELS - 64) * 2 && size % 2 === 0 && snd.m_nType === D.MOD_TYPE_IT) {
				const inFile = 64 + size / 2;
				if(!ignoreChannelCount) snd.setNumChannels(clamp(snd.GetNumChannels(), inFile, D.MAX_BASECHANNELS));
				for(let chn = 64; chn < Math.min(inFile, snd.GetNumChannels()); chn++) {
					const pan = chunk.u8(), volume = chunk.u8();
					if(pan === 0xFF) continue;
					snd.ChnSettings[chn].nPan = 128;
					setInitialChannelState(snd, chn, pan, volume);
				}
			}
			break;
		case 'CUES':
			if(size > 2) {
				const index = chunk.u16();
				if(index > 0 && index <= snd.m_nSamples) {
					const cues = snd.Samples[index].cues;
					for(let i = 0; i < cues.length; i++) cues[i] = chunk.canRead(4) ? chunk.u32() : D.MAX_SAMPLE_LENGTH;
				}
			}
			break;
		case 'SWNG':
			if(size > 2) snd.m_tempoSwing = normalizeSwing(Array.from({ length: Math.min(chunk.u16(), chunk.bytesLeft >> 2) }, () => chunk.u32()));
			break;
		case 'MSF.':
			behaviour.fill(0);
			for(let bit = 0; bit < size * 8 && bit < behaviour.length; bit++) behaviour[bit] = (chunk.data[bit >> 3] >> (bit & 7)) & 1;
			break;
		}
	}
	const { tempoMin, tempoMax } = snd.specs;
	order.defaultTempo = clamp(order.defaultTempo, tempoMin * D.TEMPO_FRACT, tempoMax * D.TEMPO_FRACT);
	if(snd.m_nTempoMode > D.TempoMode.Modern) snd.m_nTempoMode = D.TempoMode.Classic;
	if(snd.m_nMixLevels > D.MixLevels.CompatibleFT2) snd.m_nMixLevels = D.MixLevels.Original;
	return true;
}

function normalizeSwing(swing: number[]): number[] {
	const UNITY = 0x1000000;
	if(!swing.length) return swing;
	swing = swing.map(v => clamp(v, UNITY / 4, UNITY * 4));
	const average = Math.trunc(swing.reduce((a, b) => a + b, 0) / swing.length);
	swing = swing.map(v => muldivr(v, UNITY, average));
	swing[0] += UNITY * swing.length - swing.reduce((a, b) => a + b, 0);
	return swing;
}

/** Skips the plugin configuration. */
export function skipMixPlugins(snd: SoundFile, file: FileReader, ignoreChannelCount: boolean): { found: boolean; isBeRoTracker: boolean } {
	let found = false, isBeRoTracker = false;
	while(file.canRead(9)) {
		const code = file.str(4), size = file.u32();
		if(['IMPI', 'IMPS', 'XTPM', 'STPM'].includes(code) || !file.canRead(size)) {
			file.skipBack(8);
			break;
		}
		file.skip(size);
		if(code === 'CHFX') {
			if(!ignoreChannelCount) snd.setNumChannels(Math.max(size >> 2, snd.GetNumChannels()));
			found = true;
		} else if(code === 'MODU') {
			isBeRoTracker = true;
			snd.m_dwLastSavedWithVersion = 0;
		}
	}
	return { found, isBeRoTracker };
}

export type LineEnding = 'cr' | 'lf' | 'crlf' | 'mixed' | 'auto';

/** Reads a song message and normalises its line endings to \n (SongMessage::Read). */
export function readMessage(file: FileReader, length: number, lineEnding: LineEnding = 'auto'): string {
	const text = file.str(Math.min(length, file.bytesLeft)).replace(/\0+$/, '');
	if(lineEnding === 'auto') {
		const count = (re: RegExp): number => text.match(re)?.length ?? 0;
		const cr = count(/\r/g), lf = count(/\n/g), crlf = count(/\r\n/g);
		lineEnding = cr === lf && cr === crlf ? 'crlf' : cr && !lf ? 'cr' : !cr && lf ? 'lf' : 'mixed';
	}
	let out = '';
	for(let i = 0; i < text.length; i++) {
		const c = text[i];
		if(c === '\r') {
			out += lineEnding === 'lf' ? ' ' : '\n';
			if(lineEnding === 'crlf') i++; // skip the LF
		} else if(c === '\n') {
			out += lineEnding === 'cr' || lineEnding === 'crlf' ? ' ' : '\n';
		} else {
			out += c === '\0' ? ' ' : c;
		}
	}
	return out;
}

/** Reads a song message made of lines with a fixed length, which are separated by `padding` bytes. */
export function readFixedLineMessage(file: FileReader, length: number, lineLength: number, padding = 0): string {
	const text = file.str(Math.min(length, file.bytesLeft));
	let out = '';
	for(let pos = 0; pos < text.length; pos += lineLength + padding) out += text.slice(pos, pos + lineLength).replace(/[\0\r\n]/g, ' ') + '\n';
	return out;
}

export function readNames(file: FileReader, size: number): string[] {
	const chunk = file.chunk(file.u32());
	const names: string[] = [];
	while(chunk.canRead(size)) names.push(chunk.str(size).split('\0')[0]);
	return names;
}

