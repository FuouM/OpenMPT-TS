// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) Antti S. Lankila (BLEP table generator), Ryuhei Mori (TinyFFT, BSD 2-clause)
// BSD-3-Clause, see LICENSE.
// TypeScript port of the Amiga sound chip emulation using band-limited steps (BLEPs): soundlib/Paula.cpp and soundlib/TinyFFT.cpp.

import { izero } from './resampler.ts';
import { roundHalfAway } from './util.ts';

/** Emulated Amiga model. The LED filter is controlled by the module (CHN_AMIGAFILTER). */
export const AmigaFilter = { Off: 0, A500: 1, A1200: 2, Unfiltered: 3 } as const;

const PAULA_HZ = 3546895;
/** Clocks between two reads of the waveform. Tradeoff between quality and speed (lower = less aliasing). */
export const MINIMUM_INTERVAL = 4;
const BLEP_SCALE = 17;
const BLEP_SIZE = 2048;
/** Number of volume steps being kept track of per channel. Must be a power of two. */
const MAX_BLEPS = 128;
const TWO32 = 4294967296;

/** Low-pass filter: windowed sinc of BLEP_SIZE taps. */
function kaiserFIR(cutoff: number, beta: number): Float64Array {
	const half = BLEP_SIZE / 2, xDiv = 1.0 / (half * half);
	const izeroBeta = izero(beta);
	const kPi = 4.0 * Math.atan(1.0) * cutoff;
	const result = new Float64Array(BLEP_SIZE);
	for(let i = 0; i < BLEP_SIZE; i++) {
		let fsinc = 1;
		if(i !== half) {
			const x = i - half;
			const xPi = x * kPi;
			fsinc = (Math.sin(xPi) * izero(beta * Math.sqrt(1 - x * x * xDiv))) / (izeroBeta * xPi);
		}
		result[i] = fsinc * cutoff;
	}
	return result;
}

/** Radix-4 FFT with a size of 2^k for even k. The order of the frequency domain is bit-reversed. */
class TinyFFT {
	readonly size: number;
	private readonly k: number;
	/** Precomputed twiddle factors */
	private readonly wr: Float64Array;
	private readonly wi: Float64Array;

	constructor(k: number) {
		this.k = k;
		this.size = 1 << k;
		this.wr = new Float64Array(this.size / 2);
		this.wi = new Float64Array(this.size / 2);
		const arg = (-2 * Math.PI) / this.size;
		for(let i = 1, j = this.size / 4; j; i <<= 1, j >>= 1) {
			this.wr[i] = Math.cos(arg * j);
			this.wi[i] = Math.sin(arg * j);
		}
		this.generateTwiddleFactors(0, this.size / 4, 1, 0);
	}

	private generateTwiddleFactors(i: number, b: number, zr: number, zi: number): void {
		if(!b) {
			this.wr[i] = zr;
			this.wi[i] = zi;
			return;
		}
		this.generateTwiddleFactors(i, b >> 1, zr, zi);
		const wr = this.wr[b], wi = this.wi[b];
		this.generateTwiddleFactors(i | b, b >> 1, zr * wr - zi * wi, zr * wi + zi * wr);
	}

	forward(re: Float64Array, im: Float64Array): void {
		for(let i = this.k, u = 1, v = this.size / 4; i > 0; i -= 2, u <<= 2, v >>= 2) {
			for(let jh = 0; jh < u; jh++) {
				const w1r = this.wr[jh << 1], w1i = this.wi[jh << 1];
				const w2r = this.wr[jh], w2i = this.wi[jh];
				const w3r = w2r * w1r - w2i * w1i, w3i = w2r * w1i + w2i * w1r;
				for(let a = jh << i, end = a + v; a < end; a++) {
					const b = a + v, c = b + v, d = c + v;
					const t0r = re[a], t0i = im[a];
					const t1r = w1r * re[b] - w1i * im[b], t1i = w1r * im[b] + w1i * re[b];
					const t2r = w2r * re[c] - w2i * im[c], t2i = w2r * im[c] + w2i * re[c];
					const t3r = w3r * re[d] - w3i * im[d], t3i = w3r * im[d] + w3i * re[d];
					const s0r = t0r + t2r, s0i = t0i + t2i;
					const s2r = t0r - t2r, s2i = t0i - t2i;
					const s1r = t1r + t3r, s1i = t1i + t3i;
					const s3r = t1i - t3i, s3i = -(t1r - t3r);
					re[a] = s0r + s1r; im[a] = s0i + s1i;
					re[b] = s0r - s1r; im[b] = s0i - s1i;
					re[c] = s2r + s3r; im[c] = s2i + s3i;
					re[d] = s2r - s3r; im[d] = s2i - s3i;
				}
			}
		}
	}

	/** Inverse transform including normalisation. */
	inverse(re: Float64Array, im: Float64Array): void {
		for(let i = 2, u = this.size / 4, v = 1; i <= this.k; i += 2, u >>= 2, v <<= 2) {
			for(let jh = 0; jh < u; jh++) {
				const w1r = this.wr[jh << 1], w1i = -this.wi[jh << 1];
				const w2r = this.wr[jh], w2i = -this.wi[jh];
				const w3r = w2r * w1r - w2i * w1i, w3i = w2r * w1i + w2i * w1r;
				for(let a = jh << i, end = a + v; a < end; a++) {
					const b = a + v, c = b + v, d = c + v;
					const s0r = re[a] + re[b], s0i = im[a] + im[b];
					const s1r = re[a] - re[b], s1i = im[a] - im[b];
					const s2r = re[c] + re[d], s2i = im[c] + im[d];
					const s3r = -(im[c] - im[d]), s3i = re[c] - re[d];
					const br = s1r + s3r, bi = s1i + s3i;
					const cr = s0r - s2r, ci = s0i - s2i;
					const dr = s1r - s3r, di = s1i - s3i;
					re[a] = s0r + s2r; im[a] = s0i + s2i;
					re[b] = w1r * br - w1i * bi; im[b] = w1r * bi + w1i * br;
					re[c] = w2r * cr - w2i * ci; im[c] = w2r * ci + w2i * cr;
					re[d] = w3r * dr - w3i * di; im[d] = w3r * di + w3i * dr;
				}
			}
		}
		for(let i = 0; i < this.size; i++) {
			re[i] /= this.size;
			im[i] /= this.size;
		}
	}
}

/** Converts a linear-phase filter to minimum phase. */
function minPhase(table: Float64Array, fft: TinyFFT): Float64Array {
	const size = fft.size;
	const re = new Float64Array(size), im = new Float64Array(size);
	re.set(table);
	// Compute the real cepstrum: fft -> abs + ln -> ifft -> real
	fft.forward(re, im);
	for(let i = 0; i < size; i++) {
		re[i] = Math.log(Math.sqrt(re[i] * re[i] + im[i] * im[i]));
		im[i] = 0;
	}
	fft.inverse(re, im);
	// Window the cepstrum in such a way that anticausal components become rejected
	for(let i = 1; i < size / 2; i++) {
		re[i] *= 2;
		im[i] *= 2;
		re[i + size / 2] = im[i + size / 2] = 0;
	}
	// Now cancel the previous steps: fft -> exp -> ifft -> real
	fft.forward(re, im);
	for(let i = 0; i < size; i++) {
		const mag = Math.exp(re[i]), phase = im[i];
		re[i] = mag * Math.cos(phase);
		im[i] = mag * Math.sin(phase);
	}
	fft.inverse(re, im);
	return re.slice(0, table.length);
}

/** Coefficients [b0, b1, b2, a1, a2] */
type Biquad = readonly [number, number, number, number, number];

function runFilter([b0, b1, b2, a1, a2]: Biquad, table: Float64Array): Float64Array {
	let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
	const filter = (x0: number): number => {
		const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
		x2 = x1;
		x1 = x0;
		y2 = y1;
		y1 = y0;
		return y0;
	};
	// Initialize filter to stable state
	for(let i = 0; i < 10000; i++) filter(table[0]);
	return table.map(filter);
}

function makeRCLowpass(freq: number): Biquad {
	const omega = (2.0 * Math.PI * freq) / PAULA_HZ;
	const term = 1 + 1 / omega;
	return [1 / term, 0, 0, -1.0 + 1.0 / term, 0];
}

/** Second-order Butterworth low-pass with some resonance, derived by means of the bilinear transform. */
function makeButterworth(fc: number, resonance: number): Biquad {
	const fs = PAULA_HZ;
	const wp = 2.0 * fs * Math.tan((Math.PI * fc) / fs);
	const s2 = 1 / (wp * wp);
	const s1 = (Math.sqrt(2) * Math.pow(10.0, -resonance / 10.0 / 2.0)) / wp;
	const bd = 4 * s2 * fs * fs + 2 * s1 * fs + 1;
	return [1 / bd, 2 / bd, 1 / bd, (2 - 8 * s2 * fs * fs) / bd, (4 * s2 * fs * fs - 2 * s1 * fs + 1) / bd];
}

/** Integrates the impulse response to get the step response, and quantizes it. */
function makeBlep(table: Float64Array): Int32Array {
	let sum = -table.reduce((a, b) => a + b, 0);
	const integral = table.map(v => (sum += v));
	const scale = (1 << BLEP_SCALE) / (integral[BLEP_SIZE - 1] - integral[0]);
	return Int32Array.from(integral, v => -roundHalfAway(v * scale));
}

function initTables() {
	// 21 kHz stopband is not fully attenuated by 22 kHz. If the sampling frequency is 44.1 kHz,
	// all frequencies above 22 kHz will alias over 20 kHz, thus inaudible.
	// The A500 model uses a slightly lower-quality kaiser window to obtain slightly steeper stopband attenuation.
	const cutoff = (21000.0 / PAULA_HZ) * 2.0;
	// The FFT is eight times as large as the table
	const fft = new TinyFFT(14);
	const unfilteredA500 = minPhase(kaiserFIR(cutoff, 8.0), fft);
	const unfilteredA1200 = minPhase(kaiserFIR(cutoff, 9.0), fft);
	const filterLED = makeButterworth(3275.0, -0.70);
	const a500Off = runFilter(makeRCLowpass(4900.0), unfilteredA500);
	const a1200Off = runFilter(makeRCLowpass(32000.0), unfilteredA1200);
	return {
		a500Off: makeBlep(a500Off),
		a500On: makeBlep(runFilter(filterLED, a500Off)),
		a1200Off: makeBlep(a1200Off),
		a1200On: makeBlep(runFilter(filterLED, a1200Off)),
		unfiltered: makeBlep(unfilteredA1200),
	};
}

let blepTables: ReturnType<typeof initTables> | undefined;
/** BLEP table for one of {@link AmigaFilter}; `enableFilter` is the state of the LED filter. The tables are built on first use. */
export function GetAmigaTable(amigaType: number, enableFilter: boolean): Int32Array {
	const t = (blepTables ??= initTables());
	if(amigaType === AmigaFilter.A500) return enableFilter ? t.a500On : t.a500Off;
	if(amigaType === AmigaFilter.A1200) return enableFilter ? t.a1200On : t.a1200Off;
	return t.unfiltered;
}

/** Paula output of a single channel. */
export class PaulaState {
	/** Number of full-length steps (MINIMUM_INTERVAL clocks) per output sample */
	numSteps = 0;
	private sampleRate = 0;
	/** Clocks that remain after the full-length steps, and their accumulated value; in 1/2^32 clocks */
	private stepRemainder = 0;
	private remainder = 0;
	private activeBleps = 0;
	private firstBlep = 0;
	/** The instantaneous value of Paula output */
	private globalOutputLevel = 0;
	/** Current time in clocks (wraps around) */
	private now = 0;
	/** Ring buffers with the height and start time of the steps, newest first. Allocated on first use. */
	private levels: Int32Array | null = null;
	private starts: Int32Array | null = null;

	constructor(sampleRate = 48000) {
		this.init(sampleRate);
	}

	/** Silences the output and sets the sample rate. */
	init(sampleRate: number): void {
		const clocksPerSample = PAULA_HZ / sampleRate;
		this.sampleRate = sampleRate;
		this.numSteps = Math.trunc(clocksPerSample / MINIMUM_INTERVAL);
		this.stepRemainder = Math.trunc((clocksPerSample - this.numSteps * MINIMUM_INTERVAL) * TWO32);
		this.Reset();
	}

	/** Like {@link init}, but keeps the state if the sample rate is unchanged. */
	setSampleRate(sampleRate: number): void {
		if(sampleRate !== this.sampleRate) this.init(sampleRate);
	}

	Reset(): void {
		this.remainder = 0;
		this.activeBleps = 0;
		this.firstBlep = 0;
		this.globalOutputLevel = 0;
	}

	/** Struct assignment. */
	assign(src: PaulaState): void {
		this.numSteps = src.numSteps;
		this.sampleRate = src.sampleRate;
		this.stepRemainder = src.stepRemainder;
		this.remainder = src.remainder;
		this.activeBleps = src.activeBleps;
		this.firstBlep = src.firstBlep;
		this.globalOutputLevel = src.globalOutputLevel;
		this.now = src.now;
		if(src.activeBleps && src !== this) {
			(this.levels ??= new Int32Array(MAX_BLEPS)).set(src.levels!);
			(this.starts ??= new Int32Array(MAX_BLEPS)).set(src.starts!);
		}
	}

	InputSample(sample: number): void {
		if(sample === this.globalOutputLevel) return;
		// Start a new blep: level is the difference, age (or phase) is 0 clocks.
		const first = this.firstBlep = (this.firstBlep - 1) & (MAX_BLEPS - 1);
		if(this.activeBleps < MAX_BLEPS) this.activeBleps++;
		(this.levels ??= new Int32Array(MAX_BLEPS))[first] = sample - this.globalOutputLevel;
		(this.starts ??= new Int32Array(MAX_BLEPS))[first] = this.now;
		this.globalOutputLevel = sample;
	}

	/** Returns output simulated as series of bleps. */
	OutputSample(blepTable: Int32Array): number {
		let output = this.globalOutputLevel << BLEP_SCALE;
		const levels = this.levels, starts = this.starts, now = this.now;
		if(levels && starts) {
			for(let i = this.firstBlep, last = i + this.activeBleps; i !== last; i++) {
				const blep = i & (MAX_BLEPS - 1);
				output = (output - Math.imul(blepTable[(now - starts[blep]) | 0], levels[blep])) | 0;
			}
		}
		// - 2 to compensate for the fact that we reduced the input sample bit depth
		return (output / (1 << (BLEP_SCALE - 2))) | 0;
	}

	/** Advances the simulation by the given number of clock ticks. */
	Clock(cycles: number): void {
		const now = this.now = (this.now + cycles) | 0;
		const starts = this.starts;
		// The bleps are ordered by age, so only the last ones can have expired.
		while(this.activeBleps && ((now - starts![(this.firstBlep + this.activeBleps - 1) & (MAX_BLEPS - 1)]) | 0) >= BLEP_SIZE) this.activeBleps--;
	}

	/** Returns the number of whole clocks to simulate in addition to the full-length steps of the current output sample. */
	remainingClocks(): number {
		this.remainder += this.stepRemainder;
		const clocks = Math.floor(this.remainder / TWO32);
		this.remainder -= clocks * TWO32;
		return clocks;
	}
}
