// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/plugins/dmo/Distortion.cpp.

import type { MixPluginSlot } from '../mixplugin.ts';
import { logGain } from './dmoutils.ts';
import { ParameterPlugin, type PluginHost, powf, sqrtf } from './plugin.ts';

const f = Math.fround;
const TWO_PI = f(2 * f(Math.PI));
const SCALE = 1073741824; // 32768^2
const GAIN = 0, EDGE = 1, PRE_LOWPASS_CUTOFF = 2, POST_EQ_CENTER_FREQUENCY = 3, POST_EQ_BANDWIDTH = 4;

const LOG_NORM = new Float32Array([
	1.00, 1.00, 1.50, 1.00, 1.75, 1.40, 1.17, 1.00,
	1.88, 1.76, 1.50, 1.36, 1.25, 1.15, 1.07, 1.00,
	1.94, 1.82, 1.72, 1.63, 1.55, 1.48, 1.41, 1.35,
	1.29, 1.24, 1.19, 1.15, 1.11, 1.07, 1.03, 1.00,
]);

export class Distortion extends ParameterPlugin {
	/** Filter memory by channel */
	private readonly preEQz1 = new Float32Array(2);
	private readonly postEQz1 = new Float32Array(2);
	private readonly postEQz2 = new Float32Array(2);
	private preEQb1 = 0;
	private preEQa0 = 0;
	private postEQa0 = 0;
	private postEQb0 = 0;
	private postEQb1 = 0;
	/** Number of shifted bits, 2...31 */
	private edge = 0;
	private shift = 0;

	constructor(host: PluginHost, slot: MixPluginSlot, index: number) {
		super(host, slot, index, [0.7, 0.15, 1, 0.291, 0.291]);
	}

	/** Frequency parameter as angle per sample */
	private omega(index: number): number {
		return f(TWO_PI * Math.min(f(f(100 + f(this.param[index] * 7900)) / f(this.host.m_nMixingFreq)), 0.5));
	}

	protected override recalculate(): void {
		const { param } = this;
		this.preEQb1 = sqrtf(f(f(f(2 * f(Math.cos(this.omega(PRE_LOWPASS_CUTOFF)))) + 3) / 5));
		this.preEQa0 = sqrtf(f(1 - f(this.preEQb1 * this.preEQb1)));

		this.edge = Math.trunc(f(2 + f(param[EDGE] * 29)));
		this.shift = 32 - Math.clz32(this.edge);

		const gain = powf(10, f(f(-60 + f(param[GAIN] * 60)) / 20));
		const t = f(Math.tan(f(0.5 * this.omega(POST_EQ_BANDWIDTH))));
		this.postEQb1 = f(f(1 - t) / f(1 + t));
		this.postEQb0 = -f(Math.cos(this.omega(POST_EQ_CENTER_FREQUENCY)));
		const norm0 = sqrtf(f(1 - f(this.postEQb0 * this.postEQb0))), norm1 = sqrtf(f(1 - f(this.postEQb1 * this.postEQb1)));
		this.postEQa0 = f(f(f(gain * norm0) * norm1) * LOG_NORM[this.edge]);
	}

	protected override onResume(): void {
		this.recalculate();
		this.positionChanged();
	}

	override positionChanged(): void {
		this.preEQz1.fill(0);
		this.postEQz1.fill(0);
		this.postEQz2.fill(0);
	}

	private processChannel(input: Float32Array, output: Float32Array, count: number, channel: number): void {
		const { preEQa0, preEQb1, postEQa0, postEQb0, postEQb1, edge, shift } = this;
		let preZ1 = this.preEQz1[channel], postZ1 = this.postEQz1[channel], postZ2 = this.postEQz2[channel];
		for(let i = 0; i < count; i++) {
			preZ1 = f(f(input[i] * preEQa0) + f(preZ1 * preEQb1));
			// The actual distortion
			let z = logGain(f(preZ1 * SCALE), edge, shift);
			// Post EQ / Gain
			z = f(f(f(z * postEQa0) - f(postZ1 * postEQb1)) - f(postZ2 * postEQb0));
			postZ1 = f(f(z * postEQb0) + postZ2);
			postZ2 = z;
			output[i] = z / SCALE;
		}
		this.preEQz1[channel] = preZ1;
		this.postEQz1[channel] = postZ1;
		this.postEQz2[channel] = postZ2;
	}

	override process(outL: Float32Array, outR: Float32Array, count: number): void {
		this.processChannel(this.inL, this.outL, count, 0);
		this.processChannel(this.inR, this.outR, count, 1);
		this.processMixOps(outL, outR, this.outL, this.outR, count);
	}
}
