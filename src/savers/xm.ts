// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of the writing parts of soundlib/Load_xm.cpp and soundlib/XMTools.cpp.

import * as D from '../defs.ts';
import type { InstrumentEnvelope, ModInstrument } from '../instrument.ts';
import { ModCommand, type Pattern } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { ModSample } from '../sample.ts';
import { clamp, muldivr } from '../util.ts';
import { modSaveCommand } from './commands.ts';
import { messageBytes, writeChannelNames, writeInstrumentExtensions, writeMixPlugins, writePatternNames, writeSongExtensions } from './extensions.ts';
import { writeSample } from './sample.ts';
import { isEmptyCommand, numPatterns, SAVE_TRACKER_NAME, type SaveOptions, Writer } from './writer.ts';

const HEADER_SIZE = 80, INSTRUMENT_HEADER_SIZE = 33, INSTRUMENT_DATA_SIZE = 230, SAMPLE_HEADER_SIZE = 40;
const NOTE_COUNT = 96, KEY_OFF = 97;
const ENVELOPE_NODES = 12;
const COMPAT_CHANNELS = 32, COMPAT_SAMPLES = 16, EXTENDED_SAMPLES = 32;
const PATTERN_BREAK = 0x0D;

const VOLUME_COMMANDS: Readonly<Record<number, number>> = {
	[D.VOLCMD_VOLSLIDEDOWN]: 0x60,
	[D.VOLCMD_VOLSLIDEUP]: 0x70,
	[D.VOLCMD_FINEVOLDOWN]: 0x80,
	[D.VOLCMD_FINEVOLUP]: 0x90,
	[D.VOLCMD_VIBRATOSPEED]: 0xA0,
	[D.VOLCMD_VIBRATODEPTH]: 0xB0,
	[D.VOLCMD_PANSLIDELEFT]: 0xD0,
	[D.VOLCMD_PANSLIDERIGHT]: 0xE0,
	[D.VOLCMD_TONEPORTAMENTO]: 0xF0,
};

function volumeColumn(m: ModCommand, compat: boolean): number {
	switch(m.volcmd) {
	case D.VOLCMD_VOLUME: return (0x10 + m.vol) & 0xFF;
	case D.VOLCMD_PANNING: return Math.min((0xC0 + (m.vol >> 2)) & 0xFF, 0xCF);
	}
	// These are ignored by FT2 without a parameter.
	if(compat && m.vol === 0 && m.volcmd !== D.VOLCMD_VIBRATODEPTH && m.volcmd !== D.VOLCMD_TONEPORTAMENTO && m.volcmd !== D.VOLCMD_PANSLIDELEFT) return 0;
	const base = VOLUME_COMMANDS[m.volcmd];
	return base === undefined ? 0 : base | (m.vol & 0x0F);
}

function packPattern(snd: SoundFile, pattern: Pattern, extraChannel: boolean, compat: boolean): number[] {
	const out: number[] = [];
	const { numRows, numChannels } = pattern;
	const writeChannels = compat ? Math.min(numChannels, COMPAT_CHANNELS) : numChannels;
	const m = new ModCommand();
	let isEmpty = true;
	for(let row = 0; row < numRows; row++) {
		for(let chn = 0; chn < writeChannels; chn++) {
			pattern.get(row, chn, m);
			let [command, param] = modSaveCommand(snd, m, true, compat);
			let note = m.note - 12;
			if(m.note >= D.NOTE_MIN_SPECIAL) note = KEY_OFF;
			else if(note < D.NOTE_MIN || note >= D.NOTE_MIN + NOTE_COUNT) note = 0;
			const vol = volumeColumn(m, compat);
			if(!isEmptyCommand(m)) isEmpty = false;
			// Completely empty patterns always have 64 rows in FT2, so add a break to row 0 to keep the real size.
			if(isEmpty && numRows !== 64 && row === numRows - 1 && chn === numChannels - 1) {
				command = PATTERN_BREAK;
				param = 0;
			}
			if(note && m.instr && vol >= 0x10 && command && param) {
				out.push(note, m.instr, vol, command, param);
				continue;
			}
			out.push(0x80 | (note ? 1 : 0) | (m.instr ? 2 : 0) | (vol >= 0x10 ? 4 : 0) | (command ? 8 : 0) | (param ? 16 : 0));
			if(note) out.push(note);
			if(m.instr) out.push(m.instr);
			if(vol >= 0x10) out.push(vol);
			if(command) out.push(command);
			if(param) out.push(param);
		}
		if(extraChannel) out.push(0x80);
	}
	if(isEmpty && numRows === 64) return [];
	if(out.length > 0xFFFF) out.length = 0xFFFF;
	return out;
}

function writeEnvelopeNodes(f: Writer, env: InstrumentEnvelope | undefined, maxValue: number): void {
	for(let i = 0; i < ENVELOPE_NODES; i++) {
		const node = env?.nodes[i];
		f.u16(Math.min(node?.tick ?? 0, 0xFFFF));
		f.u16(Math.min(node?.value ?? 0, maxValue));
	}
}

/** Lists the samples of an instrument that are reachable in XM, up to the given number. */
export function sampleList(ins: ModInstrument, maxSamples: number): number[] {
	const list = new Set<number>();
	for(const smp of ins.Keyboard.subarray(12, 12 + NOTE_COUNT)) if(smp && list.size < maxSamples) list.add(smp);
	return [...list];
}

/** Writes the 230 bytes of the instrument header that are only present if there are samples or MIDI settings. */
export function writeInstrumentData(f: Writer, snd: SoundFile, ins: ModInstrument | null, samples: readonly number[], vibratoSample: ModSample | null): void {
	for(let i = 0; i < NOTE_COUNT; i++) f.u8(ins ? Math.max(samples.indexOf(ins.Keyboard[i + 12]), 0) : 0);
	writeEnvelopeNodes(f, ins?.VolEnv, 64);
	writeEnvelopeNodes(f, ins?.PanEnv, 63);
	const envelopes = [ins?.VolEnv, ins?.PanEnv];
	for(const env of envelopes) f.u8(Math.min(env?.nodes.length ?? 0, ENVELOPE_NODES));
	for(const env of envelopes) for(const point of [env?.nSustainStart, env?.nLoopStart, env?.nLoopEnd]) f.u8(Math.min(point ?? 0, ENVELOPE_NODES));
	for(const env of envelopes) {
		const flags = env?.dwFlags ?? 0;
		f.u8((flags & D.ENV_ENABLED ? 1 : 0) | (flags & D.ENV_SUSTAIN ? 2 : 0) | (flags & D.ENV_LOOP ? 4 : 0));
	}
	const smp = vibratoSample;
	let sweep = smp?.nVibSweep ?? 0;
	if(smp && smp.nVibDepth | smp.nVibRate && snd.m_nType !== D.MOD_TYPE_XM) sweep = sweep ? Math.min(muldivr(smp.nVibDepth, 256, sweep), 255) : 255;
	f.write([smp?.nVibType ?? 0, sweep, smp?.nVibDepth ?? 0, smp?.nVibRate ?? 0]);
	f.u16(Math.min(ins?.nFadeOut ?? 0, 32767));
	f.u8(ins?.nMidiChannel ? 1 : 0);
	f.u8(ins && ins.nMidiChannel && ins.nMidiChannel !== D.MidiMappedChannel ? ins.nMidiChannel - D.MidiFirstChannel : 0);
	f.u16(ins?.nMidiProgram ? ins.nMidiProgram - 1 : 0);
	f.u16(Math.min(ins?.midiPWD ?? 0, 36));
	f.zeros(16);
}

export function writeSampleHeader(f: Writer, snd: SoundFile, smp: ModSample, compat: boolean): void {
	let transpose = smp;
	if(!(snd.m_nType & (D.MOD_TYPE_MOD | D.MOD_TYPE_XM))) {
		transpose = new ModSample();
		transpose.nC5Speed = smp.nC5Speed;
		transpose.frequencyToTranspose();
	}
	const isStereo = smp.numChannels === 2 && !compat;
	const frameSize = (smp.is16Bit ? 2 : 1) * (isStereo ? 2 : 1);
	f.u32(smp.nLength * frameSize);
	f.u32(smp.nLoopStart * frameSize);
	f.u32((smp.nLoopEnd - smp.nLoopStart) * frameSize);
	f.u8(Math.min(smp.nVolume >> 2, 64));
	f.u8(transpose.nFineTune);
	f.u8((smp.uFlags & D.CHN_PINGPONGLOOP ? 2 : smp.uFlags & D.CHN_LOOP ? 1 : 0) | (smp.is16Bit ? 0x10 : 0) | (isStereo ? 0x20 : 0));
	f.u8(Math.min(smp.nPan, 255));
	f.u8(transpose.RelativeTone);
	f.u8(0);
	f.field(smp.name, 22, ' ');
}

function writeInstruments(f: Writer, snd: SoundFile, compat: boolean): void {
	const maxSamples = compat ? COMPAT_SAMPLES : EXTENDED_SAMPLES;
	const { m_nInstruments, m_nSamples } = snd;
	const assigned = new Set<number>();
	for(let i = 1; i <= m_nInstruments; i++) for(const smp of snd.Instruments[i]?.Keyboard ?? []) assigned.add(smp);

	for(let i = 1; i <= (m_nInstruments || m_nSamples); i++) {
		const ins = m_nInstruments ? snd.Instruments[i] : null;
		let samples: number[] = m_nInstruments ? [] : [i];
		if(ins) {
			samples = sampleList(ins, maxSamples);
			// FT2 completely ignores the MIDI settings if there isn't at least one (empty) sample.
			if(!samples.length && compat && ins.nMidiChannel) samples.push(0);
		}
		const vibratoSample = samples.length && samples[0] <= m_nSamples ? snd.Samples[samples[0]] : null;
		const instrumentSamples = samples.slice();
		// Samples that don't belong to any instrument are added to the instrument that uses the sample before them.
		for(let smp of ins ? instrumentSamples : []) {
			while(++smp <= m_nSamples && !assigned.has(smp) && samples.length < maxSamples) {
				assigned.add(smp);
				samples.push(smp);
			}
		}

		const hasData = samples.length > 0 || (ins !== null && ins.nMidiChannel !== 0);
		f.u32(INSTRUMENT_HEADER_SIZE + (hasData ? INSTRUMENT_DATA_SIZE : 0));
		if(ins) f.field(ins.name, 22, ' ');
		else f.zeros(22);
		f.u8(ins?.nMidiProgram ?? 0);
		f.u16(samples.length);
		f.u32(samples.length ? SAMPLE_HEADER_SIZE : 0);
		if(hasData) writeInstrumentData(f, snd, ins, instrumentSamples, vibratoSample);

		for(const smp of samples) {
			if(smp <= m_nSamples) {
				writeSampleHeader(f, snd, snd.Samples[smp], compat);
			} else {
				f.zeros(SAMPLE_HEADER_SIZE - 22);
				f.field('', 22, ' ');
			}
		}
		for(const index of samples) {
			if(index > m_nSamples) continue;
			const smp = snd.Samples[index];
			writeSample(f, smp, { bits: smp.is16Bit ? 16 : 8, stereo: smp.numChannels === 2 && !compat, encoding: 'delta' });
		}
	}
}

/** Saves a module in the Fasttracker 2 format, including the extensions of OpenMPT unless `compat` is set. */
export function saveXM(snd: SoundFile, { compat = false }: SaveOptions = {}): Uint8Array {
	const f = new Writer();
	const order = snd.Order, numChannels = snd.GetNumChannels();
	// FT2 only supports even channel counts.
	const extraChannel = numChannels % 2 !== 0 && numChannels < 32;

	// Separator and skip markers are not supported.
	let orders = order.orders.slice(0, order.lengthTailTrimmed()).filter(pat => pat <= 0xFF);
	if(compat) orders = orders.slice(0, 256);
	const patternCount = orders.reduce((max, pat) => Math.max(max, pat + 1), numPatterns(snd));
	const orderListSize = compat ? 256 : orders.length;

	f.str('Extended Module: ');
	f.field(snd.m_songName, 20, ' ');
	f.u8(0x1A);
	f.field(SAVE_TRACKER_NAME, 20, ' ');
	f.u16(0x0104);
	f.u32(HEADER_SIZE - 60 + orderListSize);
	f.u16(orders.length);
	f.u16(order.restartPos);
	f.u16(compat ? Math.min(numChannels + (extraChannel ? 1 : 0), COMPAT_CHANNELS) : numChannels + (extraChannel ? 1 : 0));
	f.u16(patternCount);
	f.u16(snd.m_nInstruments || snd.m_nSamples);
	f.u16((snd.m_SongFlags & D.SONG_LINEARSLIDES ? 1 : 0) | (snd.m_SongFlags & D.SONG_EXFILTERRANGE && !compat ? 0x1000 : 0));
	f.u16(clamp(order.defaultSpeed, 1, 31));
	f.u16(Math.min(Math.trunc(order.defaultTempo / D.TEMPO_FRACT), 0xFFFF));
	f.write(orders);
	f.zeros(orderListSize - orders.length);

	for(let pat = 0; pat < patternCount; pat++) {
		const pattern = snd.Patterns[pat];
		const packed = pattern ? packPattern(snd, pattern, extraChannel, compat) : [];
		f.u32(9);
		f.u8(0);
		f.u16(pattern?.numRows ?? 64);
		f.u16(packed.length);
		f.write(packed);
	}
	writeInstruments(f, snd, compat);
	if(compat) return f.bytes();

	const message = messageBytes(snd);
	if(message) {
		f.str('text');
		f.u32(message.length);
		f.str(message);
	}
	if(!snd.m_MidiCfg.isDefault()) {
		const config = snd.m_MidiCfg.serialize();
		f.str('MIDI');
		f.u32(config.length);
		f.write(config);
	}
	writePatternNames(f, snd);
	writeChannelNames(f, snd);
	writeMixPlugins(f, snd);
	if(snd.m_nInstruments) writeInstrumentExtensions(f, snd, D.MOD_TYPE_XM);
	writeSongExtensions(f, snd);
	return f.bytes();
}
/** Saves a module in the Fasttracker 2 format without any extensions of OpenMPT. */
export const saveCompatXM = (snd: SoundFile): Uint8Array => saveXM(snd, { compat: true });
