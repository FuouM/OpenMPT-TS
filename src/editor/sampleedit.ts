// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of tracklib/SampleEdit.cpp, soundlib/modsmp_ctrl.cpp and the editing functions of mptrack/View_smp.cpp and mptrack/Ctrl_smp.cpp.

import * as D from '../defs.ts';
import { interpolate } from '../mixer.ts';
import type { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { LOOKAHEAD, ModSample } from '../sample.ts';
import { convertPingPongLoop } from '../savers/convert.ts';
import { clamp, muldivr, roundHalfAway, saturateRoundInt32, saturateRoundUint32, toInt16, toInt8 } from '../util.ts';
import { type SongDocument, fail } from './document.ts';
import { FADE_LAWS, type FadeLaw } from './fade.ts';
import { copySample, type EditOptions, type Part } from './undo.ts';

const { MOD_TYPE_MOD: MOD, MOD_TYPE_XM: XM, MOD_TYPE_S3M: S3M, MOD_TYPE_IT: IT, MOD_TYPE_MPT: MPT } = D;

type Waveform = Int8Array | Int16Array;

/** Range of frames, optionally of one channel (0 = left, 1 = right) of a stereo sample. Most functions process the whole sample if it is missing or empty. */
export interface SampleSelection { start: number; end: number; channel?: 0 | 1 }

// ---------------------------------------------------------------- Access

/** Waveform of a sample without the guard areas; the channels are interleaved. */
export const waveform = (smp: ModSample): Waveform => smp.data!.subarray(smp.start, smp.start + smp.nLength * smp.numChannels);

/** Frequency of the middle C in Hz (ModSample::GetSampleRate). */
export function sampleRate(snd: SoundFile, smp: ModSample): number {
	let rate = smp.nC5Speed;
	if(snd.UseFinetuneAndTranspose()) rate = saturateRoundUint32(Math.pow(2, (smp.RelativeTone * 128 + smp.nFineTune) / (12 * 128)) * 8363);
	if(snd.m_nType === MOD) rate = muldivr(rate, 8287, 8363);
	return rate || 8363;
}

const hasWaveform = (smp: ModSample): boolean => smp.HasSampleData() && !(smp.uFlags & D.CHN_ADLIB);

/** Returns a sample that has a waveform. */
export function pcmSample(doc: SongDocument, index: number): ModSample {
	const smp = existingSample(doc, index);
	if(!hasWaveform(smp)) fail('The sample is empty.');
	return smp;
}
export function existingSample(doc: SongDocument, index: number): ModSample {
	if(index < 1 || index > doc.snd.m_nSamples) fail(`Sample ${index} does not exist.`);
	return doc.snd.Samples[index];
}

export interface Range {
	smp: ModSample;
	data: Waveform;
	start: number;
	end: number;
	/** Interleaved elements: `for(let i = first; i < last; i += stride)` */
	first: number;
	last: number;
	stride: number;
}

export const isSingleChannel = (smp: ModSample, sel?: SampleSelection): boolean => sel?.channel !== undefined && smp.numChannels > 1;

export function rangeOf(smp: ModSample, sel?: SampleSelection): Range {
	let start = clamp(sel?.start ?? 0, 0, smp.nLength), end = clamp(sel?.end ?? 0, 0, smp.nLength);
	if(end <= start) [start, end] = [0, smp.nLength];
	const single = isSingleChannel(smp, sel), chns = smp.numChannels;
	return { smp, data: waveform(smp), start, end, first: start * chns + (single ? sel!.channel! : 0), last: end * chns, stride: single ? chns : 1 };
}

/** Changes the waveform of a sample in place. The function returns whether it has done something. */
function process(doc: SongDocument, index: number, description: string, sel: SampleSelection | undefined, fn: (range: Range) => void): void {
	pcmSample(doc, index);
	doc.edit(description, `sample:${index}`, () => fn(rangeOf(doc.snd.Samples[index], sel)));
}

/** Replaces the waveform by one with another length or format. The new one is initially silent. */
export function replaceWaveform(smp: ModSample, length: number, fill: (dst: Waveform, src: Waveform) => void, flags = smp.uFlags): void {
	if(length > D.MAX_SAMPLE_LENGTH) fail('The sample would be too long.');
	const old = hasWaveform(smp) ? waveform(smp) : new Int8Array(0);
	smp.nLength = length;
	smp.uFlags = flags & ~D.CHN_ADLIB;
	smp.allocate();
	if(length) fill(waveform(smp), old);
}

/** Adjusts the loop and cue points. */
export function mapPoints(smp: ModSample, fn: (point: number) => number): void {
	smp.nLoopStart = fn(smp.nLoopStart);
	smp.nLoopEnd = fn(smp.nLoopEnd);
	smp.nSustainStart = fn(smp.nSustainStart);
	smp.nSustainEnd = fn(smp.nSustainEnd);
	smp.cues = smp.cues.map(fn);
}

const saturate = (data: Waveform, v: number): number => (data instanceof Int8Array ? clamp(v, -128, 127) : clamp(v, -32768, 32767));
const fullScale = (data: Waveform): number => (data instanceof Int8Array ? 128 : 32768);

// ---------------------------------------------------------------- Properties

/** Frequently edited properties of a sample; those of the waveform are changed by the other functions. */
export type SampleProperties = Pick<ModSample, 'name' | 'filename' | 'nC5Speed' | 'RelativeTone' | 'nFineTune' | 'nPan' | 'nVolume' | 'nGlobalVol'
	| 'nVibType' | 'nVibSweep' | 'nVibDepth' | 'nVibRate'> & {
	/** Whether the note is played with `nPan`. */
	usePanning: boolean;
	/** The default volume does not replace that of the channel (MPTM only). */
	noDefaultVolume: boolean;
};

export function setSampleProperties(doc: SongDocument, index: number, props: Partial<SampleProperties>, options?: EditOptions): void {
	const smp = existingSample(doc, index), { specs, snd } = doc;
	const { usePanning, noDefaultVolume, ...fields } = props;
	doc.edit('Sample Properties', `sample:${index}`, () => {
		if(fields.name !== undefined) fields.name = fields.name.slice(0, specs.sampleNameLengthMax);
		if(fields.filename !== undefined) fields.filename = fields.filename.slice(0, specs.sampleFilenameLengthMax);
		if(fields.nC5Speed !== undefined) fields.nC5Speed = clamp(Math.round(fields.nC5Speed), 1, snd.m_nType === S3M ? 65535 : 9999999);
		if(fields.RelativeTone !== undefined) fields.RelativeTone = clamp(fields.RelativeTone, -128, 127);
		if(fields.nFineTune !== undefined) fields.nFineTune = clamp(fields.nFineTune, -128, 127);
		if(fields.nPan !== undefined) fields.nPan = clamp(fields.nPan, 0, 256);
		if(fields.nVolume !== undefined) fields.nVolume = clamp(fields.nVolume, 0, 256);
		if(fields.nGlobalVol !== undefined) fields.nGlobalVol = clamp(fields.nGlobalVol, 0, 64);
		for(const key of ['nVibSweep', 'nVibDepth', 'nVibRate'] as const) if(fields[key] !== undefined) fields[key] = clamp(fields[key], 0, 255);
		Object.assign(smp, fields);
		if(usePanning !== undefined) smp.setFlag(D.CHN_PANNING, usePanning);
		if(noDefaultVolume !== undefined) smp.setFlag(D.SMP_NODEFAULTVOLUME, noDefaultVolume && snd.m_nType === MPT);
	}, options);
}

/** Transposes a sample by a number of semitones, which may have a fraction. */
export function transposeSample(doc: SongDocument, index: number, semitones: number, options?: EditOptions): void {
	const smp = existingSample(doc, index), { snd } = doc;
	doc.edit('Transpose', `sample:${index}`, () => {
		if(snd.UseFinetuneAndTranspose()) {
			if(snd.m_nType === MOD) {
				smp.nFineTune = clamp(Math.floor(smp.nFineTune / 16) + Math.round(semitones * 8), -8, 7) * 16;
				return;
			}
			const total = clamp(smp.RelativeTone * 128 + smp.nFineTune + Math.round(semitones * 128), -128 * 128, 127 * 128 + 127);
			smp.RelativeTone = Math.trunc(total / 128);
			smp.nFineTune = total % 128 | 0;
		} else {
			const speed = saturateRoundUint32(smp.nC5Speed * Math.pow(2, semitones / 12));
			if(speed < 1 || speed > (snd.m_nType === S3M ? 65535 : 9999999)) fail('The frequency would be out of range.');
			smp.nC5Speed = speed;
		}
	}, options);
}

const canSustain = (doc: SongDocument): boolean => (doc.snd.m_nType & (IT | MPT)) !== 0;

export interface LoopSettings { start: number; end: number; enabled?: boolean; pingpong?: boolean }

/** Sets the points and type of the normal or sustain loop. Properties that are left out keep their value. */
export function setLoop(doc: SongDocument, index: number, loop: Partial<LoopSettings>, sustain = false, options?: EditOptions): void {
	const smp = pcmSample(doc, index);
	if(sustain && !canSustain(doc)) fail('The format does not support sustain loops.');
	doc.edit(sustain ? 'Set Sustain Loop' : 'Set Loop', `sample:${index}`, () => {
		const old = getLoop(smp, sustain);
		applyLoop(smp, { ...old, ...loop }, sustain);
	}, options);
}

export function getLoop(smp: ModSample, sustain = false): Required<LoopSettings> {
	const flags = smp.uFlags;
	return sustain
		? { start: smp.nSustainStart, end: smp.nSustainEnd, enabled: (flags & D.CHN_SUSTAINLOOP) !== 0, pingpong: (flags & D.CHN_PINGPONGSUSTAIN) !== 0 }
		: { start: smp.nLoopStart, end: smp.nLoopEnd, enabled: (flags & D.CHN_LOOP) !== 0, pingpong: (flags & D.CHN_PINGPONGLOOP) !== 0 };
}

export function applyLoop(smp: ModSample, { start, end, enabled = true, pingpong = false }: LoopSettings, sustain: boolean): void {
	start = Math.max(0, Math.round(start));
	end = Math.min(Math.round(end), smp.nLength);
	if(start >= end) start = end = 0;
	const loop = enabled && end > 0;
	if(sustain) {
		smp.nSustainStart = start;
		smp.nSustainEnd = end;
	} else {
		smp.nLoopStart = start;
		smp.nLoopEnd = end;
	}
	smp.setFlag(sustain ? D.CHN_SUSTAINLOOP : D.CHN_LOOP, loop);
	smp.setFlag(sustain ? D.CHN_PINGPONGSUSTAIN : D.CHN_PINGPONGLOOP, loop && pingpong);
}

/** Exchanges the normal and the sustain loop. */
export function swapLoops(doc: SongDocument, index: number): void {
	const smp = pcmSample(doc, index);
	if(!canSustain(doc)) fail('The format does not support sustain loops.');
	doc.edit('Swap Loops', `sample:${index}`, () => {
		const normal = getLoop(smp), sustain = getLoop(smp, true);
		applyLoop(smp, sustain, false);
		applyLoop(smp, normal, true);
	});
}

/** Sets a cue point (0 to 8), or removes it if the position is null or behind the end of the sample. */
export function setCuePoint(doc: SongDocument, index: number, cue: number, position: number | null): void {
	const smp = existingSample(doc, index);
	if(cue < 0 || cue >= smp.cues.length) fail('This cue point does not exist.');
	doc.edit(position === null ? 'Delete Cue Point' : 'Set Cue Point', `sample:${index}`, () => {
		smp.cues[cue] = position === null || position >= smp.nLength ? D.MAX_SAMPLE_LENGTH : Math.max(0, Math.round(position));
	});
}
/** Uses the first free cue point for a position and returns its index. */
export function insertCuePoint(doc: SongDocument, index: number, position: number): number {
	const smp = pcmSample(doc, index), cue = smp.cues.findIndex(point => point >= smp.nLength);
	if(cue < 0) fail('All cue points are in use.');
	setCuePoint(doc, index, cue, position);
	return cue;
}

/** `init` resets all properties, `compo` those that are not visible in the pattern, `vibrato` only the auto vibrato (SampleEdit::ResetSamples). */
export function resetSamples(doc: SongDocument, what: 'init' | 'compo' | 'vibrato', samples?: readonly number[]): void {
	const { snd } = doc;
	const list = samples ?? Array.from({ length: snd.m_nSamples }, (_, i) => i + 1);
	doc.edit('Reset Samples', list.map((i): Part => `sample:${i}`), () => {
		for(const i of list) {
			const smp = existingSample(doc, i);
			if(what === 'init') Object.assign(smp, { name: '', filename: '', nC5Speed: 8363 });
			if(what !== 'vibrato') {
				Object.assign(smp, { nPan: 128, nGlobalVol: 64, nVolume: 256 });
				smp.uFlags &= ~(D.CHN_PANNING | D.SMP_NODEFAULTVOLUME);
			}
			Object.assign(smp, { nVibDepth: 0, nVibRate: 0, nVibSweep: 0, nVibType: D.VIB_SINE });
		}
	});
}

// ---------------------------------------------------------------- Length

/**
 * Inserts silent frames at a position. If only one channel is selected, the other one gets silence at its end.
 * Empty samples get a loop for the whole new waveform.
 */
export function insertSilence(doc: SongDocument, index: number, length: number, position = 0, channel?: 0 | 1): void {
	const smp = existingSample(doc, index);
	if(length < 1) return;
	doc.edit('Add Silence', `sample:${index}`, () => insertFrames(smp, length, position, channel));
}

function insertFrames(smp: ModSample, count: number, position: number, channel?: number): void {
	if(!hasWaveform(smp)) {
		if(!smp.nVolume) smp.nVolume = 256;
		if(smp.uFlags & D.CHN_ADLIB) smp.SetAdlib(false);
		replaceWaveform(smp, count, () => {});
		smp.nLoopStart = 0;
		smp.nLoopEnd = count;
		smp.uFlags |= D.CHN_LOOP;
		return;
	}
	const chns = smp.numChannels, at = clamp(position, 0, smp.nLength) * chns, gap = count * chns;
	replaceWaveform(smp, smp.nLength + count, (dst, src) => {
		dst.set(src.subarray(0, at));
		if(channel === undefined || chns < 2) dst.set(src.subarray(at), at + gap);
		else for(let i = at; i < src.length; i++) dst[i + (i % chns === channel ? gap : 0)] = src[i];
	});
	mapPoints(smp, point => (point >= position ? Math.min(point + count, D.MAX_SAMPLE_LENGTH) : point));
}

/** Loop or cue points after removing the frames from `start` to `end` (Util::DeleteRange). */
function removeFromLoop(start: number, end: number, loopStart: number, loopEnd: number, newLength: number): [number, number] {
	const count = end - start, last = end - 1;
	if(last < loopStart) [loopStart, loopEnd] = [loopStart - count, loopEnd - count];
	else if(start < loopStart && last < loopEnd) [loopStart, loopEnd] = [start, loopEnd - count];
	else if(start >= loopStart && last < loopEnd) loopEnd -= count;
	else if(start >= loopStart && start < loopEnd && last > loopEnd) loopEnd = start;
	loopEnd = Math.min(loopEnd, newLength);
	return loopStart + 2 >= loopEnd ? [0, 0] : [loopStart, loopEnd];
}

/** Removes the selected frames. If only one channel is selected, silence is added to its end, so that the length does not change. */
export function removeRange(doc: SongDocument, index: number, sel: SampleSelection): void {
	pcmSample(doc, index);
	doc.edit('Delete Selection', `sample:${index}`, () => {
		const smp = doc.snd.Samples[index];
		const start = Math.max(0, sel.start), end = Math.min(sel.end, smp.nLength), count = end - start, chns = smp.numChannels;
		if(count <= 0) return;
		if(isSingleChannel(smp, sel)) {
			const data = waveform(smp);
			for(let i = start * chns + sel.channel!; i < data.length; i += chns) data[i] = i + count * chns < data.length ? data[i + count * chns] : 0;
			return;
		}
		if(count === smp.nLength) {
			replaceWaveform(smp, 0, () => {});
			smp.sanitizeLoops();
			return;
		}
		replaceWaveform(smp, smp.nLength - count, (dst, src) => {
			dst.set(src.subarray(0, start * chns));
			dst.set(src.subarray(end * chns), start * chns);
		});
		[smp.nLoopStart, smp.nLoopEnd] = removeFromLoop(start, end, smp.nLoopStart, smp.nLoopEnd, smp.nLength);
		[smp.nSustainStart, smp.nSustainEnd] = removeFromLoop(start, end, smp.nSustainStart, smp.nSustainEnd, smp.nLength);
		if(!smp.nLoopEnd) smp.uFlags &= ~(D.CHN_LOOP | D.CHN_PINGPONGLOOP);
		if(!smp.nSustainEnd) smp.uFlags &= ~(D.CHN_SUSTAINLOOP | D.CHN_PINGPONGSUSTAIN);
		smp.cues = smp.cues.map(cue => (cue >= end ? cue - count : cue < start ? cue : start === 0 ? smp.nLength : start));
	});
}

/** Removes everything outside of the selection, or outside of the loop if nothing is selected. */
export function trimSample(doc: SongDocument, index: number, sel?: SampleSelection): void {
	const smp = pcmSample(doc, index);
	let { start, end } = sel ?? { start: 0, end: 0 };
	if(start >= end) [start, end] = [smp.nLoopStart, smp.nLoopEnd];
	if(start < 0 || end > smp.nLength || end - start < 4) fail('Nothing to trim.');
	doc.edit('Trim', `sample:${index}`, () => {
		const oldLength = smp.nLength, chns = smp.numChannels;
		replaceWaveform(smp, end - start, (dst, src) => dst.set(src.subarray(start * chns, end * chns)));
		mapPoints(smp, point => (point >= start ? point - start : oldLength));
	});
}
/** Removes everything behind the end of the loop. */
export function trimToLoopEnd(doc: SongDocument, index: number): void {
	trimSample(doc, index, { start: 0, end: pcmSample(doc, index).nLoopEnd || fail('The sample has no loop.') });
}

function resize(smp: ModSample, length: number): void {
	if(length > smp.nLength || !hasWaveform(smp)) {
		insertFrames(smp, length - (hasWaveform(smp) ? smp.nLength : 0), smp.nLength);
	} else if(length < smp.nLength) {
		replaceWaveform(smp, length, (dst, src) => dst.set(src.subarray(0, dst.length)));
		smp.sanitizeLoops();
	}
}
/** Cuts off the end of the sample or adds silence to it. */
export function resizeSample(doc: SongDocument, index: number, length: number): void {
	const smp = existingSample(doc, index);
	if(length < 1) return doc.removeSample(index);
	doc.edit('Resize', `sample:${index}`, () => resize(smp, length));
}

/** Copies the selection to a new sample and returns its index. */
export function extractSample(doc: SongDocument, index: number, sel: SampleSelection): number {
	const source = pcmSample(doc, index), chns = source.numChannels, start = clamp(sel.start, 0, source.nLength), end = Math.min(sel.end, source.nLength);
	if(start >= end) fail('Nothing is selected.');
	return doc.edit('Copy Selection to New Sample', ['sample:count', 'sample:*'], () => {
		const target = doc.insertSample(index), smp = doc.snd.Samples[target];
		replaceWaveform(smp, end - start, (dst, src) => dst.set(src.subarray(start * chns, end * chns)));
		applyLoop(smp, { start: 0, end: 0 }, false);
		applyLoop(smp, { start: 0, end: 0 }, true);
		smp.cues.fill(D.MAX_SAMPLE_LENGTH);
		smp.uFlags &= ~D.SMP_KEEPONDISK;
		return target;
	});
}

/** Positions of a grid that divides a sample into a number of segments, or into segments of a given length. */
export const gridPoints = (length: number, segmentLength: number): number[] =>
	segmentLength > 1 ? Array.from({ length: Math.ceil(length / segmentLength) - 1 }, (_, i) => Math.round((i + 1) * segmentLength)).filter(p => p < length) : [];

/**
 * Cuts a sample at the given positions, or at its cue points. The first part stays in the sample, and the others are moved to new samples
 * (and instruments, if the module uses them). Returns the indexes of the new samples.
 */
export function sliceSample(doc: SongDocument, index: number, points: readonly number[] = pcmSample(doc, index).cues): number[] {
	const { snd } = doc, source = pcmSample(doc, index), chns = source.numChannels;
	const cuts = [...new Set(points)].filter(p => p > 0 && p < source.nLength).sort((a, b) => a - b);
	if(!cuts.length) fail('There are no positions at which the sample can be cut.');
	return doc.edit('Slice Sample', ['sample:count', 'sample:*', 'instrument:count', 'instrument:*'], () => {
		const slices = cuts.map((start, i) => {
			const end = cuts[i + 1] ?? source.nLength, target = doc.insertSample(index), smp = snd.Samples[target];
			replaceWaveform(smp, end - start, (dst, src) => dst.set(src.subarray(start * chns, end * chns)));
			for(const sustain of [false, true]) {
				const loop = getLoop(smp, sustain);
				applyLoop(smp, { ...loop, start: Math.max(0, loop.start - start), end: loop.end - start }, sustain);
			}
			smp.cues.fill(D.MAX_SAMPLE_LENGTH);
			smp.uFlags &= ~D.SMP_KEEPONDISK;
			if(snd.m_nInstruments) snd.Instruments[doc.insertInstrument({ sample: target })]!.name = smp.name;
			return target;
		});
		resize(source, cuts[0]);
		source.uFlags &= ~D.SMP_KEEPONDISK;
		return slices;
	});
}

// ---------------------------------------------------------------- Waveform

export interface AmplifyOptions {
	/** Gain, 1 = unchanged. */
	factor: number;
	/** Gain at the start of a fade-in or at the end of a fade-out. With both, each one takes half of the selection. */
	fadeIn?: number;
	fadeOut?: number;
	fadeLaw?: FadeLaw;
}

export function amplifySample(doc: SongDocument, index: number, { factor, fadeIn, fadeOut, fadeLaw = 'linear' }: AmplifyOptions, sel?: SampleSelection): void {
	process(doc, index, 'Amplify', sel, range => {
		const { start, end } = range, mid = (start + end) >> 1, part = (from: number, to: number): Range => rangeOf(range.smp, { ...sel, start: from, end: to });
		if(fadeIn !== undefined && fadeOut !== undefined) {
			amplifyRange(part(start, mid), fadeIn, factor, true, fadeLaw);
			amplifyRange(part(mid, end), factor, fadeOut, false, fadeLaw);
		} else if(fadeIn !== undefined) {
			amplifyRange(range, fadeIn, factor, true, fadeLaw);
		} else if(fadeOut !== undefined) {
			amplifyRange(range, factor, fadeOut, false, fadeLaw);
		} else {
			amplifyRange(range, factor, factor, true, 'linear');
		}
	});
}

function amplifyRange({ data, start, end, first, last, stride }: Range, from: number, to: number, isFadeIn: boolean, law: FadeLaw): void {
	if(end - start < 2) return;
	const fade = FADE_LAWS[law], length = (last - first) + (stride > 1 ? first % stride : 0), scale = 1 / length;
	const offset = isFadeIn ? from : to, diff = isFadeIn ? to - from : from - to;
	const constant = from === to ? fade(from) : 0;
	for(let i = first, pos = 0; i < last; i += stride, pos += stride) {
		const amp = diff ? offset + fade((isFadeIn ? pos : length - pos) * scale) * diff : constant;
		data[i] = saturate(data, roundHalfAway(amp * data[i]));
	}
}

/** Fades the start of the sample in or its end out, if one of them is selected. Returns false if the selection is not suitable. */
export function quickFade(doc: SongDocument, index: number, sel: SampleSelection): boolean {
	const { nLength } = pcmSample(doc, index), fadeIn = sel.start === 0, fadeOut = sel.end === nLength;
	if(sel.end <= sel.start || (!fadeIn && !fadeOut)) return false;
	amplifySample(doc, index, { factor: 1, fadeIn: fadeIn ? 0 : undefined, fadeOut: fadeOut ? 0 : undefined }, sel);
	return true;
}

/** Highest and lowest value, for example for drawing the waveform. */
export function minMax(data: Waveform, first: number, last: number, stride: number): [min: number, max: number] {
	let min = Infinity, max = -Infinity;
	for(let i = first; i < last; i += stride) {
		const v = data[i];
		if(v < min) min = v;
		if(v > max) max = v;
	}
	return [min, max];
}

/** Amplifies the selection to full scale. */
export function normalizeSample(doc: SongDocument, index: number, sel?: SampleSelection): void {
	process(doc, index, 'Normalize', sel, ({ data, first, last, stride }) => {
		const [min, max] = minMax(data, first, last, stride), peak = Math.max(-min, max), scale = fullScale(data);
		if(peak >= scale - 1) return;
		for(let i = first; i < last; i += stride) data[i] = Math.trunc((data[i] * scale) / (peak + 1));
	});
}

/** Centres the waveform and normalizes it. Returns the offset that has been removed, or 0. */
export function removeDCOffset(doc: SongDocument, index: number, sel?: SampleSelection): number {
	let removed = 0;
	process(doc, index, 'Remove DC Offset', sel, ({ smp, data, start, end, first, last, stride }) => {
		const scale = fullScale(data);
		let sum = 0;
		for(let i = first; i < last; i += stride) sum += data[i] / scale;
		const offset = -sum / (((end - start) * smp.numChannels) / stride);
		if(!saturateRoundInt32(offset * scale)) return;
		const [min, max] = minMax(data, first, last, stride);
		const amplify = 1 / Math.max(max / scale + offset, -(min / scale + offset)), shift = offset * (scale * amplify);
		for(let i = first; i < last; i += stride) data[i] = saturate(data, roundHalfAway(data[i] * amplify + shift));
		if(doc.snd.m_nType & (IT | MPT) && stride === 1 && end - start === smp.nLength) {
			smp.nGlobalVol = Math.min(saturateRoundUint32(smp.nGlobalVol / amplify), 64);
		}
		removed = offset;
	});
	return removed;
}

export function reverseSample(doc: SongDocument, index: number, sel?: SampleSelection): void {
	process(doc, index, 'Reverse', sel, ({ smp, data, start, end, first, stride }) => {
		const chns = smp.numChannels;
		for(let a = start * chns, b = (end - 1) * chns; a < b; a += chns, b -= chns) {
			for(let c = stride > 1 ? first % chns : 0; c < chns; c += stride) [data[a + c], data[b + c]] = [data[b + c], data[a + c]];
		}
	});
}

/** Inverts the phase. */
export function invertSample(doc: SongDocument, index: number, sel?: SampleSelection): void {
	process(doc, index, 'Invert', sel, ({ data, first, last, stride }) => {
		for(let i = first; i < last; i += stride) data[i] = ~data[i];
	});
}

/** Repairs samples that have been imported with the wrong sign. */
export function unsignSample(doc: SongDocument, index: number, sel?: SampleSelection): void {
	process(doc, index, 'Unsign', sel, ({ data, first, last, stride }) => {
		const offset = fullScale(data);
		for(let i = first; i < last; i += stride) data[i] += offset;
	});
}

/** Replaces the selection by a straight line between the values at its ends, or silence at the ends of the sample. */
export function silenceSample(doc: SongDocument, index: number, sel: SampleSelection): void {
	process(doc, index, 'Silence', sel, ({ smp, data, start, end, first, stride }) => {
		const chns = smp.numChannels, length = end - start;
		for(let c = stride > 1 ? first % chns : 0; c < chns; c += stride) {
			const at = start * chns + c, base = start === 0 ? 0 : data[at], dest = end === smp.nLength ? 0 : data[at + (length - 1) * chns];
			for(let i = 0; i < length; i++) data[at + i * chns] = base + (length > 1 ? Math.trunc(((dest - base) * i) / (length - 1)) : 0);
		}
	});
}

/** Changes the width of a stereo sample: 0 = mono, 100 = unchanged, 200 = twice as wide. Negative values also exchange the channels. */
export function changeStereoSeparation(doc: SongDocument, index: number, percent: number, sel?: SampleSelection): void {
	if(pcmSample(doc, index).numChannels !== 2) fail('The sample is not stereo.');
	process(doc, index, 'Stereo Separation', sel && { start: sel.start, end: sel.end }, ({ data, first, last }) => {
		const separation = Math.trunc(roundHalfAway(clamp(percent, -200, 200) * (65536 / 100)) / 2), same = 32768 + separation, other = 32768 - separation;
		for(let i = first; i < last; i += 2) {
			const l = data[i], r = data[i + 1];
			data[i] = saturate(data, Math.floor((l * same + r * other) / 65536));
			data[i + 1] = saturate(data, Math.floor((l * other + r * same) / 65536));
		}
	});
}

export interface CrossfadeOptions {
	/** Number of frames, limited by the loop and the frames in front of it. */
	length: number;
	/** 0 = constant volume, for similar waveforms; 100 = constant power. */
	law?: number;
	/** Also fades from the loop to the part behind it, so that the transition after leaving the loop is smooth. */
	afterLoop?: boolean;
	sustain?: boolean;
}

/** Longest possible crossfade of a loop. */
export function maxCrossfade(smp: ModSample, sustain = false): number {
	const { start, end } = getLoop(smp, sustain);
	return Math.min(smp.nLength, start, end >> 1);
}

/** Fades the end of the loop to the part in front of it, so that it can be repeated without clicks. */
export function crossfadeLoop(doc: SongDocument, index: number, { length, law = 50, afterLoop = true, sustain = false }: CrossfadeOptions): void {
	const smp = pcmSample(doc, index), { start, end } = getLoop(smp, sustain);
	if(end <= start || end > smp.nLength) fail('The sample has no loop.');
	if(!start) fail('Crossfade requires the sample to have data before the loop start.');
	const count = Math.min(Math.round(length), maxCrossfade(smp, sustain));
	if(count < 2) fail('The crossfade is too short.');
	process(doc, index, 'Crossfade', undefined, () => { applyCrossfade(smp, count, law, afterLoop, sustain); });
}
/** Fades the loop of a sample without recording the change. The arguments must be valid. */
export function applyCrossfade(smp: ModSample, count: number, law: number, afterLoop: boolean, sustain: boolean): void {
	const { start, end } = getLoop(smp, sustain), chns = smp.numChannels, data = waveform(smp), exponent = 1 - clamp(law, 0, 100) / 200;
	const fade = (fadeIn: number, fadeOut: number, target: number, elements: number): void => {
		const scale = 1 / elements;
		for(let i = 0; i < elements; i++) {
			data[target + i] = saturate(data, Math.trunc(data[fadeIn + i] * Math.pow(i * scale, exponent) + data[fadeOut + i] * Math.pow((elements - i) * scale, exponent)));
		}
	};
	fade((start - count) * chns, (end - count) * chns, (end - count) * chns, count * chns);
	if(afterLoop) fade(end * chns, start * chns, end * chns, Math.min(smp.nLength - end, count) * chns);
}

/** Replaces a ping-pong loop by a forward loop that sounds the same. */
export function unrollPingPongLoop(doc: SongDocument, index: number, sustain = false): void {
	const smp = pcmSample(doc, index);
	if(!getLoop(smp, sustain).pingpong) fail('The sample has no ping-pong loop.');
	doc.edit('Convert Ping-Pong Loop', `sample:${index}`, () => {
		if(!convertPingPongLoop(smp, sustain)) fail('The sample would be too long.');
	});
}

/** Draws a line between two points of a channel. The values are relative to full scale (-1 to 1). */
export function drawSample(doc: SongDocument, index: number, channel: number, from: readonly [pos: number, value: number], to: readonly [pos: number, value: number], options?: EditOptions): void {
	const smp = pcmSample(doc, index);
	doc.edit('Draw Sample', `sample:${index}`, () => {
		const data = waveform(smp), chns = smp.numChannels, scale = fullScale(data);
		const [[x1, v1], [x2, v2]] = (from[0] <= to[0] ? [from, to] : [to, from]).map(([x, v]) => [clamp(Math.round(x), 0, smp.nLength - 1), saturate(data, Math.round(v * scale))]);
		for(let x = x1; x <= x2; x++) data[x * chns + channel] = x2 > x1 ? v2 + Math.round(((v1 - v2) * (x2 - x)) / (x2 - x1)) : v2;
	}, options);
}

// ---------------------------------------------------------------- Format

/** Changes the bit depth of a sample. */
export function setBitDepth(doc: SongDocument, index: number, bits: 8 | 16): void {
	const smp = pcmSample(doc, index);
	if(smp.is16Bit === (bits === 16)) return;
	doc.edit(`${bits}-Bit Conversion`, `sample:${index}`, () => convertBitDepth(smp, bits));
}
function convertBitDepth(smp: ModSample, bits: 8 | 16): void {
	if(smp.is16Bit === (bits === 16)) return;
	replaceWaveform(smp, smp.nLength, (dst, src) => {
		for(let i = 0; i < src.length; i++) dst[i] = bits === 8 ? src[i] >> 8 : src[i] * 256;
	}, smp.uFlags ^ D.CHN_16BIT);
}

function makeStereo(smp: ModSample): void {
	replaceWaveform(smp, smp.nLength, (dst, src) => {
		for(let i = 0; i < src.length; i++) dst[2 * i] = dst[2 * i + 1] = src[i];
	}, smp.uFlags | D.CHN_STEREO);
}
export function convertToStereo(doc: SongDocument, index: number): void {
	const smp = pcmSample(doc, index);
	if(smp.numChannels > 1) return;
	doc.edit('Stereo Conversion', `sample:${index}`, () => makeStereo(smp));
}

function makeMono(smp: ModSample, mode: 'mix' | 'left' | 'right'): void {
	const channel = mode === 'right' ? 1 : 0;
	replaceWaveform(smp, smp.nLength, (dst, src) => {
		for(let i = 0; i < dst.length; i++) dst[i] = mode === 'mix' ? (src[2 * i] + src[2 * i + 1] + 1) >> 1 : src[2 * i + channel];
	}, smp.uFlags & ~D.CHN_STEREO);
}
export function convertToMono(doc: SongDocument, index: number, mode: 'mix' | 'left' | 'right' = 'mix'): void {
	const smp = pcmSample(doc, index);
	if(smp.numChannels < 2) return;
	doc.edit('Mono Conversion', `sample:${index}`, () => makeMono(smp, mode));
}

/** Moves the right channel of a stereo sample to a new sample, and creates an instrument for it if necessary. Returns the new index. */
export function splitStereo(doc: SongDocument, index: number): number {
	const left = pcmSample(doc, index), { snd } = doc;
	if(left.numChannels < 2) fail('The sample is not stereo.');
	return doc.edit('Split Stereo Sample', ['sample:count', 'sample:*', 'instrument:count', 'instrument:*'], () => {
		const target = doc.insertSample(index), right = snd.Samples[target];
		makeMono(left, 'left');
		makeMono(right, 'right');
		if(snd.m_nType & (IT | MPT | XM)) {
			left.uFlags |= D.CHN_PANNING;
			left.nPan = 0;
			right.uFlags |= D.CHN_PANNING;
			right.nPan = 256;
		}
		const parent = snd.Instruments.findIndex((ins, i) => i > 0 && i <= snd.m_nInstruments && ins?.Keyboard.includes(index));
		if(parent > 0) {
			const { Keyboard } = snd.Instruments[doc.insertInstrument({ duplicate: parent })]!;
			for(let i = 0; i < Keyboard.length; i++) if(Keyboard[i] === index) Keyboard[i] = target;
		}
		return target;
	});
}

// ---------------------------------------------------------------- Resampling

export type ResampleMode = 'best' | 'nearest' | 'linear' | 'cubic' | 'sinc' | 'sincLowpass';

const RESAMPLE_MODES: Readonly<Record<Exclude<ResampleMode, 'best'>, number>> = {
	nearest: D.SRCMODE_NEAREST, linear: D.SRCMODE_LINEAR, cubic: D.SRCMODE_CUBIC, sinc: D.SRCMODE_SINC8, sincLowpass: D.SRCMODE_SINC8LP,
};

export interface ResampleOptions {
	/** `best` is a long windowed sinc filter, the others are those of the mixer. */
	mode?: ResampleMode;
	/** Adjusts the parameters of the offset commands that are used with this sample. */
	updateOffsets?: boolean;
	/** Transposes the notes, so that the sample keeps its pitch if only a selection is resampled. */
	updateNotes?: boolean;
}

/** Changes the sample rate, and thus the length of the sample or selection. Returns the end of the resampled selection. */
export function resampleSample(doc: SongDocument, index: number, newRate: number, { mode = 'best', updateOffsets = false, updateNotes = false }: ResampleOptions = {}, sel?: SampleSelection): number {
	const { snd, specs } = doc, smp = pcmSample(doc, index), oldRate = sampleRate(snd, smp), { nLength: oldLength, numChannels: chns, cues: oldCues } = smp;
	newRate = Math.round(newRate);
	const { start, end } = rangeOf(smp, sel), single = isSingleChannel(smp, sel), selLength = end - start;
	const newSelLength = muldivr(selLength, newRate, oldRate), newSelEnd = start + newSelLength;
	// The other channel must not be shortened.
	const newLength = Math.max(single ? oldLength : 0, oldLength - selLength + newSelLength);
	if(newRate < 1 || newLength < 2) fail('The sample would be too short.');
	if(newRate === oldRate) return end;
	const movePoint = (point: number): number => Math.min(newLength, point >= oldLength ? newLength
		: point >= end ? point + newSelLength - selLength
		: point > start ? start + muldivr(point - start, newRate, oldRate) : point);
	const parts: Part[] = [`sample:${index}`];
	if(!single && (updateOffsets || updateNotes)) parts.push('pattern:*');

	doc.edit(newRate > oldRate ? 'Upsample' : 'Downsample', parts, () => {
		const { data, start: origin } = smp;
		replaceWaveform(smp, newLength, (dst, src) => {
			dst.set(src.subarray(0, start * chns));
			if(!single) dst.set(src.subarray(end * chns), newSelEnd * chns);
			for(let c = 0; c < chns; c++) {
				if(single && c !== sel!.channel) {
					for(let i = c; i < src.length; i += chns) dst[i] = src[i];
					continue;
				}
				if(single) for(let i = end * chns + c, o = newSelEnd * chns + c; i < src.length; i += chns, o += chns) dst[o] = src[i];
				const out = dst.subarray(start * chns + c, newSelEnd * chns);
				if(mode === 'best') resampleSinc(out, newSelLength, src, start, selLength, c, chns, oldRate, newRate);
				else resampleMixer(out, newSelLength, RESAMPLE_MODES[mode], data!, origin + c, start, chns, oldRate, newRate);
			}
		});
		if(!single) mapPoints(smp, movePoint);

		const transpose = 12 * Math.log2(newRate / oldRate), semitones = saturateRoundInt32(transpose);
		if(!single && (updateOffsets || (updateNotes && semitones))) {
			for(const pat of snd.Patterns) {
				pat?.forEach(m => {
					if(snd.GetSampleIndex(m.note, m.instr) !== index) return;
					if(updateOffsets) adjustOffset(m);
					if(updateNotes && semitones && m.isNote()) m.note = clamp(m.note + semitones, specs.noteMin, specs.noteMax);
				});
			}
		}
		if((selLength !== oldLength || single) && !updateNotes) return;
		if(snd.m_nType === MOD) {
			// Only the finetune can be stored
			let finetune = Math.trunc(smp.nFineTune / 16) + saturateRoundInt32((transpose - semitones) * 8);
			if(finetune >= 8) finetune -= 16;
			else if(finetune < -8) finetune += 16;
			smp.nFineTune = finetune * 16;
		} else {
			smp.nC5Speed = newRate;
			smp.frequencyToTranspose();
		}
	});
	return newSelEnd;

	function adjustOffset(m: ModCommand): void {
		if((m.command !== D.CMD_OFFSET && m.command !== D.CMD_REVERSEOFFSET) || !m.param) return;
		const cue = m.volcmd === D.VOLCMD_OFFSET ? m.vol : -1;
		// Offsets that are a percentage do not change
		if(cue === 0) return;
		const base = (cues: readonly number[]): number => (cue > 0 && cue <= cues.length ? cues[cue - 1] : 0);
		const point = movePoint(m.param * 256 + base(oldCues)) - base(smp.cues);
		m.param = clamp(Math.floor((point + 128) / 256), 1, 255);
	}
}

/** Resamples one channel with the interpolation of the mixer. */
function resampleMixer(out: Waveform, count: number, mode: number, data: Waveform, origin: number, start: number, chns: number, oldRate: number, newRate: number): void {
	const increment = (BigInt(oldRate) << 32n) / BigInt(newRate), buffer = new Int32Array(4096), is8Bit = data instanceof Int8Array;
	let position = BigInt(start) << 32n;
	for(let done = 0; done < count; done += buffer.length) {
		const n = Math.min(buffer.length, count - done);
		interpolate(buffer, n, mode, data, origin, chns, position, increment);
		position += increment * BigInt(n);
		for(let i = 0; i < n; i++) out[(done + i) * chns] = is8Bit ? saturate(data, (buffer[i] + 128) >> 8) : saturate(data, buffer[i]);
	}
}

const SINC_ZEROS = 48;
const SINC_STEPS = 512;
let sincTable: Float64Array | null = null;

/** Sinc function with a Kaiser window, up to its zero crossing number {@link SINC_ZEROS}. */
function getSincTable(): Float64Array {
	if(sincTable) return sincTable;
	const bessel = (x: number): number => {
		let sum = 1, term = 1;
		for(let k = 1; term > sum * 1e-17; k++) {
			term *= (x / (2 * k)) ** 2;
			sum += term;
		}
		return sum;
	};
	const beta = 9, size = SINC_ZEROS * SINC_STEPS;
	sincTable = new Float64Array(size + 2);
	for(let i = 0; i < size; i++) {
		const x = i / SINC_STEPS, window = bessel(beta * Math.sqrt(1 - (i / size) ** 2)) / bessel(beta);
		sincTable[i] = window * (i ? Math.sin(Math.PI * x) / (Math.PI * x) : 1);
	}
	return sincTable;
}

/** Resamples one channel with a steep low-pass filter. The signal is continued with its first and last value. */
function resampleSinc(out: Waveform, count: number, src: Waveform, start: number, length: number, channel: number, chns: number, oldRate: number, newRate: number): void {
	const table = getSincTable(), step = oldRate / newRate;
	// The transition band ends at the lower one of both Nyquist frequencies.
	const cutoff = Math.min(1, newRate / oldRate) * 0.94, radius = SINC_ZEROS / cutoff, tableStep = cutoff * SINC_STEPS;
	const base = start * chns + channel;
	for(let i = 0; i < count; i++) {
		const pos = i * step, from = Math.ceil(pos - radius), to = Math.floor(pos + radius);
		let sum = 0, weight = 0;
		for(let j = from; j <= to; j++) {
			const t = Math.abs(j - pos) * tableStep, k = Math.floor(t);
			const w = table[k] + (table[k + 1] - table[k]) * (t - k);
			weight += w;
			sum += w * src[base + (j < 0 ? 0 : j >= length ? length - 1 : j) * chns];
		}
		out[i * chns] = saturate(out, roundHalfAway(sum / weight));
	}
}

// ---------------------------------------------------------------- Clipboard

export interface SamplePasteOptions {
	/**
	 * `replace` the whole sample, `insert` at the position or instead of the selection, or `mix` with the existing waveform (which results in 16 bits).
	 * The first one is always used for empty samples.
	 */
	mode?: 'replace' | 'insert' | 'mix';
	/** Gains for mixing. */
	originalGain?: number;
	pastedGain?: number;
}

/** Pastes another sample, for example one that has been read from a file, at a position or selection. Returns the range of the pasted frames. */
export function pasteSample(doc: SongDocument, index: number, source: ModSample, sel: SampleSelection = { start: 0, end: 0 }, { mode = 'replace', originalGain = 1, pastedGain = 1 }: SamplePasteOptions = {}): SampleSelection {
	const smp = existingSample(doc, index), pasted = source.nLength, start = clamp(sel.start, 0, smp.nLength), selLength = Math.max(0, Math.min(sel.end, smp.nLength) - start);
	const src = copySample(new ModSample(), source);
	return doc.edit('Paste', `sample:${index}`, (): SampleSelection => {
		if(mode === 'replace' || !hasWaveform(smp) || !hasWaveform(src)) {
			const { name, filename } = smp;
			copySample(smp, src);
			smp.name ||= name;
			smp.filename ||= filename;
			return { start: 0, end: pasted };
		}
		const single = isSingleChannel(smp, sel), channel = sel.channel ?? 0;
		if(!single && src.numChannels > smp.numChannels) makeStereo(smp);
		const chns = smp.numChannels, srcChns = src.numChannels;
		if(mode === 'mix' || src.is16Bit) convertBitDepth(smp, 16);
		const shift = smp.is16Bit && !src.is16Bit ? 256 : 1, from = waveform(src);
		/** Value for an output channel, or the average of all channels. */
		const read = (frame: number, c: number): number => {
			if(!single) return from[frame * srcChns + (c % srcChns)] * shift;
			let sum = 0;
			for(let s = 0; s < srcChns; s++) sum += from[frame * srcChns + s] * shift;
			return Math.trunc(sum / srcChns);
		};
		if(mode === 'mix') {
			const oldLength = smp.nLength, gain = pastedGain;
			replaceWaveform(smp, Math.max(oldLength, start + pasted), (dst, old) => {
				for(let i = 0; i < dst.length; i++) {
					const frame = Math.floor(i / chns) - start, c = i % chns;
					const mixed = frame >= 0 && frame < pasted && (!single || c === channel) ? roundHalfAway(read(frame, c) * gain) : 0;
					dst[i] = saturate(dst, (i < old.length ? roundHalfAway(old[i] * originalGain) : 0) + mixed);
				}
			});
		} else {
			if(pasted > selLength) insertFrames(smp, pasted - selLength, start, single ? channel : undefined);
			const dst = waveform(smp);
			for(let i = 0; i < pasted; i++) {
				if(single) dst[(start + i) * chns + channel] = read(i, 0);
				else for(let c = 0; c < chns; c++) dst[(start + i) * chns + c] = read(i, c);
			}
		}
		return { start, end: start + pasted, channel: single ? sel.channel : undefined };
	});
}

/** Copies the selection to a new sample that belongs to no module, for the clipboard or for saving it. */
export function copySelection(doc: SongDocument, index: number, sel?: SampleSelection): ModSample {
	const source = pcmSample(doc, index), { start, end } = rangeOf(source, sel), smp = copySample(new ModSample(), source), chns = source.numChannels;
	if(end - start !== smp.nLength) {
		replaceWaveform(smp, end - start, (dst, src) => dst.set(src.subarray(start * chns, end * chns)));
		mapPoints(smp, point => (point >= start && point <= end ? point - start : point < start ? 0 : D.MAX_SAMPLE_LENGTH));
		smp.sanitizeLoops();
	}
	if(isSingleChannel(source, sel)) makeMono(smp, sel!.channel ? 'right' : 'left');
	return smp;
}

// ---------------------------------------------------------------- Loop search

const LOOP_ACCURACY = 7;

const isSmoothLoop = (start0: number, start1: number, end0: number, end1: number): boolean => {
	if(Math.abs(end0 - start0) > LOOP_ACCURACY || Math.abs(end1 - start1) > LOOP_ACCURACY) return false;
	let start = start1 - start0, end = end1 - end0;
	if(!start) start = end >> 7;
	if(!end) end = start >> 7;
	return (start ^ end) >= 0 && Math.abs(end - start) < LOOP_ACCURACY;
};
/** The waveform must be almost flat at the ends of a ping-pong loop. */
const isSmoothTurn = (d0: number, d1: number, d2: number, isStart: boolean): boolean => {
	if(!d0) d0 = d1 >> 7;
	if(!d1) d1 = d0 >> 7;
	const flat = (d: number): boolean => d === 0 || d === -1;
	return (d0 ^ d1) >= 0 && flat(d1) && flat(d0) && flat(d2) && !(isStart && d1 === -1);
};

export interface LoopSearch {
	direction: 1 | -1;
	sustain?: boolean;
	/** Moves both ends of the loop, so that it keeps its length. */
	moveLoop?: boolean;
}

/** Searches for the next start of the loop at which it can be repeated smoothly. Returns null if there is none. */
export function findLoopStart(smp: ModSample, { direction, sustain = false, moveLoop = false }: LoopSearch): number | null {
	const { start, end, pingpong } = getLoop(smp, sustain), length = end - start, at = highBytes(smp);
	const last = moveLoop ? smp.nLength - length : Math.max(end, 16) - 16;
	for(let i = start + direction; i >= 0 && (direction < 0 || i <= last); i += direction) {
		const target = moveLoop ? i + length : end;
		if(pingpong ? isSmoothTurn(at(i + 2) - at(i + 1), at(i + 1) - at(i), at(i + 2) - at(i), true)
			: isSmoothLoop(at(target - 1), at(target), at(i), at(i + 1))) return i;
	}
	return null;
}
/** Searches for the next end of the loop at which it can be repeated smoothly. Returns null if there is none. */
export function findLoopEnd(smp: ModSample, { direction, sustain = false, moveLoop = false }: LoopSearch): number | null {
	const { start, end, pingpong } = getLoop(smp, sustain), length = end - start, at = highBytes(smp);
	const first = moveLoop ? length : start + 16;
	for(let i = end + direction; direction < 0 ? i >= first : i <= smp.nLength; i += direction) {
		const target = moveLoop ? i - length : start;
		if(pingpong ? isSmoothTurn(at(i + 1) - at(i), at(i + 2) - at(i + 1), at(i + 2) - at(i), false)
			: isSmoothLoop(at(target), at(target + 1), at(i), at(i + 1))) return i;
	}
	return null;
}
/** Upper byte of the left channel. The bytes are treated as unsigned, and the guard area may be read. */
function highBytes(smp: ModSample): (frame: number) => number {
	const { data, start, numChannels, is16Bit } = smp;
	return frame => {
		const v = data![start + Math.min(frame, smp.nLength + LOOKAHEAD - 1) * numChannels];
		return (is16Bit ? toInt16(v) >> 8 : toInt8(v)) & 0xFF;
	};
}
