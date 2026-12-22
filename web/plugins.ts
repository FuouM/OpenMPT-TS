// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// Names and units of the parameters of the built-in plugins, from soundlib/plugins/.

import type { MixPluginSlot } from '../src/mixplugin.ts';
import type { App } from './app.ts';

export interface PluginParameter {
	name: string;
	/** Text for a value between 0 and 1 */
	format: (v: number) => string;
	/** Highest number of a parameter that only has whole numbers, which are divided by `scale` (default: `steps`) */
	steps?: number;
	scale?: number;
}
export interface PluginDescription { name: string; label: string; id1: number; id2: number; parameters: readonly PluginParameter[] }

const fourCC = (s: string): number => (s.charCodeAt(0) | (s.charCodeAt(1) << 8) | (s.charCodeAt(2) << 16) | (s.charCodeAt(3) << 24)) >>> 0;
const DMO = 0x44584D4F;

const percent = (name: string): PluginParameter => ({ name, format: v => `${(v * 100).toFixed(1)}%` });
const signedPercent = (name: string): PluginParameter => ({ name, format: v => `${(v * 200 - 100).toFixed(1)}%` });
const linear = (name: string, unit: string, min: number, range: number, digits = 1): PluginParameter => ({ name, format: v => `${(min + range * v).toFixed(digits)} ${unit}` });
const choice = (name: string, ...values: string[]): PluginParameter => ({ name, steps: values.length - 1, format: v => values[Math.round(v * (values.length - 1))] });
const PHASES = ['−180°', '−90°', '0°', '90°', '180°'];

export const PLUGINS: readonly PluginDescription[] = [
	{ name: 'Chorus', label: 'Chorus', id1: DMO, id2: 0xEFE6629C, parameters: [
		percent('Wet / Dry Mix'), percent('Depth'), linear('Frequency', 'Hz', 0, 10, 2), choice('Wave Shape', 'Triangle', 'Sine'), choice('Phase', ...PHASES), signedPercent('Feedback'), linear('Delay', 'ms', 0, 20)] },
	{ name: 'Compressor', label: 'Compressor', id1: DMO, id2: 0xEF011F79, parameters: [
		linear('Gain', 'dB', -60, 120), linear('Attack', 'ms', 0.01, 499.99, 2), linear('Release', 'ms', 50, 2950, 0), linear('Threshold', 'dB', -60, 60), linear('Ratio', ': 1', 1, 99), linear('Predelay', 'ms', 0, 4, 2)] },
	{ name: 'Distortion', label: 'Distortion', id1: DMO, id2: 0xEF114C90, parameters: [
		linear('Gain', 'dB', -60, 60), percent('Edge'), linear('Pre-Lowpass Cutoff', 'Hz', 100, 7900, 0), linear('Post-EQ Centre', 'Hz', 100, 7900, 0), linear('Post-EQ Bandwidth', 'Hz', 100, 7900, 0)] },
	{ name: 'Echo', label: 'Echo', id1: DMO, id2: 0xEF3E932C, parameters: [
		percent('Wet / Dry Mix'), percent('Feedback'), linear('Left Delay', 'ms', 1, 1999, 0), linear('Right Delay', 'ms', 1, 1999, 0), choice('Swap Channels', 'No', 'Yes')] },
	{ name: 'Flanger', label: 'Flanger', id1: DMO, id2: 0xEFCA3D92, parameters: [
		percent('Wet / Dry Mix'), choice('Wave Shape', 'Triangle', 'Sine'), linear('Frequency', 'Hz', 0, 10, 2), percent('Depth'), choice('Phase', ...PHASES), signedPercent('Feedback'), linear('Delay', 'ms', 0, 4, 2)] },
	{ name: 'Gargle', label: 'Gargle', id1: DMO, id2: 0xDAFD8210, parameters: [{ name: 'Rate', format: v => `${Math.round(999 * v) + 1} Hz` }, choice('Wave Shape', 'Triangle', 'Square')] },
	{ name: 'I3DL2Reverb', label: 'I3DL2 Reverb', id1: DMO, id2: 0xEF985E71, parameters: [
		linear('Room', 'dB', -100, 100), linear('Room High Frequencies', 'dB', -100, 100), linear('Room Rolloff', '', 0, 10), linear('Decay Time', 's', 0.1, 19.9, 2), linear('Decay HF Ratio', '', 0.1, 1.9, 2),
		linear('Reflections', 'dB', -100, 110), linear('Reflections Delay', 's', 0, 0.3, 3), linear('Reverb', 'dB', -100, 120), linear('Reverb Delay', 's', 0, 0.1, 3), percent('Diffusion'), percent('Density'),
		linear('HF Reference', 'Hz', 20, 19980, 0), choice('Quality', 'Low', 'Low (stereo)', 'High', 'High (stereo)')] },
	{ name: 'ParamEq', label: 'Parametric Equalizer', id1: DMO, id2: 0x120CED89, parameters: [linear('Centre', 'Hz', 80, 15920, 0), linear('Bandwidth', 'semitones', 1, 35), linear('Gain', 'dB', -15, 30)] },
	{ name: 'WavesReverb', label: 'Waves Reverb', id1: DMO, id2: 0x87FC0268, parameters: [linear('Input Gain', 'dB', -96, 96), linear('Reverb Mix', 'dB', -96, 96), linear('Reverb Time', 'ms', 0.001, 2999.999, 1), linear('HF Decay Ratio', '', 0.001, 0.998, 3)] },
	{ name: 'DigiBooster Pro Echo', label: 'DigiBooster Pro Echo', id1: fourCC('DBM0'), id2: fourCC('Echo'), parameters: [{ name: 'Delay', format: v => `${Math.round(v * 255) * 2} ms` }, percent('Feedback'), percent('Wet / Dry Ratio'), percent('Cross Echo')] },
	{ name: 'LFO', label: 'LFO (controls another plugin)', id1: fourCC('OMPT'), id2: fourCC('LFO '), parameters: [
		percent('Amplitude'), signedPercent('Offset'), { name: 'Frequency', format: v => `${(0.25 * 2 ** (v * 8) - 0.25).toFixed(3)} Hz` }, choice('Tempo Sync', 'Off', 'On'), { name: 'Waveform', steps: 5, scale: 32, format: v => ['Sine', 'Triangle', 'Saw', 'Square', 'Noise', 'Smooth Noise'][Math.round(v * 32)] ?? '' },
		choice('Polarity', 'Normal', 'Inverted'), choice('Bypassed', 'No', 'Yes'), choice('Loop Mode', 'Looped', 'One-shot')] },
	{ name: 'SymMOD Echo', label: 'SymMOD Echo', id1: fourCC('SymM'), id2: fourCC('Echo'), parameters: [
		{ name: 'Type', steps: 4, scale: 127, format: v => ['Off', 'Normal', 'Cross', 'Cross 2', 'Centre'][Math.round(v * 127)] ?? 'Off' }, { name: 'Delay', steps: 127, format: v => `${Math.round(v * 127)} ticks` }, { name: 'Feedback', steps: 127, format: v => String(Math.round(v * 127)) }] },
];

export const describePlugin = (slot: MixPluginSlot | null | undefined): PluginDescription | undefined =>
	(slot ? PLUGINS.find(p => p.id1 === slot.pluginId1 >>> 0 && p.id2 === slot.pluginId2 >>> 0) : undefined);
export const pluginName = (app: App, slot: MixPluginSlot | null | undefined): string =>
	(slot?.isValid() ? app.text(slot.name) || describePlugin(slot)?.label || app.text(slot.libraryName) || 'Unknown' : '');
/** Choices for lists in which a plugin is selected. Slots are numbered from 1. */
export function pluginOptions(app: App, none: string, from = 0): (readonly [string, string])[] {
	return [['0', none], ...app.snd.m_MixPlugins.flatMap((slot, i) => (slot?.isValid() && i >= from ? [[String(i + 1), `${i + 1}: ${pluginName(app, slot)}`] as const] : []))];
}
