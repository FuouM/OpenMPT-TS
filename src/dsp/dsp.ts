// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of sounddsp/DSP.cpp.

import { clamp, saturateRoundInt32 } from '../util.ts';

const f = Math.fround, { imul } = Math;
const PI = f(3.14159265358979323);
const SURROUND_BUFFER_SIZE = 2048;
const FILTER_SCALE = 1024;
const DC_REMOVAL_SHIFT = 9;
const MIX_PRECISION_BITS = 28;

/** First-order shelving filter as integer coefficients. All calculations are done in single precision. */
function shelfFilter(cutoff: number, mixingFreq: number, gainDC: number, gainFT: number, gainPI: number): { a1: number; b0: number; b1: number } {
	const wT = f(f(PI * cutoff) / mixingFreq);
	const gainPI2 = f(gainPI * gainPI), gainFT2 = f(gainFT * gainFT), gainDC2 = f(gainDC * gainDC);
	let quad = f(f(gainPI2 + gainDC2) - f(gainFT2 * 2));
	let alpha = 0;
	if(quad !== 0) {
		const lambda = f(f(gainPI2 - gainDC2) / quad);
		const root = f(Math.sqrt(f(f(lambda * lambda) - 1)));
		alpha = f(lambda - (lambda >= 0 ? root : -root));
	}
	const sum = f(gainDC + gainPI), difference = f(gainDC - gainPI);
	const beta0 = f(0.5 * f(sum + f(difference * alpha)));
	const beta1 = f(0.5 * f(difference + f(sum * alpha)));
	const half = f(wT * 0.5), quarter = f(PI / 4);
	const rho = f(f(Math.sin(f(half - quarter))) / f(Math.sin(f(half + quarter))));
	quad = f(1 / f(1 + f(rho * alpha)));
	const toInt = (v: number): number => saturateRoundInt32(f(v * FILTER_SCALE));
	return {
		a1: toInt(-f(f(rho + alpha) * quad)),
		b0: toInt(f(f(beta0 + f(rho * beta1)) * quad)),
		b1: toInt(f(f(beta1 + f(rho * beta0)) * quad)),
	};
}

/** Dolby Pro Logic surround encoding: a delayed and filtered copy of the signal is added with opposite phases. */
export class Surround {
	private depth = 12;
	private delay = 20;
	private readonly buffer = new Int32Array(SURROUND_BUFFER_SIZE);
	private size = 0;
	private pos = 0;
	private highPass = { a1: 0, b0: 0, b1: 0 };
	private lowPass = { a1: 0, b0: 0, b1: 0 };
	private highPassX1 = 0;
	private highPassY1 = 0;
	private lowPassY1 = 0;

	/** Depth from 0 (quiet) to 100 (heavy), delay in milliseconds (usually 5 to 50) */
	setParameters(depth: number, delay: number): void {
		this.depth = clamp(Math.trunc((depth * 16) / 100), 1, 16);
		this.delay = clamp(Math.trunc(delay), 4, 50);
	}

	initialize(mixingFreq: number): void {
		this.pos = 0;
		this.buffer.fill(0);
		this.size = Math.min(Math.trunc((mixingFreq * this.delay) / 1000), SURROUND_BUFFER_SIZE);
		this.highPass = shelfFilter(200, mixingFreq, 0, 0.5, 1);
		this.lowPass = shelfFilter(7000, mixingFreq, 1, 0.75, 0);
		this.highPassX1 = this.highPassY1 = this.lowPassY1 = 0;
		// Surround level
		this.highPass.b0 = (this.highPass.b0 * this.depth) >> 5;
		this.highPass.b1 = (this.highPass.b1 * this.depth) >> 5;
		// +6dB
		this.lowPass.b0 *= 2;
		this.lowPass.b1 *= 2;
	}

	process(out: Int32Array, count: number): void {
		const { buffer, size, highPass, lowPass } = this;
		let { pos, highPassX1: x1, highPassY1: y1, lowPassY1 } = this;
		for(let i = 0; i < count * 2; i += 2) {
			const echo = buffer[pos];
			buffer[pos] = (out[i] + out[i + 1] + 256) >> 9;
			const high = (imul(highPass.b0, echo) + imul(highPass.b1, x1) + imul(highPass.a1, y1)) >> 10;
			x1 = echo;
			const low = (imul(lowPass.b0, high) + imul(lowPass.b1, y1) + imul(lowPass.a1, lowPassY1)) >> 2;
			y1 = high;
			lowPassY1 = low >> 8;
			out[i] += low;
			out[i + 1] -= low;
			if(++pos >= size) pos = 0;
		}
		this.pos = pos;
		this.highPassX1 = x1;
		this.highPassY1 = y1;
		this.lowPassY1 = lowPassY1;
	}
}

/** Bass expansion */
export class MegaBass {
	private depth = 6;
	private range = 14;
	private filter = { a1: 0, b0: 0, b1: 0 };
	private x1 = 0;
	private y1 = 0;
	/** State of the DC removal: previous input and output of the left and right channel */
	private readonly dc = new Int32Array(4);

	/** Depth from 0 (quiet) to 100 (loud), range as cutoff frequency from 10 to 100 */
	setParameters(depth: number, range: number): void {
		this.depth = 8 - clamp(Math.trunc(depth / 20), 0, 4);
		this.range = 21 - Math.max(Math.trunc(range / 5) - 5, 0);
	}

	initialize(reset: boolean, mixingFreq: number): void {
		const cutoff = clamp(50 + (this.range + 2) * 20, 60, 600), gain = clamp(this.depth, 2, 8);
		this.filter = shelfFilter(cutoff, mixingFreq, 1 + (0x300 >> gain) / 16, 1, f(0.0000001));
		if(gain > 5) {
			this.filter.b0 >>= gain - 5;
			this.filter.b1 >>= gain - 5;
		}
		if(reset) {
			this.x1 = this.y1 = 0;
			this.dc.fill(0);
		}
	}

	process(out: Int32Array, count: number): void {
		const { dc, filter: { a1, b0, b1 } } = this;
		for(let chn = 0; chn < 2; chn++) {
			let x = dc[chn], y = dc[chn + 2];
			for(let i = chn; i < count * 2; i += 2) {
				const input = out[i], diff = (x - input) | 0;
				x = input;
				out[i] = Math.trunc(diff / (1 << (DC_REMOVAL_SHIFT + 1))) - diff + y;
				y = (out[i] - Math.trunc(out[i] / (1 << DC_REMOVAL_SHIFT))) | 0;
			}
			dc[chn] = x;
			dc[chn + 2] = y;
		}

		let { x1, y1 } = this;
		for(let i = 0; i < count * 2; i += 2) {
			const x = (out[i] + out[i + 1] + 0x100) >> 9;
			const y = (imul(b0, x) + imul(b1, x1) + imul(a1, y1)) >> 2;
			x1 = x;
			out[i] += y;
			out[i + 1] += y;
			y1 = (y + 0x80) >> 8;
		}
		this.x1 = x1;
		this.y1 = y1;
	}
}

/** Reduces the resolution of the output. */
export class BitCrush {
	bits = 8;

	process(out: Int32Array, count: number): void {
		if(this.bits <= 0 || this.bits > MIX_PRECISION_BITS) return;
		const mask = ~((1 << (MIX_PRECISION_BITS - this.bits)) - 1);
		for(let i = 0; i < count * 2; i++) out[i] &= mask;
	}
}
