// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// TypeScript port of the reader in soundlib/SampleFormatSFZ.cpp.

import { type Charset, encodeText } from '../charset.ts';
import * as D from '../defs.ts';
import { type InstrumentEnvelope, ModInstrument } from '../instrument.ts';
import { ModSample } from '../sample.ts';
import { clamp, muldivr, roundHalfAway } from '../util.ts';
import { applyCrossfade, getLoop } from './sampleedit.ts';

/** Returns the content of a file, or null if it does not exist. The path is relative to the instrument and uses slashes. */
export type FileProvider = (path: string) => Uint8Array | null;
type SampleProvider = (path: string) => { sample: ModSample } | null;

/** Duration of a tick at the default tempo in seconds */
const TICK_DURATION = 0.02;
/** Distance of the lowest cutoff frequencies: 24 steps per octave */
const CUTOFF_STEPS = 24;
const cutoffToFrequency = (cutoff: number): number => clamp(110 * Math.pow(2, 0.25 + cutoff / CUTOFF_STEPS), 120, 20000);
const frequencyToCutoff = (freq: number): number => Math.round(clamp((Math.log2(freq / 110) - 0.25) * CUTOFF_STEPS, 0, 127));

const number = (s: string): number => Number.parseFloat(s) || 0;

interface EnvelopeGenerator {
	points: { time: number; level: number }[];
	/** Percent of the volume and panning ranges */
	amplitude: number;
	pan: number;
	/** Cents */
	pitch: number;
	cutoff: number;
	sustain: number;
}
const createGenerator = (): EnvelopeGenerator => ({ points: [], amplitude: 0, pan: 0, pitch: 0, cutoff: 0, sustain: 0 });

function parseGenerator(eg: EnvelopeGenerator, key: string, value: string): void {
	const v = number(value), point = /^(time|level)(\d+)$/.exec(key);
	if(point) {
		const index = Number(point[2]);
		if(index >= D.MAX_ENVPOINTS) return;
		while(eg.points.length <= index) eg.points.push({ time: 0, level: 0 });
		eg.points[index][point[1] as 'time' | 'level'] = v;
	} else if(key === 'points') {
		const count = Math.trunc(clamp(v, 0, D.MAX_ENVPOINTS));
		while(eg.points.length < count) eg.points.push({ time: 0, level: 0 });
		eg.points.length = count;
	} else if(key === 'sustain') {
		eg.sustain = clamp(Math.round(v), 0, 255);
	} else if(key === 'amplitude' || key === 'ampeg') {
		eg.amplitude = v;
	} else if(key === 'pan' || key === 'pitch' || key === 'cutoff') {
		eg[key] = v;
	}
}

function convertEnvelope(env: InstrumentEnvelope, eg: EnvelopeGenerator, isVolume: boolean, scale: number, min: number, max: number, convert = (v: number): number => v): void {
	if(!eg.points.length || !scale) return;
	const toValue = (v: number): number => roundHalfAway(clamp(convert((v * scale - min) / (max - min)) * D.ENVELOPE_MAX, 0, D.ENVELOPE_MAX)) || 0;
	env.nodes = [];
	let prev = -1;
	if(eg.points[0].time > 0) {
		// Fade in from a neutral value
		env.nodes.push({ tick: 0, value: toValue(0) });
		prev = 0;
	}
	for(const { time, level } of eg.points) {
		const tick = Math.min(prev + Math.max(1, Math.round(time / TICK_DURATION)), 0xFFFF);
		env.nodes.push({ tick, value: toValue(level) });
		prev = tick;
		if(tick === 0xFFFF) break;
	}
	const hasSustain = eg.sustain < env.nodes.length && !(isVolume && eg.sustain === env.nodes.length - 1 && env.back().value === 0);
	if(hasSustain) env.nSustainStart = env.nSustainEnd = eg.sustain;
	env.setFlag(D.ENV_SUSTAIN, hasSustain);
	env.setFlag(D.ENV_ENABLED);
	if(isVolume && env.nSustainEnd > 0) env.nReleaseNode = env.nSustainEnd;
}

function applyGenerator(ins: ModInstrument, eg: EnvelopeGenerator): void {
	if(eg.amplitude) convertEnvelope(ins.VolEnv, eg, true, eg.amplitude / 100, 0, 1);
	if(eg.pan) convertEnvelope(ins.PanEnv, eg, false, eg.pan / 100, -1, 1);
	if(eg.pitch) convertEnvelope(ins.PitchEnv, eg, false, eg.pitch / 1600, -1, 1);
	if(eg.cutoff) {
		const base = ins.IsCutoffEnabled() ? ins.GetCutoff() : 127, freq = cutoffToFrequency(base);
		ins.PitchEnv.setFlag(D.ENV_FILTER);
		convertEnvelope(ins.PitchEnv, eg, false, eg.cutoff, 0, 1, v => (base ? muldivr(frequencyToCutoff(freq * Math.pow(2, v / 1200)), 127, base) / 127 : 0));
	}
}

/** Envelope with a fixed number of sections; the levels are in percent. */
interface ADSR { start: number; delay: number; attack: number; hold: number; decay: number; sustain: number; release: number; depth: number }
const createADSR = (): ADSR => ({ start: 0, delay: 0, attack: 0, hold: 0, decay: 0, sustain: 100, release: 0, depth: 0 });
const ADSR_RANGE: Partial<Record<keyof ADSR, number>> = { depth: 12000, start: 100, sustain: 100 };

function adsrGenerator(env: ADSR, target: 'amplitude' | 'pitch' | 'cutoff'): EnvelopeGenerator {
	const eg = createGenerator(), { points } = eg, level = (): number => points.at(-1)!.level;
	eg[target] = target === 'amplitude' ? 1 : env.depth / 100;
	if(env.attack > 0 || env.delay > 0) {
		points.push({ time: 0, level: env.start });
		if(env.delay > 0) points.push({ time: env.delay, level: level() });
		points.push({ time: env.attack, level: 100 });
	}
	if(env.hold > 0) {
		if(!points.length) points.push({ time: 0, level: 100 });
		points.push({ time: env.hold, level: level() });
	}
	if(!points.length) points.push({ time: 0, level: 100 });
	if(level() !== env.sustain) points.push({ time: env.decay, level: env.sustain });
	if(env.sustain) {
		eg.sustain = points.length - 1;
		points.push({ time: env.release, level: 0 });
	} else {
		eg.sustain = Infinity;
	}
	return eg;
}

/** Numeric properties of a region: name, default and range */
const PROPERTIES = {
	bend_up: [200, -9600, 9600], pitchlfo_fade: [0, 0, 100], pitchlfo_depth: [0, -12000, 12000], pitchlfo_freq: [0, 0, 20], volume: [0, -144, 6], amplitude: [100, 0, 100],
	pan: [-128, -100, 100], transpose: [0, -127, 127], tune: [0, -100, 100], end: [D.MAX_SAMPLE_LENGTH, 0, D.MAX_SAMPLE_LENGTH], offset: [0, 0, D.MAX_SAMPLE_LENGTH],
	loop_start: [0, 0, D.MAX_SAMPLE_LENGTH], loop_end: [0, 0, D.MAX_SAMPLE_LENGTH], loop_crossfade: [0, 0, Infinity], cutoff: [0, 0, 96000], fil_random: [0, 0, 9600],
	resonance: [0, 0, 40], polyphony: [255, 0, 255],
} as const;
type Property = keyof typeof PROPERTIES;
const INTEGERS: ReadonlySet<string> = new Set(['transpose', 'end', 'offset', 'loop_start', 'loop_end', 'polyphony']);
const ALIASES: Readonly<Record<string, string>> = { bendup: 'bend_up', loopstart: 'loop_start', loopend: 'loop_end', loopcrossfade: 'loop_crossfade', loopmode: 'loop_mode', looptype: 'loop_type', filtype: 'fil_type' };

interface Region extends Record<Property, number> {
	path: string;
	sample: string;
	globalName: string;
	name: string;
	lokey: number;
	hikey: number;
	keycenter: number;
	loopMode: string;
	loopType: string;
	filterMode: number;
	invertPhase: boolean;
	ampeg: ADSR;
	fileg: ADSR;
	pitcheg: ADSR;
	generators: EnvelopeGenerator[];
}
const createRegion = (): Region => ({
	...Object.fromEntries(Object.entries(PROPERTIES).map(([key, [value]]) => [key, value])) as Record<Property, number>,
	path: '', sample: '', globalName: '', name: '', lokey: 0, hikey: 127, keycenter: 60, loopMode: '', loopType: '', filterMode: D.FilterMode.Unchanged, invertPhase: false,
	ampeg: createADSR(), fileg: createADSR(), pitcheg: createADSR(), generators: [],
});

interface Control { default_path: string; octave_offset: number; note_offset: number }

/** Number or name (C4 = 60) of a key */
function parseKey(value: string, control: Control): number {
	let key = 0;
	if(/^\d/.test(value)) {
		key = Number.parseInt(value, 10) & 0xFF;
	} else {
		const match = /^([a-g])([#b]?)(-?\d+)/i.exec(value);
		if(!match) return 0;
		key = [9, 11, 0, 2, 4, 5, 7][match[1].toLowerCase().charCodeAt(0) - 97] + (match[2] === '#' ? 1 : match[2] ? -1 : 0) + (Number(match[3]) + 1) * 12;
	}
	return clamp(key + control.octave_offset * 12 + control.note_offset, 0, 127);
}

function parseProperty(region: Region, key: string, value: string, control: Control): void {
	key = ALIASES[key] ?? key;
	if(Object.hasOwn(PROPERTIES, key)) {
		const [, min, max] = PROPERTIES[key as Property], v = clamp(number(value), min, max);
		region[key as Property] = INTEGERS.has(key) ? Math.round(v) : v;
		return;
	}
	const envelope = /^(ampeg|fileg|pitcheg)_(\w+)$/.exec(key), generator = /^eg(\d\d)_(\w+)$/.exec(key);
	if(envelope) {
		const env = region[envelope[1] as 'ampeg' | 'fileg' | 'pitcheg'], name = envelope[2] as keyof ADSR;
		if(!Object.hasOwn(env, name)) return;
		const max = ADSR_RANGE[name];
		env[name] = clamp(number(value), max ? -max : 0, max ?? 100);
		return;
	}
	if(generator) {
		const index = Number(generator[1]);
		while(region.generators.length <= index) region.generators.push(createGenerator());
		parseGenerator(region.generators[index], generator[2], value);
		return;
	}
	switch(key) {
	case 'sample':
		region.path = control.default_path;
		region.sample = value.trimEnd();
		break;
	case 'global_label': region.globalName = value.trimEnd(); break;
	case 'region_label': region.name = value.trimEnd(); break;
	case 'lokey': region.lokey = parseKey(value, control); break;
	case 'hikey': region.hikey = parseKey(value, control); break;
	case 'pitch_keycenter': region.keycenter = value === 'sample' ? 60 : parseKey(value, control); break;
	case 'key': region.lokey = region.hikey = region.keycenter = parseKey(value, control); break;
	case 'loop_mode': region.loopMode = value; break;
	case 'loop_type': region.loopType = value; break;
	case 'phase': region.invertPhase = value === 'invert'; break;
	case 'fil_type':
		if(/^lpf_[1246]p$/.test(value)) region.filterMode = D.FilterMode.LowPass;
		else if(/^hpf_[1246]p$/.test(value)) region.filterMode = D.FilterMode.HighPass;
		break;
	}
}

/** Reads the regions of a file, or returns null if it does not look like an SFZ file. */
function parseRegions(data: Uint8Array, loadFile: FileProvider): { regions: Region[]; name: string } | null {
	const toLines = (bytes: Uint8Array): string[] => new TextDecoder().decode(bytes).split(/\r\n|\r|\n/);
	/** Lines that have not been read yet, and the included files they come from */
	const lines: { text: string; files: readonly string[] }[] = [], push = (texts: readonly string[], files: readonly string[]): void => {
		for(let i = texts.length - 1; i >= 0; i--) lines.push({ text: texts[i], files });
	};
	push(toLines(data), []);
	const macros = new Map<string, string>(), control: Control = { default_path: '', octave_offset: 0, note_offset: 0 };
	let globals = createRegion(), master = createRegion(), group = createRegion(), section = '', inComment = false, included = 0;
	const regions: Region[] = [];
	while(lines.length) {
		let { text, files } = lines.pop()!;
		if(inComment) {
			const end = text.indexOf('*/');
			if(end < 0) continue;
			text = text.slice(end + 2);
			inComment = false;
		}
		const comment = text.indexOf('//');
		if(comment >= 0) text = text.slice(0, comment);

		// Values can contain spaces and there may be spaces around the equals sign, so this cannot be split into tokens in advance.
		while((text = text.replace(/^[\s\uFEFF]+/, ''))) {
			let match = /^#define\s+(\S+)\s+(\S+)/.exec(text);
			if(match) {
				if(match[1].length > 1 && match[1].startsWith('$')) macros.set(match[1], match[2]);
				text = text.slice(match[0].length);
				continue;
			}
			if(text.startsWith('#define')) break;
			for(const [name, value] of macros) text = text.replaceAll(name, () => value);

			if((match = /^<([^>]*)>/.exec(text))) {
				section = match[1];
				if(section === 'global') globals = createRegion();
				else if(section === 'master') master = structuredClone(globals);
				else if(section === 'group') group = structuredClone(master);
				else if(section === 'region') regions.push(structuredClone(group));
				text = text.slice(match[0].length);
			} else if((match = /^#include\s[^"]*"([^"]*)"/.exec(text))) {
				const path = match[1].replaceAll('\\', '/'), rest = text.slice(match[0].length);
				// The number of files is limited because files may include others several times.
				const content = files.includes(path) || ++included > 1000 ? null : loadFile(path);
				text = rest;
				if(content) {
					push([rest], files);
					push(toLines(content), [...files, path]);
					break;
				}
			} else if(text.startsWith('/*')) {
				const end = text.indexOf('*/', 2);
				inComment = end < 0;
				text = inComment ? '' : text.slice(end + 2);
			} else if(!section) {
				return null;
			} else if((match = /^([^\s=]+)[\s=]*/.exec(text)) && text.includes('=')) {
				const key = match[1].toLowerCase();
				text = text.slice(match[0].length);
				if(!text) break;
				let end = text.search(/[\s<]/);
				if(key === 'sample' || key === 'default_path' || /^label_(cc|key)|_label$/.test(key)) {
					// The value ends before the next key, tab or section.
					end = text.search(/[=\t<]/);
					if(text[end] === '=') end = Math.max(0, text.slice(0, end).trimEnd().lastIndexOf(' '));
				}
				const value = end < 0 ? text : text.slice(0, end);
				text = end < 0 ? '' : text.slice(end);
				if(section === 'control') {
					if(key === 'default_path') control.default_path = value.trimEnd();
					else if(key === 'octave_offset' || key === 'note_offset') control[key] = Math.trunc(number(value));
				} else if(section === 'region') {
					parseProperty(regions.at(-1)!, key, value, control);
				} else {
					const targets = { global: [globals, master, group], master: [master, group], group: [group] }[section] ?? [];
					for(const target of targets) parseProperty(target, key, value, control);
				}
			} else {
				return null;
			}
		}
	}
	return regions.length ? { regions, name: globals.globalName } : null;
}

/** Waveforms that do not need a file */
const GENERATORS: Readonly<Record<string, (i: number) => number>> = {
	'*sine': i => Math.sin(i * Math.PI / 128) * 32767,
	'*square': i => (i < 128 ? 32767 : -32768),
	'*triangle': i => (i < 128 ? 63 - i : i - 192) * 512,
	'*tri': i => (i < 128 ? 63 - i : i - 192) * 512,
	'*saw': i => (i - 128) * 256,
	'*silence': () => 0,
	'*noise': () => Math.floor(Math.random() * 65536) - 32768,
};

function createSample(region: Region, loadSample: SampleProvider): ModSample | null {
	if(region.sample.startsWith('*')) {
		const generator = GENERATORS[region.sample], smp = new ModSample();
		if(!generator) return null;
		smp.nC5Speed = Math.round(256 * 261.6255653);
		smp.nLength = region.sample === '*noise' ? smp.nC5Speed : 256;
		smp.uFlags |= D.CHN_16BIT;
		smp.allocate();
		for(let i = 0; i < smp.nLength; i++) smp.data![smp.start + i] = Math.round(generator(i));
		Object.assign(region, { offset: 0, loopMode: 'loop_continuous', loop_start: 0, loop_end: smp.nLength - 1, loop_crossfade: 0, keycenter: 60 });
		return smp;
	}
	return region.sample ? loadSample((region.path + region.sample).replaceAll('\\', '/'))?.sample ?? null : new ModSample();
}

function applyLoops(smp: ModSample, region: Region): void {
	const { loopMode, loop_start: start, loop_end: end } = region;
	const isSustain = loopMode === 'loop_sustain', isContinuous = loopMode === 'loop_continuous', isOneShot = loopMode === 'one_shot';
	if(isContinuous) smp.setFlag(D.CHN_LOOP);
	else if(isSustain) smp.setFlag(D.CHN_SUSTAINLOOP);
	else if(isOneShot || loopMode === 'no_loop') smp.setFlag(D.CHN_LOOP | D.CHN_SUSTAINLOOP, false);
	// The loop may also be defined in the sample.
	if(end > start) {
		if(isSustain) [smp.nSustainStart, smp.nSustainEnd] = [start, end + 1];
		else if(isContinuous || isOneShot) [smp.nLoopStart, smp.nLoopEnd] = [start, end + 1];
	} else if(smp.nLoopEnd <= smp.nLoopStart && (isSustain || isContinuous || isOneShot)) {
		smp.nLoopEnd = smp.nLength;
	}
	if(region.loopType === 'forward') smp.setFlag(D.CHN_PINGPONGLOOP | D.CHN_PINGPONGSUSTAIN | D.CHN_REVERSE, false);
	else if(region.loopType === 'backward') smp.setFlag(D.CHN_REVERSE);
	else if(region.loopType === 'alternate') smp.setFlag(D.CHN_PINGPONGLOOP | D.CHN_PINGPONGSUSTAIN);
	if(isSustain && smp.nSustainEnd <= smp.nSustainStart && smp.nLoopEnd > smp.nLoopStart) {
		// Turn the loop of the sample into a sustain loop
		[smp.nSustainStart, smp.nSustainEnd] = [smp.nLoopStart, smp.nLoopEnd];
		smp.nLoopStart = smp.nLoopEnd = 0;
		smp.setFlag(D.CHN_PINGPONGSUSTAIN, (smp.uFlags & D.CHN_PINGPONGLOOP) !== 0);
		smp.setFlag(D.CHN_LOOP | D.CHN_PINGPONGLOOP, false);
	}
}

/** Smooths the transition from the end to the start of the loop. */
function crossfade(smp: ModSample, frames: number): void {
	const isSustain = (smp.uFlags & D.CHN_SUSTAINLOOP) !== 0, { start, end } = getLoop(smp, isSustain), count = Math.min(frames, start, end);
	if(smp.HasSampleData() && count > 0 && end > start && end <= smp.nLength) applyCrossfade(smp, count, 50, true, isSustain);
}

/** Shortens the sample to the part that the region uses. */
function cutSample(smp: ModSample, { offset, end }: Region): void {
	if(!smp.HasSampleData()) return;
	if(!offset || offset >= smp.nLength) offset = 0;
	const length = Math.min(end > offset ? end - offset : end, smp.nLength - offset);
	if(!offset && length === smp.nLength) return;
	const { numChannels } = smp, old = smp.data!.slice(smp.start + offset * numChannels, smp.start + (offset + length) * numChannels);
	smp.nLength = length;
	smp.allocate();
	smp.data!.set(old, smp.start);
	for(const key of ['nLoopStart', 'nLoopEnd', 'nSustainStart', 'nSustainEnd'] as const) smp[key] = clamp(smp[key] - offset, 0, length);
	smp.sanitizeLoops();
}

/** Reads an SFZ instrument. Regions whose sample is missing are ignored. */
export function readSFZ(data: Uint8Array, loadSample: SampleProvider, loadFile: FileProvider, charset: Charset): { instrument: ModInstrument; samples: ModSample[] } | null {
	const file = parseRegions(data, loadFile);
	if(!file) return null;
	const ins = new ModInstrument(), samples: ModSample[] = [];
	ins.name = encodeText(file.name, charset);
	for(const region of file.regions) {
		if(region.lokey > region.hikey) continue;
		const smp = createSample(region, loadSample);
		if(!smp) continue;
		samples.push(smp);
		if(region.name) smp.name = encodeText(region.name, charset);
		smp.name ||= encodeText(region.sample.replace(/^.*[\\/]/, '').replace(/\.[^.]*$/, ''), charset);
		smp.name = smp.name.slice(0, D.MAX_SAMPLENAME - 1);

		const rate = smp.nC5Speed, transpose = region.transpose + 60 - region.keycenter;
		for(let key = region.lokey; key <= Math.min(region.hikey, D.NOTE_MAX - D.NOTE_MIN); key++) {
			ins.Keyboard[key] = samples.length;
			ins.NoteMap[key] = clamp(D.NOTE_MIN + key + transpose, 0, 255);
		}

		// The last region determines the properties of the instrument.
		ins.filterMode = region.filterMode;
		if(region.cutoff) ins.nIFC = 0x80 | frequencyToCutoff(region.cutoff);
		if(region.resonance) ins.nIFR = 0x80 | Math.min(Math.round(region.resonance * 128 / 24), 127);
		ins.nCutSwing = Math.min(Math.round(region.fil_random * CUTOFF_STEPS / 1200), 255);
		ins.midiPWD = clamp(Math.round(region.bend_up / 100), -128, 127);
		ins.nNNA = D.NewNoteAction.NoteOff;
		if(region.polyphony === 1) {
			ins.nDNA = D.DuplicateNoteAction.NoteCut;
			ins.nDCT = D.DuplicateCheckType.Sample;
		}
		applyGenerator(ins, adsrGenerator(region.ampeg, 'amplitude'));
		if(region.pitcheg.depth) applyGenerator(ins, adsrGenerator(region.pitcheg, 'pitch'));
		else if(region.fileg.depth) applyGenerator(ins, adsrGenerator(region.fileg, 'cutoff'));
		for(const generator of region.generators) applyGenerator(ins, generator);
		if(region.ampeg.release > 0) ins.nFadeOut = Math.min(Math.trunc(32768 * TICK_DURATION / region.ampeg.release), 32767);

		smp.nGlobalVol = Math.round(64 * clamp(Math.pow(10, region.volume / 20) * region.amplitude / 100, 0, 1));
		if(region.pan !== PROPERTIES.pan[0]) {
			smp.nPan = Math.round((region.pan + 100) * 256 / 200);
			smp.setFlag(D.CHN_PANNING);
		}
		if(region.tune) smp.Transpose(region.tune / 1200);
		if(region.pitchlfo_depth && region.pitchlfo_freq) {
			smp.nVibSweep = region.pitchlfo_fade > 0 ? Math.min(Math.round(255 / region.pitchlfo_fade), 255) : 255;
			smp.nVibDepth = clamp(Math.round(region.pitchlfo_depth * 32 / 100), 0, 255);
			smp.nVibRate = Math.round(region.pitchlfo_freq * 4);
		}
		applyLoops(smp, region);
		if(region.loop_crossfade > 0) crossfade(smp, Math.round(region.loop_crossfade * rate));
		cutSample(smp, region);
		if(region.invertPhase && smp.data) smp.data.forEach((v, i, wave) => { wave[i] = ~v; });
	}
	ins.sanitize(D.MOD_TYPE_MPT);
	return samples.length ? { instrument: ins, samples } : null;
}
