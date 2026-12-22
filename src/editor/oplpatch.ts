// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// TypeScript port of mptrack/OPLInstrDlg.cpp.

import * as D from '../defs.ts';
import type { ModSample } from '../sample.ts';
import { clamp } from '../util.ts';
import { type SongDocument, fail } from './document.ts';

/** Parameters of an oscillator. All levels and times are larger for louder and longer sounds. */
export interface OPLOperator {
	/** Keeps the sustain level until the note is released; otherwise, the sound continues to fade out. */
	sustainNote: boolean;
	/** 0–15 (15 = slowest) */
	attack: number;
	decay: number;
	/** 0–15 (15 = loudest) */
	sustain: number;
	release: number;
	/** 0–63 (63 = loudest) */
	volume: number;
	/** Volume decrease for higher notes: 0–3 = 0, 1.5, 3 or 6 dB per octave */
	keyScaleLevel: number;
	/** Frequency factor 0–15; 0 = 0.5 */
	multiplier: number;
	/** Faster envelopes for higher notes */
	keyScaleRate: boolean;
	vibrato: boolean;
	tremolo: boolean;
	/** Index in {@link OPL_WAVEFORMS}; S3M only supports the first four. */
	waveform: number;
}
export interface OPLPatch {
	/** The first oscillator is heard directly instead of modulating the frequency of the second one. */
	additive: boolean;
	/** Self-modulation of the first oscillator, 0–7 */
	feedback: number;
	modulator: OPLOperator;
	carrier: OPLOperator;
}

export const OPL_WAVEFORMS = ['Sine', 'Half Sine', 'Absolute Sine', 'Pulse Sine', 'Sine (Even Periods)', 'Absolute Sine (Even Periods)', 'Square', 'Derived Square'] as const;
export const OPL_FEEDBACK_NAMES = ['Disabled', 'π / 16', 'π / 8', 'π / 4', 'π / 2', 'π', '2 π', '4 π'] as const;
export const OPL_KEY_SCALE_NAMES = ['Disabled', '1.5 dB / Octave', '3 dB / Octave', '6 dB / Octave'] as const;
/** Descriptions of the levels in dB */
export const oplVolumeText = (volume: number): string => `${((volume - 63) * 0.75).toFixed(2)} dB`;
export const oplSustainText = (sustain: number): string => `${sustain ? (sustain - 15) * 3 : -93} dB`;
export const oplMultiplierText = (multiplier: number): string => `x${multiplier || 0.5}`;

/** The two bits of the key scale level are swapped in the register; this is its own inverse. */
const swapBits = (v: number): number => ((v & 1) << 1) | ((v >> 1) & 1);

/** Reads the register values that are stored in the sample. `op` is 0 for the modulator and 1 for the carrier. */
function decodeOperator(data: Uint8Array, op: number): OPLOperator {
	const flags = data[op];
	return {
		sustainNote: !!(flags & 0x20), attack: 15 - (data[4 + op] >> 4), decay: 15 - (data[4 + op] & 0x0F), sustain: 15 - (data[6 + op] >> 4), release: 15 - (data[6 + op] & 0x0F),
		volume: 63 - (data[2 + op] & 0x3F), keyScaleLevel: swapBits(data[2 + op] >> 6), multiplier: flags & 0x0F,
		keyScaleRate: !!(flags & 0x10), vibrato: !!(flags & 0x40), tremolo: !!(flags & 0x80), waveform: data[8 + op] & 7,
	};
}
export const decodeOPLPatch = (data: Uint8Array): OPLPatch => ({
	additive: !!(data[10] & 1), feedback: (data[10] >> 1) & 7, modulator: decodeOperator(data, 0), carrier: decodeOperator(data, 1),
});

export function encodeOPLPatch(patch: OPLPatch): Uint8Array {
	const data = new Uint8Array(12), value = (v: number, max: number): number => clamp(Math.round(v), 0, max);
	[patch.modulator, patch.carrier].forEach((o, op) => {
		data[op] = value(o.multiplier, 15) | (o.keyScaleRate ? 0x10 : 0) | (o.sustainNote ? 0x20 : 0) | (o.vibrato ? 0x40 : 0) | (o.tremolo ? 0x80 : 0);
		data[2 + op] = (63 - value(o.volume, 63)) | (swapBits(value(o.keyScaleLevel, 3)) << 6);
		data[4 + op] = ((15 - value(o.attack, 15)) << 4) | (15 - value(o.decay, 15));
		data[6 + op] = ((15 - value(o.sustain, 15)) << 4) | (15 - value(o.release, 15));
		data[8 + op] = value(o.waveform, 7);
	});
	data[10] = (patch.additive ? 1 : 0) | (value(patch.feedback, 7) << 1);
	return data;
}

export const isOPLSample = (smp: ModSample): boolean => (smp.uFlags & D.CHN_ADLIB) !== 0;

/** Simple sine tone that a new OPL instrument starts with */
export function defaultOPLPatch(): OPLPatch {
	const operator: OPLOperator = {
		sustainNote: true, attack: 0, decay: 15, sustain: 15, release: 8, volume: 63, keyScaleLevel: 0, multiplier: 1, keyScaleRate: false, vibrato: false, tremolo: false, waveform: 0,
	};
	return { additive: false, feedback: 0, modulator: { ...operator, volume: 0 }, carrier: operator };
}

/** Turns a sample slot into an OPL instrument; a waveform in it is lost. */
export function createOPLSample(doc: SongDocument, index: number, patch: OPLPatch = defaultOPLPatch()): void {
	const smp = doc.snd.Samples[index];
	if(!smp || index < 1 || index > doc.snd.m_nSamples) fail(`Sample ${index} does not exist.`);
	if(!(doc.snd.m_nType & (D.MOD_TYPE_S3M | D.MOD_TYPE_MPT))) fail(`The ${doc.formatName} format does not support OPL instruments.`);
	doc.edit('Create OPL Instrument', `sample:${index}`, () => {
		smp.SetAdlib(true, encodeOPLPatch(patch));
		if(!smp.nC5Speed) smp.nC5Speed = 8363;
	});
}

/** Changes parameters of an OPL instrument. Playing notes only change with the next note. */
export function setOPLPatch(doc: SongDocument, index: number, patch: { additive?: boolean; feedback?: number; modulator?: Partial<OPLOperator>; carrier?: Partial<OPLOperator> }, merge?: string): void {
	const smp = doc.snd.Samples[index];
	if(!smp || !isOPLSample(smp)) fail(`Sample ${index} is not an OPL instrument.`);
	const old = decodeOPLPatch(smp.adlib);
	const next: OPLPatch = { ...old, ...patch, modulator: { ...old.modulator, ...patch.modulator }, carrier: { ...old.carrier, ...patch.carrier } };
	if(doc.snd.m_nType === D.MOD_TYPE_S3M && (next.modulator.waveform > 3 || next.carrier.waveform > 3)) fail('The S3M format only supports the first four waveforms.');
	doc.edit('Edit OPL Patch', `sample:${index}`, () => { smp.adlib = encodeOPLPatch(next); }, merge ? { merge } : undefined);
}
