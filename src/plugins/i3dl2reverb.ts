// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/plugins/dmo/I3DL2Reverb.cpp.

import type { MixPluginSlot } from '../mixplugin.ts';
import { clamp, muldiv } from '../util.ts';
import { ParameterPlugin, type PluginHost, powf, roundf, sqrtf } from './plugin.ts';

const f = Math.fround;
const PI = f(Math.PI);
const TWO_PI = f(2 * PI);
const GOLDEN = f(0.618034);
const ROOM = 0, ROOM_HF = 1, DECAY_TIME = 3, DECAY_HF_RATIO = 4, REFLECTIONS = 5, REFLECTIONS_DELAY = 6, REVERB = 7, REVERB_DELAY = 8,
	DIFFUSION = 9, DENSITY = 10, HF_REFERENCE = 11, QUALITY = 12;

// Quality flags
const MORE_DELAY_LINES = 0x01;
const FULL_SAMPLE_RATE = 0x02;

const f015 = f(0.15), f02 = f(0.2), f035 = f(0.35), f038 = f(0.38), f06 = f(0.6), f062 = f(0.62), f068 = f(0.68), f0707 = f(0.707);
const EARLY_DELAYS = new Float32Array([
	1.0000, 1.0000, 0.0000, 0.1078, 0.1768, 0.2727,
	0.3953, 0.5386, 0.6899, 0.8306, 0.9400, 0.9800,
]);

/** Delay lines 0 to 12 and 15 to 18: length in milliseconds and additional samples. Line 12 only exists for its tap. */
const DELAY_LINES: ReadonlyArray<readonly [ms: number, padding: number]> = [
	[67, 5], [62, 5], [53, 5], [43, 5], [32, 5], [22, 5], [75, 5], [69, 5], [60, 5], [48, 5], [36, 5], [25, 5],
	[0, 0], [3, 0], [3, 0], [407, 1], [400, 1], [10, 0], [10, 0],
];

class DelayLine {
	private data = new Float32Array(0);
	private length = 0;
	private position = 0;
	private delayPosition = 0;

	init(length: number, delayTap: number): void {
		this.length = length;
		this.position = 0;
		this.setDelayTap(delayTap);
		this.data = new Float32Array(length);
	}
	setDelayTap(delayTap: number): void {
		if(this.length > 0) this.delayPosition = (delayTap + this.position + this.length) % this.length;
	}
	advance(): void {
		if(--this.position < 0) this.position += this.length;
		if(--this.delayPosition < 0) this.delayPosition += this.length;
	}
	set(value: number): void { this.data[this.position] = value; }
	get(): number { return this.data[this.delayPosition]; }
	getAt(offset: number): number { return this.data[(offset + this.position) % this.length]; }
}

export class I3DL2Reverb extends ParameterPlugin {
	private quality = 0;
	private effectiveSampleRate = 0;
	private diffusion = 0;
	private roomFilter = 0;
	private earlyLevel = 0;
	private reverbLevelL = 0;
	private reverbLevelR = 0;
	/** 6 * left, 6 * right, both, early left, early right */
	private readonly delayTaps = new Int32Array(15);
	private readonly earlyTapsL = new Int32Array(6);
	private readonly earlyTapsR = new Int32Array(6);
	/** Two coefficients for every tap */
	private readonly delayCoeffs = new Float32Array(13 * 2);

	private readonly delayLines = DELAY_LINES.map(() => new DelayLine());
	private readonly filterHist = new Float32Array(19);
	// Remaining frame for downsampled reverb
	private prevL = 0;
	private prevR = 0;
	private remain = false;
	private recalcParams = true;

	constructor(host: PluginHost, slot: MixPluginSlot, index: number) {
		super(host, slot, index, [0.9, 0.99, 0, 0.07, 0.3842105, 0.672545433, 0.233333333, 0.85, 0.11, 1, 1, f(4980 / 19980), f(2 / 3)]);
	}

	protected override quantize(index: number, value: number): number { return index === QUALITY ? f(roundf(f(value * 3)) / 3) : value; }
	protected override recalculate(): void { this.recalcParams = true; }

	protected override onResume(): void {
		this.updateParams();
		this.positionChanged();
	}

	override positionChanged(): void {
		this.filterHist.fill(0);
		this.prevL = this.prevR = 0;
		this.remain = false;
		DELAY_LINES.forEach(([ms, padding], i) => {
			const tap = i < 15 ? this.delayTaps[i] : i < 17 ? 0 : -1;
			this.delayLines[i].init(muldiv(this.effectiveSampleRate, ms, 1000) + padding, tap);
		});
	}

	/** Room + a second level (in millibel), converted to a gain of at most 1 */
	private level(index: number, range: number): number {
		const room = f(-10000 + f(this.param[ROOM] * 10000)), other = f(-10000 + f(this.param[index] * range));
		return Math.min(powf(10, f(f(room + other) / 2000)), 1);
	}
	private hfReference(): number { return f(20 + f(this.param[HF_REFERENCE] * 19980)); }

	private updateParams(): void {
		const { param } = this;
		this.quality = roundf(f(param[QUALITY] * 3));
		this.effectiveSampleRate = f(this.quality & FULL_SAMPLE_RATE ? this.host.m_nMixingFreq : this.host.m_nMixingFreq >>> 1);

		this.diffusion = f(f(param[DIFFUSION] * 100) * f(GOLDEN / 100));
		this.earlyLevel = f(this.level(REFLECTIONS, 11000) * f(0.761));

		// Room Filter
		const roomHF = powf(10, f(f(f(-10000 + f(param[ROOM_HF] * 10000)) / 100) / 10));
		if(roomHF === 1) {
			this.roomFilter = 0;
		} else {
			const freq = Math.min(f(Math.cos(f(f(this.hfReference() * TWO_PI) / this.effectiveSampleRate))), f(0.9999));
			const roomHF2 = f(roomHF * roomHF), twice = f(roomHF + roomHF);
			const radicand = f(f(f(f(freq * f(f(roomHF2 * freq) * 4)) + f(roomHF * 8)) - f(roomHF2 * 4)) - f(f(roomHF * freq) * 8));
			this.roomFilter = clamp(f(f(f(f(freq * twice) - 2) + sqrtf(radicand)) / f(twice - 2)), 0, 1);
		}

		this.setDelayTaps();
		this.setDecayCoeffs();
		this.recalcParams = false;
	}

	private setDelayTaps(): void {
		const { param, delayTaps, effectiveSampleRate: sampleRate } = this;
		// Early reflections
		const reflectionsDelay = f(param[REFLECTIONS_DELAY] * f(0.3));
		const reverbDelay = Math.max(f(param[REVERB_DELAY] * f(0.1)), f(5 / 1000));
		this.earlyTapsL[0] = f(f(f(reverbDelay + reflectionsDelay) + f(7 / 1000)) * sampleRate);
		for(let i = 1; i < 12; i++) {
			(i & 1 ? this.earlyTapsR : this.earlyTapsL)[i >> 1] = f(f(f(reverbDelay * EARLY_DELAYS[i]) + reflectionsDelay) * sampleRate);
		}

		// Late reflections
		const density = Math.min(f(f(f(f(param[DENSITY] * 100) / 100) + f(0.1)) * f(0.9091)), 1);
		const delayL = f(f(f(density * 67) / 1000) * sampleRate);
		const delayR = f(f(f(density * 75) / 1000) * sampleRate);
		for(let i = 0, power = 0; i < 6; i++) {
			power += i;
			const factor = powf(f(0.93), power);
			delayTaps[i] = f(delayL * factor);
			delayTaps[i + 6] = f(delayR * factor);
		}
		delayTaps[12] = f(f(10 / 1000) * sampleRate);
		// Early reflections (extra delay lines)
		delayTaps[13] = f(f(3.25 / 1000) * sampleRate);
		delayTaps[14] = f(f(f(3.53) / 1000) * sampleRate);
		delayTaps.forEach((tap, i) => this.delayLines[i].setDelayTap(tap));
	}

	private setDecayCoeffs(): void {
		const { delayCoeffs } = this;
		let levelLtmp = 1, levelRtmp = 1, levelL = 0, levelR = 0;
		const add = (line: number, weight: number): void => {
			levelLtmp = f(levelLtmp * this.calcDecayCoeffs(line));
			levelRtmp = f(levelRtmp * this.calcDecayCoeffs(line + 6));
			levelL = f(levelL + f(levelLtmp * f(weight)));
			levelR = f(levelR + f(levelRtmp * f(weight)));
		};
		add(5, 0.0225);
		add(4, 0.04);
		if(this.quality & MORE_DELAY_LINES) {
			add(3, 0.1225);
			add(2, 0.1444);
		}
		this.calcDecayCoeffs(12);
		levelLtmp = f(levelLtmp * f(delayCoeffs[24] * delayCoeffs[24]));
		levelRtmp = f(levelRtmp * f(delayCoeffs[24] * delayCoeffs[24]));

		levelLtmp = f(levelLtmp * this.calcDecayCoeffs(1));
		levelRtmp = f(levelRtmp * this.calcDecayCoeffs(7));
		// Left and right are swapped here
		levelL = f(levelL + f(levelRtmp * f(0.1444)));
		levelR = f(levelR + f(levelLtmp * f(0.1444)));
		add(0, 0.1444);

		// Final Reverb Level
		const level = this.level(REVERB, 12000);
		const monoInv = f(1 - f(f(levelLtmp + levelRtmp) * 0.5));
		this.reverbLevelL = f(level * sqrtf(f(monoInv / levelL)));
		this.reverbLevelR = f(level * sqrtf(f(monoInv / levelR)));
	}

	private calcDecayCoeffs(index: number): number {
		const { param, diffusion } = this;
		const decayTime = f(f(0.1) + f(param[DECAY_TIME] * f(19.9)));
		const decayHFRatio = f(f(0.1) + f(param[DECAY_HF_RATIO] * f(1.9)));
		const hfRef = decayHFRatio > 1 ? PI : f(f(TWO_PI / this.effectiveSampleRate) * this.hfReference());

		const c1 = powf(10, f(f(f(f(this.delayTaps[index] / this.effectiveSampleRate) * -60) / decayTime) / 20));
		let c2 = 0;
		const c21 = f(f(powf(c1, f(2 - f(2 / decayHFRatio))) - 1) / f(1 - f(Math.cos(hfRef))));
		if(c21 !== 0 && Number.isFinite(c21)) {
			const c22 = f(f(-2 * c21) - 2);
			const c23sq = f(f(c22 * c22) - f(f(c21 * c21) * 4));
			const c23 = c23sq > 0 ? sqrtf(c23sq) : 0;
			c2 = f(f(c23 - c22) / f(c21 + c21));
			if(Math.abs(c2) > 1) c2 = f(f(-c22 - c23) / f(c21 + c21));
			if(c2 !== c2) c2 = 0;
		}
		this.delayCoeffs[index * 2] = c1;
		this.delayCoeffs[index * 2 + 1] = c2;

		const square = f(c1 * c1);
		const diff2 = f(diffusion * diffusion), inv = f(1 - diff2);
		return f(diff2 + f(f(f(square / f(1 - f(diff2 * square))) * inv) * inv));
	}

	/** Filters the output of a delay line, feeds it with the input and returns the new output. */
	private allpass(index: number, input: number): number {
		const { filterHist, delayCoeffs, diffusion } = this;
		const line = this.delayLines[index];
		const delayed = line.get();
		filterHist[index] = f(f(filterHist[index] - delayed) * delayCoeffs[index * 2 + 1]) + delayed;
		const output = f(f(filterHist[index] * delayCoeffs[index * 2]) + f(input * diffusion));
		line.set(f(input - f(output * diffusion)));
		return output;
	}

	override process(outL: Float32Array, outR: Float32Array, count: number): void {
		if(this.recalcParams) {
			const sampleRate = this.effectiveSampleRate;
			this.updateParams();
			// Resize and clear delay lines if quality has changed
			if(sampleRate !== this.effectiveSampleRate) this.positionChanged();
		}

		const { inL, inR, delayLines, filterHist, delayCoeffs, earlyTapsL, earlyTapsR, roomFilter, earlyLevel, reverbLevelL, reverbLevelR } = this;
		const wetL = this.outL, wetR = this.outR;
		const moreLines = (this.quality & MORE_DELAY_LINES) !== 0, fullRate = (this.quality & FULL_SAMPLE_RATE) !== 0;
		const [line13, line14, earlyLineL, earlyLineR, lateLineL, lateLineR] = delayLines.slice(13);
		const decay0 = delayCoeffs[24], decay1 = delayCoeffs[25];

		let i = 0;
		if(!fullRate && this.remain && count > 0) {
			// Remaining frame from previous render call
			wetL[0] = this.prevL;
			wetR[0] = this.prevR;
			this.remain = false;
			i++;
		}

		while(i < count) {
			// Apply room filter and insert into early reflection delay lines
			filterHist[12] = f(f(filterHist[12] - inL[i]) * roomFilter) + inL[i];
			earlyLineL.set(filterHist[12]);
			filterHist[13] = f(f(filterHist[13] - inR[i]) * roomFilter) + inR[i];
			earlyLineR.set(filterHist[13]);

			// Early reflections (left)
			let earlyL = f(f(f(f(f(earlyLineL.getAt(earlyTapsL[1]) * f068)
				- f(earlyLineL.getAt(earlyTapsL[2]) * 0.5))
				- f(earlyLineL.getAt(earlyTapsL[3]) * f062))
				- f(earlyLineL.getAt(earlyTapsL[4]) * 0.5))
				- f(earlyLineL.getAt(earlyTapsL[5]) * f062));
			if(moreLines) {
				const input = earlyL;
				earlyL = f(line13.get() + f(input * GOLDEN));
				line13.set(f(input - f(earlyL * GOLDEN)));
			}
			filterHist[15] += earlyLineL.getAt(earlyTapsL[0]);
			filterHist[16] += earlyLineR.getAt(earlyTapsR[0]);

			// Late reverb (left)
			const base = f(-filterHist[15] * f0707), other = f(filterHist[16] * f0707);
			let left = this.allpass(5, f(other + base));
			let lateL = f(-f015 * left);
			left = this.allpass(4, left);
			lateL = f(lateL - f(left * f02));
			if(moreLines) {
				left = this.allpass(3, left);
				lateL = f(lateL + f(f035 * left));
				left = this.allpass(2, left);
				lateL = f(lateL - f(left * f038));
			}
			lateLineL.set(left);
			const delayedL = f(lateLineL.get() * decay0);
			filterHist[17] = f(f(filterHist[17] - delayedL) * decay1) + delayedL;
			left = this.allpass(1, filterHist[17]);
			let lateR = f(left * f038);
			left = this.allpass(0, left);
			lateL = f(lateL - f(left * f038));
			filterHist[15] = left;

			// Early reflections (right)
			let earlyR = f(f(f(f(f(earlyLineR.getAt(earlyTapsR[1]) * f0707)
				- f(earlyLineR.getAt(earlyTapsR[2]) * f06))
				- f(earlyLineR.getAt(earlyTapsR[3]) * 0.5))
				- f(earlyLineR.getAt(earlyTapsR[4]) * f06))
				- f(earlyLineR.getAt(earlyTapsR[5]) * 0.5));
			if(moreLines) {
				const input = earlyR;
				earlyR = f(line14.get() + f(input * GOLDEN));
				line14.set(f(input - f(earlyR * GOLDEN)));
			}

			// Late reverb (right)
			let right = this.allpass(11, f(base - other));
			lateR = f(lateR - f(right * f015));
			right = this.allpass(10, right);
			lateR = f(lateR - f(right * f02));
			if(moreLines) {
				right = this.allpass(9, right);
				lateR = f(lateR + f(right * f035));
				right = this.allpass(8, right);
				lateR = f(lateR - f(right * f038));
			}
			lateLineR.set(right);
			const delayedR = f(lateLineR.get() * decay0);
			filterHist[18] = f(f(filterHist[18] - delayedR) * decay1) + delayedR;
			right = this.allpass(7, filterHist[18]);
			const lateOutL = f(f(lateL + f(right * f038)) * reverbLevelL);
			right = this.allpass(6, right);
			filterHist[16] = right;
			const lateOutR = f(f(lateR - f(right * f038)) * reverbLevelR);

			const newL = f(f(earlyL * earlyLevel) + lateOutL), newR = f(f(earlyR * earlyLevel) + lateOutR);
			for(let line = 0; line < 19; line++) delayLines[line].advance();

			if(!fullRate) {
				wetL[i] = f(newL + this.prevL) * 0.5;
				wetR[i] = f(newR + this.prevR) * 0.5;
				this.prevL = newL;
				this.prevR = newR;
				if(++i === count) {
					this.remain = true;
					break;
				}
			}
			wetL[i] = newL;
			wetR[i] = newR;
			i++;
		}
		this.processMixOps(outL, outR, wetL, wetR, count);
	}
}
