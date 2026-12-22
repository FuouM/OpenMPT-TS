// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of sounddsp/EQ.cpp.

import { clamp, saturateRoundInt32 } from '../util.ts';

const f = Math.fround;
const NUM_BANDS = 6;
const BANDWIDTH = 2;
const MIX_SCALE = 1 << 27;

/** Gains in 1/64 for values from 0 (-12dB) to 32 (+12dB), with 16 being neutral */
const GAINS: readonly number[] = [
	16, 19, 22, 25, 28, 31, 34, 37, 40, 43, 46, 49, 52, 55, 58, 61,
	64, 76, 88, 100, 112, 124, 136, 148, 160, 172, 184, 196, 208, 220, 232, 244, 256,
];
const DEFAULT_FREQUENCIES: readonly number[] = [120, 600, 1200, 3000, 6000, 10000];

class Band {
	gain = 1;
	frequency: number;
	a0 = 0;
	a1 = 0;
	a2 = 0;
	b1 = 0;
	b2 = 0;
	/** x1, x2, y1 and y2 for both channels */
	readonly state = new Float32Array(8);

	constructor(frequency: number) { this.frequency = frequency; }

	initialize(reset: boolean, mixingFreq: number): void {
		const freq = f(this.frequency / mixingFreq);
		if(freq > f(0.45)) this.gain = 1;
		let k = f(freq * f(Math.PI));
		k = f(k + f(k * freq));
		const k2 = f(k * k), scale = this.gain < 1 ? 0.5 / BANDWIDTH : 1 / BANDWIDTH;
		const v0k = f(f(this.gain * scale) * k), v1k = f(scale * k);
		const divisor = f(f(1 + v1k) + k2);
		const a0 = f(f(f(1 + v0k) + k2) / divisor);
		const a1 = f(f(2 * f(k2 - 1)) / divisor);
		const a2 = f(f(f(1 - v0k) + k2) / divisor);
		const b1 = f(f(-2 * f(k2 - 1)) / divisor);
		const b2 = f(-f(f(1 - v1k) + k2) / divisor);
		if(reset || a0 !== this.a0 || a1 !== this.a1 || a2 !== this.a2 || b1 !== this.b1 || b2 !== this.b2) this.state.fill(0);
		Object.assign(this, { a0, a1, a2, b1, b2 });
	}

	process(samples: Float32Array, count: number): void {
		const { a0, a1, a2, b1, b2, state } = this;
		for(let chn = 0; chn < 2; chn++) {
			const s = chn * 4;
			let x1 = state[s], x2 = state[s + 1], y1 = state[s + 2], y2 = state[s + 3];
			for(let i = chn; i < count * 2; i += 2) {
				const x = samples[i];
				const y = f(f(f(f(f(a1 * x1) + f(a2 * x2)) + f(a0 * x)) + f(b1 * y1)) + f(b2 * y2));
				x2 = x1;
				y2 = y1;
				x1 = x;
				samples[i] = y1 = y;
			}
			state[s] = x1;
			state[s + 1] = x2;
			state[s + 2] = y1;
			state[s + 3] = y2;
		}
	}
}

/** Six-band equalizer */
export class Equalizer {
	private readonly bands = DEFAULT_FREQUENCIES.map(frequency => new Band(frequency));
	private samples = new Float32Array(0);

	/** Gains from 0 (-12dB) to 32 (+12dB), center frequencies in Hz */
	setGains(gains: readonly number[], frequencies: readonly number[]): void {
		if(gains.length !== NUM_BANDS || frequencies.length !== NUM_BANDS) throw new RangeError(`The equalizer has ${NUM_BANDS} bands`);
		this.bands.forEach((band, i) => {
			band.gain = GAINS[clamp(Math.trunc(gains[i]), 0, GAINS.length - 1)] / 64;
			band.frequency = Math.trunc(frequencies[i]);
		});
	}

	initialize(reset: boolean, mixingFreq: number): void {
		for(const band of this.bands) band.initialize(reset, mixingFreq);
	}

	process(buffer: Int32Array, count: number): void {
		const active = this.bands.filter(band => band.gain !== 1), size = count * 2;
		if(this.samples.length < size) this.samples = new Float32Array(size);
		const { samples } = this;
		for(let i = 0; i < size; i++) samples[i] = f(buffer[i]) / MIX_SCALE;
		for(const band of active) band.process(samples, count);
		for(let i = 0; i < size; i++) buffer[i] = saturateRoundInt32(samples[i] * MIX_SCALE);
	}
}
