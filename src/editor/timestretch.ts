// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of the "LoFi" algorithm of tracklib/TimeStretchPitchShift.cpp.

import * as D from '../defs.ts';
import { roundHalfAway } from '../util.ts';
import { type SongDocument, fail } from './document.ts';
import { applyLoop, getLoop, isSingleChannel, mapPoints, pcmSample, rangeOf, replaceWaveform, type SampleSelection } from './sampleedit.ts';

export interface StretchOptions {
	/** New length relative to the old one, 1 = unchanged. */
	stretch?: number;
	/** Frequency relative to the old one, 1 = unchanged. */
	pitch?: number;
	/** Length of the repeated parts in frames; at least 16. Low frequencies need longer ones. */
	grainSize?: number;
}

const OVERLAP_AT = 0.8;
const FRACT = 2 ** 32;
const toFixedPoint = (v: number): number => Math.trunc(v * FRACT) / FRACT;

/**
 * Changes length and pitch independently, in the way of old hardware samplers: The sample is divided into grains of a fixed size,
 * which are repeated or skipped and faded into each other. Returns the end of the stretched selection.
 */
export function stretchSample(doc: SongDocument, index: number, { stretch = 1, pitch = 1, grainSize = 1024 }: StretchOptions, sel?: SampleSelection): number {
	const smp = pcmSample(doc, index), { start, end } = rangeOf(smp, sel), { nLength: oldLength, numChannels: chns } = smp, single = isSingleChannel(smp, sel);
	const ratio = Math.fround(stretch), speed = Math.fround(pitch), scale = (length: number): number => roundHalfAway(Math.fround(Math.fround(length) * ratio));
	const count = scale(end - start), newLength = Math.max(single ? oldLength : 0, oldLength - (end - start) + count);
	if(count < 2) fail('The sample would be too short.');
	if(grainSize < 16) fail('The grain size must be at least 16.');
	if(oldLength < grainSize) fail('The sample is shorter than a grain.');

	doc.edit(pitch === 1 ? 'Time Stretch' : stretch === 1 ? 'Pitch Shift' : 'Time Stretch and Pitch Shift', `sample:${index}`, () => {
		replaceWaveform(smp, newLength, (dst, src) => {
			dst.set(src.subarray(0, start * chns));
			if(!single) dst.set(src.subarray(end * chns), (start + count) * chns);
			for(let c = 0; c < chns; c++) {
				if(single && c !== sel!.channel) {
					for(let i = c; i < src.length; i += chns) dst[i] = src[i];
					continue;
				}
				if(single) for(let i = end * chns + c, o = (start + count) * chns + c; i < src.length; i += chns, o += chns) dst[o] = src[i];
				stretchChannel(dst.subarray(start * chns + c), count, src, start, c, chns, ratio, speed, Math.round(grainSize));
			}
		});
		if(single) return;
		mapPoints(smp, point => (point > start ? Math.min(start + scale(point - start), D.MAX_SAMPLE_LENGTH) : point));
		applyLoop(smp, getLoop(smp), false);
		applyLoop(smp, getLoop(smp, true), true);
	});
	return start + count;
}

type Waveform = Int8Array | Int16Array;

function stretchChannel(dst: Waveform, count: number, src: Waveform, start: number, channel: number, chns: number, ratio: number, speed: number, grainSize: number): void {
	const length = src.length / chns, increment = toFixedPoint(speed), overlapStart = toFixedPoint(grainSize * OVERLAP_AT);
	// Grains always start at an integer position to avoid resampling artifacts when the pitch is unchanged.
	const nextGrain = roundHalfAway((grainSize * OVERLAP_AT) / Math.fround(ratio * speed)), overlapScale = 1 / (grainSize - overlapStart);
	const read = (offset: number, pos: number): number => {
		const whole = Math.floor(pos), i = offset + whole;
		if(i >= length) return 0;
		const a = src[i * chns + channel], b = i + 1 < length ? src[(i + 1) * chns + channel] : src[(length - 1) * chns + channel];
		return a + (((b - a) * Math.floor((pos - whole) * 32768)) / 32768 | 0);
	};
	let offset = start, pos = 0, nextOffset = 0, nextPos = 0, overlap = false;
	for(let i = 0; i < count; i++) {
		let v = read(offset, pos);
		if(overlap) v = roundHalfAway(v + (read(nextOffset, nextPos) - v) * ((pos - overlapStart) * overlapScale));
		dst[i * chns] = v;
		pos += increment;
		nextPos += increment;
		if(!overlap && pos >= overlapStart) {
			overlap = true;
			nextOffset = offset + nextGrain;
			nextPos = 0;
		}
		if(nextPos >= grainSize) overlap = false;
		if(overlap && pos >= grainSize) {
			overlap = false;
			offset = nextOffset;
			pos = nextPos;
		}
	}
}
