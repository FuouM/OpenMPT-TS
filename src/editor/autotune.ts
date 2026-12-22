// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// TypeScript port of mptrack/Autotune.cpp and the McLeod pitch method of the pitch-detection library:
//
// MIT License, Copyright (c) 2018 Sevag Hanssian
// Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files
// (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge,
// publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so,
// subject to the following conditions: The above copyright notice and this permission notice shall be included in all copies or
// substantial portions of the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT
// NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
// COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

import * as D from '../defs.ts';
import type { ModSample } from '../sample.ts';
import { saturateRoundUint32 } from '../util.ts';
import { type SongDocument, fail } from './document.ts';
import { type SampleSelection, isSingleChannel, pcmSample, rangeOf, sampleRate, waveform } from './sampleedit.ts';

/** Lowest frequency that can be found in Hz */
const LOWEST_PITCH = 40;
const f = Math.fround;

/** In-place FFT; the inverse one is not scaled. */
class FFT {
	private readonly size: number;
	private readonly cos: Float64Array;
	private readonly sin: Float64Array;
	private readonly reversed: Uint32Array;

	constructor(order: number) {
		const size = this.size = 1 << order;
		this.cos = Float64Array.from({ length: size / 2 }, (_, i) => Math.cos(2 * Math.PI * i / size));
		this.sin = Float64Array.from({ length: size / 2 }, (_, i) => Math.sin(2 * Math.PI * i / size));
		this.reversed = new Uint32Array(size);
		for(let i = 1; i < size; i++) this.reversed[i] = (this.reversed[i >> 1] >> 1) | (i & 1 ? size >> 1 : 0);
	}
	transform(re: Float64Array, im: Float64Array): void {
		const { size, cos, sin, reversed } = this;
		for(let i = 0; i < size; i++) {
			const j = reversed[i];
			if(j <= i) continue;
			const [r, m] = [re[i], im[i]];
			re[i] = re[j];
			im[i] = im[j];
			re[j] = r;
			im[j] = m;
		}
		for(let half = 1; half < size; half *= 2) {
			const step = size / (2 * half);
			for(let start = 0; start < size; start += 2 * half) {
				for(let i = 0; i < half; i++) {
					const a = start + i, b = a + half, c = cos[i * step], s = -sin[i * step];
					const r = re[b] * c - im[b] * s, m = re[b] * s + im[b] * c;
					re[b] = re[a] - r;
					im[b] = im[a] - m;
					re[a] += r;
					im[a] += m;
				}
			}
		}
	}
}

/** Positions of the highest peak in every positive section of the autocorrelation */
function findPeaks(data: Float32Array): number[] {
	const peaks: number[] = [], last = data.length - 1;
	let pos = 0, best = 0;
	while(pos < last / 3 && data[pos] > 0) pos++;
	while(pos < last && data[pos] <= 0) pos++;
	pos ||= 1;
	while(pos < last) {
		if(data[pos] > data[pos - 1] && data[pos] >= data[pos + 1] && (!best || data[pos] > data[best])) best = pos;
		pos++;
		if(pos < last && data[pos] <= 0) {
			if(best) peaks.push(best);
			best = 0;
			while(pos < last && data[pos] <= 0) pos++;
		}
	}
	if(best) peaks.push(best);
	return peaks;
}

/** Position and height of a peak between the values */
function interpolatePeak(data: Float32Array, x: number): [pos: number, value: number] {
	const den = f(f(data[x + 1] + data[x - 1]) - f(2 * data[x])), delta = f(data[x - 1] - data[x + 1]);
	return den ? [x + delta / (2 * den), data[x] - delta * delta / (8 * den)] : [x, data[x]];
}

/** Finds the pitch of a sound with a power of two as length. Returns 0 if there is none. */
function detectPitch(audio: Float64Array, rate: number, fft: FFT, re: Float64Array, im: Float64Array): number {
	const size = audio.length;
	re.fill(0);
	re.set(audio);
	im.fill(0);
	fft.transform(re, im);
	for(let i = 0; i < re.length; i++) {
		re[i] = re[i] * re[i] + im[i] * im[i];
		im[i] = 0;
	}
	// The power spectrum is symmetric, so both directions have the same result.
	fft.transform(re, im);
	const correlation = Float32Array.from({ length: size }, (_, i) => re[i] / re.length);

	const estimates: [number, number][] = [];
	let highest = -Infinity;
	for(const pos of findPeaks(correlation)) {
		highest = Math.max(highest, correlation[pos]);
		if(correlation[pos] <= 0.5) continue;
		const peak = interpolatePeak(correlation, pos);
		estimates.push(peak);
		highest = Math.max(highest, peak[1]);
	}
	const period = estimates.find(([, value]) => value >= 0.93 * highest)?.[0];
	const pitch = period ? rate / period : 0;
	return pitch > LOWEST_PITCH ? pitch : 0;
}

/** Copies at least one second of a sample, repeating its loop. The channels are stored one after the other. */
function analysisBuffer(smp: ModSample, rate: number, windowSize: number, sel?: SampleSelection): Float64Array {
	let offset = 0, loopStart = 0, loopEnd = smp.nLength;
	const range = sel && sel.end - sel.start >= 2 ? rangeOf(smp, sel) : null;
	if(range) {
		offset = range.start;
		loopEnd = range.end - range.start;
	} else if(smp.uFlags & D.CHN_SUSTAINLOOP && smp.nSustainEnd >= smp.nSustainStart + 2) {
		loopStart = smp.nSustainStart;
		loopEnd = smp.nSustainEnd;
	} else if(smp.uFlags & D.CHN_LOOP && smp.nLoopEnd >= smp.nLoopStart + 2) {
		loopStart = smp.nLoopStart;
		loopEnd = smp.nLoopEnd;
	}
	const data = waveform(smp), stride = smp.numChannels, channels = isSingleChannel(smp, sel) ? [sel!.channel!] : stride > 1 ? [0, 1] : [0];
	const length = Math.ceil(Math.max(loopEnd, rate) / windowSize) * windowSize, out = new Float64Array(length * channels.length), dcOffsets: number[] = [];
	let peak = 0;
	channels.forEach((channel, n) => {
		let sum = 0, min = 0, max = 0;
		for(let i = 0, pos = 0; i < length; i++, pos++) {
			if(pos >= loopEnd) pos = loopStart;
			const value = out[n * length + i] = data[(offset + pos) * stride + channel];
			sum += value;
			min = Math.min(min, value);
			max = Math.max(max, value);
		}
		dcOffsets[n] = sum / length;
		peak = Math.max(peak, max - dcOffsets[n], dcOffsets[n] - min);
	});
	const gain = peak > 0 ? 1 / peak : 1;
	for(let i = 0; i < out.length; i++) out[i] = (out[i] - dcOffsets[Math.floor(i / length)]) * gain;
	return out;
}

/** Finds the frequency of a sample in Hz when it is played as a middle C. Returns null if it does not have a clear pitch. */
export function detectSamplePitch(doc: SongDocument, index: number, sel?: SampleSelection): number | null {
	const smp = pcmSample(doc, index), rate = sampleRate(doc.snd, smp);
	if(smp.nLength < 2) return null;
	const order = Math.max(32 - Math.clz32(Math.trunc(4 * rate / LOWEST_PITCH)), 4), windowSize = 1 << order;
	const audio = analysisBuffer(smp, rate, windowSize, sel), fft = new FFT(order + 1), re = new Float64Array(windowSize * 2), im = new Float64Array(windowSize * 2);
	const pitches: number[] = [];
	for(let pos = 0; pos < audio.length; pos += windowSize) {
		const pitch = detectPitch(audio.subarray(pos, pos + windowSize), rate, fft, re, im);
		if(pitch) pitches.push(pitch);
	}
	return pitches.sort((a, b) => a - b)[pitches.length >> 1] ?? null;
}

/**
 * Changes the frequency of a sample by up to half an octave so that a C in the pattern sounds as the given note (0 = C, 1 = C#...).
 * `reference` is the frequency of A-4 in Hz. Returns the frequency that has been found, or null if the sample is already in tune.
 */
export function autotuneSample(doc: SongDocument, index: number, { reference = 440, note = 0, selection }: { reference?: number; note?: number; selection?: SampleSelection } = {}): number | null {
	if(!(reference > 0)) fail('Invalid reference frequency.');
	const { snd } = doc, pitch = detectSamplePitch(doc, index, selection) ?? fail('No pitch has been found in the sample.');
	const smp = snd.Samples[index], rate = sampleRate(snd, smp);
	let offset = 69 + 12 * Math.log2(pitch / reference) - note;
	offset -= 12 * Math.floor((offset + 6) / 12);
	const newRate = saturateRoundUint32(rate * Math.pow(2, -offset / 12));
	if(newRate === rate) return null;
	doc.edit('Autotune', `sample:${index}`, () => {
		smp.nC5Speed = newRate;
		if(snd.m_nType & (D.MOD_TYPE_XM | D.MOD_TYPE_MOD)) {
			smp.frequencyToTranspose();
			if(snd.m_nType === D.MOD_TYPE_MOD) smp.RelativeTone = 0;
		}
	});
	return pitch;
}
