// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// Names and values of plugin parameters, from GetParamName, GetParamLabel and GetParamDisplay of the plugins in soundlib/plugins/.

/** Description of a plugin parameter. All values are between 0 and 1. */
export interface PluginParameterInfo {
	readonly name: string;
	/** Unit; empty if there is none */
	readonly label: string;
	/** Text for a value without its unit. `other` returns the other parameters of the plugin. */
	readonly display: (value: number, other?: (index: number) => number) => string;
	/** Unit that depends on the other parameters */
	readonly currentLabel?: (other: (index: number) => number) => string;
	/** Highest number of a parameter that only has whole numbers, which are divided by `scale` (default: `steps`) */
	readonly steps?: number;
	readonly scale?: number;
}

const linear = (name: string, label: string, min: number, range: number, digits = 2): PluginParameterInfo => ({ name, label, display: v => (min + range * v).toFixed(digits) });
const percent = (name: string): PluginParameterInfo => linear(name, '%', 0, 100);
/** Numbers that are stored in a byte */
const integer = (name: string, label: string, steps: number, display = (n: number): string => String(n)): PluginParameterInfo =>
	({ name, label, steps, display: v => display(Math.round(v * steps)) });
const choice = (name: string, values: readonly string[], label = '', scale = values.length - 1): PluginParameterInfo =>
	({ name, label, steps: values.length - 1, scale, display: v => values[Math.round(v * scale)] ?? '' });

const PHASES = ['-180', '-90', '0', '90', '180'];
const WAVE_SHAPES = ['Triangle', 'Sine'];
const NO_YES = ['No', 'Yes'];

/** Frequency of an LFO in Hertz, or in cycles per beat */
export function lfoFrequency(value: number, tempoSync: boolean): number {
	const frequency = 0.25 * Math.pow(2, value * 8) - 0.25;
	if(!tempoSync) return frequency;
	if(frequency <= 0.00045) return 0;
	let freqLog = Math.log(frequency) / Math.LN2;
	let freqFrac = freqLog - Math.floor(freqLog);
	freqLog -= freqFrac;
	// Lock to powers of two and 1.5 times or 1.333333... times the powers of two
	if(freqFrac < 0.20751874963942190927313052802609) freqFrac = 0;
	else if(freqFrac < 0.5) freqFrac = 0.41503749927884381854626105605218;
	else if(freqFrac < 0.79248125036057809072686947197391) freqFrac = 0.58496250072115618145373894394782;
	else freqFrac = 1;
	return Math.pow(2, freqLog + freqFrac) * 0.5;
}
const LFO_FREQUENCY = 2, LFO_TEMPO_SYNC = 3;
const isSynced = (other?: (index: number) => number): boolean => (other?.(LFO_TEMPO_SYNC) ?? 0) >= 0.5;

/** Parameters of the built-in plugins by their library name */
export const PLUGIN_PARAMETERS: Readonly<Record<string, readonly PluginParameterInfo[]>> = {
	'Chorus': [
		percent('Wet / Dry Mix'), percent('Depth'), linear('Frequency', 'Hz', 0, 10), choice('Wave Shape', WAVE_SHAPES),
		choice('Phase', PHASES, '°'), linear('Feedback', '%', -99, 198), linear('Delay', 'ms', 0, 20),
	],
	'Compressor': [
		linear('Gain', 'dB', -60, 120), linear('Attack', 'ms', 0.01, 499.99), linear('Release', 'ms', 50, 2950),
		linear('Threshold', 'dB', -60, 60), linear('Ratio', ': 1', 1, 99), linear('Predelay', 'ms', 0, 4),
	],
	'Distortion': [
		linear('Gain', 'dB', -60, 60), percent('Edge'), linear('Pre Lowpass Cutoff', 'Hz', 100, 7900),
		linear('Post EQ Center Frequency', 'Hz', 100, 7900), linear('Post EQ Bandwidth', 'Hz', 100, 7900),
	],
	'Echo': [
		{ name: 'Wet / Dry Mix', label: '', display: v => `${(v * 100).toFixed(1)} : ${(100 - v * 100).toFixed(1)}` },
		percent('Feedback'), linear('Left Delay', 'ms', 1, 1999), linear('Right Delay', 'ms', 1, 1999), choice('Pan Delay', NO_YES),
	],
	'Flanger': [
		percent('Wet / Dry Mix'), choice('Wave Shape', WAVE_SHAPES), linear('Frequency', 'Hz', 0, 10), percent('Depth'),
		choice('Phase', PHASES, '°'), linear('Feedback', '%', -99, 198), linear('Delay', 'ms', 0, 4),
	],
	'Gargle': [{ name: 'Rate', label: 'Hz', display: v => String(Math.round(v * 999) + 1) }, choice('Wave Shape', ['Triangle', 'Square'])],
	'I3DL2Reverb': [
		linear('Room', 'dB', -100, 100), linear('Room HF', 'dB', -100, 100), linear('Room Rolloff Factor', '', 0, 10),
		linear('Decay Time', 's', 0.1, 19.9), linear('Decay HF Ratio', '', 0.1, 1.9), linear('Reflections', 'dB', -100, 110),
		linear('Reflections Delay', 's', 0, 0.3, 3), linear('Reverb', 'dB', -100, 120), linear('Reverb Delay', 's', 0, 0.1, 3),
		percent('Diffusion'), percent('Density'), linear('HF Reference', 'Hz', 20, 19980), choice('Quality', ['LQ', 'LQ+', 'HQ', 'HQ+']),
	],
	'ParamEq': [linear('Center', 'Hz', 80, 15920), linear('Bandwidth', 'Semitones', 1, 35), linear('Gain', 'dB', -15, 30)],
	'WavesReverb': [
		linear('In Gain', 'dB', -96, 96), linear('Reverb Mix', 'dB', -96, 96), linear('Reverb Time', 'ms', 0.001, 2999.999), linear('High Freq RT Ratio', '', 0.001, 0.998, 3),
	],
	'DigiBooster Pro Echo': [
		integer('Delay', 'ms', 255, n => String((n || 167) * 2)), integer('Feedback', '', 255),
		integer('Wet / Dry Ratio', '', 255, n => `${Math.trunc((n * 100) / 255)}% / ${100 - Math.trunc((n * 100) / 255)}%`), integer('Cross Echo', '', 255),
	],
	'LFO': [
		linear('Amplitude', '', 0, 1, 3), linear('Offset', '', -1, 2, 3),
		{
			name: 'Frequency', label: 'Hz',
			currentLabel: other => {
				if(!isSynced(other)) return 'Hz';
				const frequency = lfoFrequency(other(LFO_FREQUENCY), true);
				return frequency > 0 && frequency < 1 ? 'Beats Per Cycle' : 'Cycles Per Beat';
			},
			display: (v, other) => {
				const frequency = lfoFrequency(v, isSynced(other));
				return (isSynced(other) && frequency > 0 && frequency < 1 ? 1 / frequency : frequency).toFixed(3);
			},
		},
		choice('Tempo Sync', NO_YES), choice('Waveform', ['Sine', 'Triangle', 'Saw', 'Square', 'Noise', 'Smoothed Noise'], '', 32),
		choice('Polarity', ['Normal', 'Inverted']), choice('Bypassed', NO_YES), choice('Loop Mode', ['Looped', 'One-Shot']),
		{ name: 'Set LFO Phase', label: '', display: () => 'Write-Only' },
	],
	'SymMOD Echo': [
		choice('Type', ['Off', 'Normal', 'Cross', 'Cross 2', 'Center'], '', 127), integer('Delay', 'Ticks', 127),
		{
			name: 'Feedback', label: '%', steps: 127,
			display: (v, other) => {
				const n = Math.round(v * 127), isCross2 = Math.round((other?.(0) ?? 0) * 127) === 3;
				return String(Number(((isCross2 ? 1 - Math.pow(2, -(n + 1)) : Math.pow(2, -n)) * 100).toPrecision(4)));
			},
		},
	],
};
