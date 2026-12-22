// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of sounddsp/Reverb.cpp.

import { clamp, idiv, saturateRoundInt32, toInt16 } from '../util.ts';

const f = Math.fround;

const NUM_REFLECTIONS = 8;
/** The last reflection is not audible. */
const NUM_USED_REFLECTIONS = 7;
const REFLECTIONS_DELAY_MASK = 0x1FFF;
const PREDIFFUSION_DELAY_MASK = 0x7F;
const REVERB_DELAY_MASK = 0xFFF;
const TANK_DELAY_MASK = 2047;
const MIN_REFLECTIONS_DELAY = 96, MAX_REFLECTIONS_DELAY = 7500;
const MIN_REVERB_DELAY = 128, MAX_REVERB_DELAY = 3800;

// Lengths of the diffusers and delay lines
const DIFFUSION_1L = 149 * 2, DIFFUSION_1R = 223 * 2, DIFFUSION_2L = 421 * 2, DIFFUSION_2R = 647 * 2;
const DELAY_1L = 683 * 2, DELAY_1R = 811 * 2, DELAY_2L = 773 * 2, DELAY_2R = 1013 * 2;
const TANK_LENGTH = (DIFFUSION_1L + DIFFUSION_1R + DIFFUSION_2L + DIFFUSION_2R + DELAY_1L + DELAY_1R + DELAY_2L + DELAY_2R) / 2;

/** Input gains of the second diffuser */
const DIFFUSION_GAIN_NEAR = 0x7000, DIFFUSION_GAIN_FAR = 0x1000;
const CHUNK_SIZE = 64;
const DC_REMOVAL_SHIFT = 9;

type Preset = readonly [name: string, roomHF: number, decayTime: number, decayHFRatio: number, reflections: number, reflectionsDelay: number,
	reverb: number, reverbDelay: number, diffusion: number, density: number];

/** I3DL2 reverb presets. The first six are the General MIDI 2 reverb types. */
const PRESETS: readonly Preset[] = [
	['GM Plate', -200, 1.3, 0.9, 0, 0.002, 0, 0.01, 100, 75],
	['GM Small Room', -600, 1.1, 0.83, -400, 0.005, 500, 0.01, 100, 100],
	['GM Medium Room', -600, 1.3, 0.83, -1000, 0.01, -200, 0.02, 100, 100],
	['GM Large Room', -600, 1.5, 0.83, -1600, 0.02, -1000, 0.04, 100, 100],
	['GM Medium Hall', -600, 1.8, 0.7, -1300, 0.015, -800, 0.03, 100, 100],
	['GM Large Hall', -600, 1.8, 0.7, -2000, 0.03, -1400, 0.06, 100, 100],
	['Generic', -100, 1.49, 0.83, -2602, 0.007, 200, 0.011, 100, 100],
	['Padded Cell', -6000, 0.17, 0.1, -1204, 0.001, 207, 0.002, 100, 100],
	['Room', -454, 0.4, 0.83, -1646, 0.002, 53, 0.003, 100, 100],
	['Bathroom', -1200, 1.49, 0.54, -370, 0.007, 1030, 0.011, 100, 60],
	['Living Room', -6000, 0.5, 0.1, -1376, 0.003, -1104, 0.004, 100, 100],
	['Stone Room', -300, 2.31, 0.64, -711, 0.012, 83, 0.017, 100, 100],
	['Auditorium', -476, 4.32, 0.59, -789, 0.02, -289, 0.03, 100, 100],
	['Concert Hall', -500, 3.92, 0.7, -1230, 0.02, -2, 0.029, 100, 100],
	['Cave', 0, 2.91, 1.3, -602, 0.015, -302, 0.022, 100, 100],
	['Arena', -698, 7.24, 0.33, -1166, 0.02, 16, 0.03, 100, 100],
	['Hangar', -1000, 10.05, 0.23, -602, 0.02, 198, 0.03, 100, 100],
	['Carpeted Hallway', -4000, 0.3, 0.1, -1831, 0.002, -1630, 0.03, 100, 100],
	['Hallway', -300, 1.49, 0.59, -1219, 0.007, 441, 0.011, 100, 100],
	['Stone Corridor', -237, 2.7, 0.79, -1214, 0.013, 395, 0.02, 100, 100],
	['Alley', -270, 1.49, 0.86, -1204, 0.007, -4, 0.011, 100, 100],
	['Forest', -3300, 1.49, 0.54, -2560, 0.162, -613, 0.088, 79, 100],
	['City', -800, 1.49, 0.67, -2273, 0.007, -2217, 0.011, 50, 100],
	['Mountains', -2500, 1.49, 0.21, -2780, 0.3, -2014, 0.1, 27, 100],
	['Quarry', -1000, 1.49, 0.83, -10000, 0.061, 500, 0.025, 100, 100],
	['Plain', -2000, 1.49, 0.5, -2466, 0.179, -2514, 0.1, 21, 100],
	['Parking Lot', 0, 1.65, 1.5, -1363, 0.008, -1153, 0.012, 100, 100],
	['Sewer Pipe', -1000, 2.81, 0.14, 429, 0.014, 648, 0.021, 80, 60],
	['Underwater', -4000, 1.49, 0.1, -449, 0.007, 1700, 0.011, 100, 100],
];

/** Names of the available reverb types */
export const reverbTypes: readonly string[] = PRESETS.map(([name]) => name);

/** Delay in percent of the reverb delay, and gains from left to left, right to right, left to right, right to left */
const REFLECTIONS: readonly (readonly [delay: number, ll: number, rr: number, lr: number, rl: number])[] = [
	[0, 9830, 6554, 0, 0],
	[10, 6554, 13107, 0, 0],
	[24, -9830, 13107, 0, 0],
	[36, 13107, -6554, 0, 0],
	[54, 16384, 16384, -1638, -1638],
	[61, -13107, 8192, -328, -328],
	[73, -11468, -11468, -3277, 3277],
	[87, 13107, -9830, 4916, -4916],
];

const clamp16 = (v: number): number => (v < -32768 ? -32768 : v > 32767 ? 32767 : v);
/** High word of a 16-bit multiplication, rounded towards zero */
const mulHigh = (a: number, b: number): number => ((a * b) / 65536) | 0;
const shift15 = (v: number): number => (v / 32768) | 0;

function onePoleLowPassCoefficient(scale: number, g: number, cutoff: number, mixingFreq: number): number {
	if(g > 0.999999) return 0;
	g *= g;
	const cosw = Math.cos((2 * Math.PI * cutoff) / mixingFreq);
	return saturateRoundInt32((1 - (Math.sqrt((g + g) * (1 - cosw) - g * g * (1 - cosw * cosw)) + g * cosw)) * (scale / (1 - g)));
}

function millibelToLinear(value: number): number {
	if(!value) return 1;
	if(value <= -100000) return 0;
	const val = (value * 3.321928094887362304) / (100 * 20); // log2(10)/(100*20)
	return Math.pow(2, val - Math.trunc(0.5 + val));
}
const levelToGain = (value: number): number => (value > -9000 ? saturateRoundInt32(millibelToLinear(value) * 32768) : 0);

/** The reverb of the mixer. Channels are sent to it by S99, or all of them if it is enabled globally. */
export class Reverb {
	private type = 0;
	private depth = 8;
	/** Signal that is sent to the reverb */
	readonly sendBuffer: Int32Array<ArrayBuffer>;
	/** Remainders of abruptly stopped channels */
	volDecayL = 0;
	volDecayR = 0;
	/** Whether the send buffer contains a new signal */
	hasInput = false;

	private decaySamples = 0;
	private remainingSamples = 0;
	private lowPassL = 0;
	private lowPassR = 0;
	private readonly dcInput = new Int32Array(2);
	private readonly dcOutput = new Int32Array(2);

	// Room filter and pre-diffusion
	private roomLowPass = 0;
	private preDiffusion = 0;
	private historyL = 0;
	private historyR = 0;
	private preDiffusionPos = 0;
	private readonly preDiffusionBuffer = new Int16Array((PREDIFFUSION_DELAY_MASK + 1) * 2);

	// Reflections
	private reflectionsGain = 0;
	private delayPos = 0;
	private outPos = 0;
	private readonly reflectionDelays = new Int32Array(NUM_REFLECTIONS);
	private readonly reflectionsBuffer = new Int16Array((REFLECTIONS_DELAY_MASK + 1) * 2);
	private readonly reflectionsOut = new Int16Array((REVERB_DELAY_MASK + 1) * 2);

	// Late reverb
	private reverbGain = 0;
	private reverbDelay = 0;
	private tankPos = 0;
	private diffusion = 0;
	private decay = 0;
	private decayLowPass = 0;
	private decayHistoryL = 0;
	private decayHistoryR = 0;
	private readonly diffusion1 = new Int16Array((TANK_DELAY_MASK + 1) * 2);
	private readonly diffusion2 = new Int16Array((TANK_DELAY_MASK + 1) * 2);
	private readonly delay1 = new Int16Array((TANK_DELAY_MASK + 1) * 2);
	private readonly delay2 = new Int16Array((TANK_DELAY_MASK + 1) * 2);

	constructor(bufferSize: number) { this.sendBuffer = new Int32Array(bufferSize * 2); }

	/** Depth from 0 to 16, type as index of {@link reverbTypes} */
	setParameters(depth: number, type: number): void {
		if(!PRESETS[type]) throw new RangeError(`Invalid reverb type: ${type}`);
		this.depth = clamp(Math.trunc(depth), 0, 16);
		this.type = type;
	}

	initialize(mixingFreq: number): void {
		const [, roomHF, decayTime, decayHFRatio, reflections, reflectionsDelayTime, reverb, reverbDelayTime, diffusion, density] = PRESETS[this.type];

		// Somewhat normalize the reverb output level
		const excess = Math.min(0, Math.max(reverb, reflections) + 600);
		this.reverbGain = levelToGain(reverb - excess);
		this.reflectionsGain = levelToGain(reflections - excess);

		this.preDiffusion = toInt16((8192 + Math.trunc(f(f(79.31) * density))) * 2);
		const diffusionFactor = f(f(0.15) + f(diffusion * f(f(0.36) * f(0.01))));
		this.diffusion = Math.min(Math.trunc(f(diffusionFactor * 32767)), 0x7F00);

		// Verify reflections and reverb delay parameters
		const samples = (seconds: number): number => Math.trunc(f(f(seconds) * mixingFreq));
		let reverbDelay = samples(reverbDelayTime), decay = samples(decayTime), reflectionsDelay = samples(Math.min(reflectionsDelayTime, 0.1));
		if(reflectionsDelay < MIN_REFLECTIONS_DELAY) {
			reverbDelay -= MIN_REFLECTIONS_DELAY - reflectionsDelay;
			reflectionsDelay = MIN_REFLECTIONS_DELAY;
		}
		if(reflectionsDelay > MAX_REFLECTIONS_DELAY) {
			reverbDelay += reflectionsDelay - MAX_REFLECTIONS_DELAY;
			reflectionsDelay = MAX_REFLECTIONS_DELAY;
		}
		// Adjust decay time when adjusting reverb delay
		if(reverbDelay < MIN_REVERB_DELAY) {
			decay -= MIN_REVERB_DELAY - reverbDelay;
			reverbDelay = MIN_REVERB_DELAY;
		}
		if(reverbDelay > MAX_REVERB_DELAY) {
			decay += reverbDelay - MAX_REVERB_DELAY;
			reverbDelay = MAX_REVERB_DELAY;
		}
		this.reverbDelay = reverbDelay;
		REFLECTIONS.forEach(([delay], i) => { this.reflectionDelays[i] = reflectionsDelay + idiv(delay * reverbDelay + 50, 100); });
		// Wait at least 5 seconds before shutting down the reverb
		this.decaySamples = Math.max(decay, mixingFreq * 5);

		// Room attenuation at high frequencies
		this.roomLowPass = toInt16(onePoleLowPassCoefficient(32768, millibelToLinear(roomHF), 5000, mixingFreq));

		// Late reverb decay time
		const decayGain = (time: number): number => f(Math.pow(f(0.001), time <= TANK_LENGTH ? 1 : f(TANK_LENGTH / time)));
		this.decay = clamp(Math.trunc(f(decayGain(decay) * 32768)), 0, 0x7FF0);
		const damping = decayGain(f(decay * f(decayHFRatio)));
		this.decayLowPass = clamp(onePoleLowPassCoefficient(32768, f(damping * damping), 5000, mixingFreq), 0x100, 0x7F00);

		this.remainingSamples = 0;
		this.clear();
	}

	private clear(): void {
		this.hasInput = false;
		this.volDecayL = this.volDecayR = 0;
		this.lowPassL = this.lowPassR = 0;
		for(const buffer of [this.dcInput, this.dcOutput, this.diffusion1, this.diffusion2, this.delay1, this.delay2,
			this.reflectionsBuffer, this.preDiffusionBuffer, this.reflectionsOut]) buffer.fill(0);
	}

	/** Whether there is anything left to process, even without new input */
	get isActive(): boolean { return this.hasInput || this.remainingSamples > 0; }

	/** Mixes the dry and wet signal of the send buffer into the output. */
	process(out: Int32Array, count: number): void {
		const { sendBuffer: wet, depth } = this;
		// Dynamically adjust reverb master gains
		const reflectionsGain = Math.min((this.reflectionsGain * depth) >> 4, 0x7FFF);
		const reverbGain = Math.min((this.reverbGain * depth) >> 4, 0x10000);
		// Process dry/wet mix
		const maxGain = Math.min(Math.max(this.reflectionsGain, this.reverbGain), 32768);
		const dryVolume = 16 - (((16 - clamp((36 - depth) >> 1, 8, 16)) * maxGain) >> 15);
		for(let i = 0; i < count * 2; i++) out[i] += (wet[i] >> 4) * dryVolume;

		this.filterInput(count);
		this.processPreDelay(count);
		// Main reverb processing: split into small chunks (needed for short reverb delays)
		for(let offset = 0; offset < count;) {
			const reverbPos = (this.outPos - this.reverbDelay) & REVERB_DELAY_MASK;
			const chunk = Math.min(count - offset, CHUNK_SIZE, REVERB_DELAY_MASK + 1 - this.outPos, REVERB_DELAY_MASK + 1 - reverbPos);
			this.processReflections(offset, chunk, reflectionsGain >> 3);
			this.processLateReverb(reverbPos, offset, chunk, toInt16((reverbGain + 0x7F) >> 3), toInt16((reverbGain + 0xFF) >> 4));
			this.outPos = (this.outPos + chunk) & REVERB_DELAY_MASK;
			this.delayPos = (this.delayPos + chunk) & REFLECTIONS_DELAY_MASK;
			offset += chunk;
		}
		this.addOutput(out, count);

		// Automatically shut down if needed
		if(this.hasInput) {
			this.remainingSamples = this.decaySamples;
		} else if(this.remainingSamples > count) {
			this.remainingSamples -= count;
		} else {
			this.clear();
			this.remainingSamples = 0;
		}
		this.hasInput = false;
	}

	private filterInput(count: number): void {
		const { sendBuffer: wet, roomLowPass } = this;
		let left = this.lowPassL, right = this.lowPassR;
		for(let i = 0; i < count * 2; i += 2) {
			const l = wet[i] >> 12, r = wet[i + 1] >> 12;
			wet[i] = left = l + (Math.imul(l - left, roomLowPass) >> 15);
			wet[i + 1] = right = r + (Math.imul(r - right, roomLowPass) >> 15);
		}
		this.lowPassL = left;
		this.lowPassR = right;
	}

	/** Second stage of the low-pass filter and pre-diffusion */
	private processPreDelay(count: number): void {
		const { sendBuffer: input, roomLowPass, preDiffusion, preDiffusionBuffer, reflectionsBuffer } = this;
		let { historyL, historyR, preDiffusionPos: pos } = this, delayPos = this.delayPos - 1;
		for(let i = 0; i < count * 2; i += 2) {
			const l = clamp16(input[i]), r = clamp16(input[i + 1]);
			historyL = clamp16(clamp16(mulHigh(clamp16(historyL - l), roomLowPass) * 2) + l);
			historyR = clamp16(clamp16(mulHigh(clamp16(historyR - r), roomLowPass) * 2) + r);
			const oldL = preDiffusionBuffer[pos * 2], oldR = preDiffusionBuffer[pos * 2 + 1];
			pos = (pos + 1) & PREDIFFUSION_DELAY_MASK;
			delayPos = (delayPos + 1) & REFLECTIONS_DELAY_MASK;
			const newL = clamp16(historyL - mulHigh(oldL, preDiffusion)), newR = clamp16(historyR - mulHigh(oldR, preDiffusion));
			preDiffusionBuffer[pos * 2] = newL;
			preDiffusionBuffer[pos * 2 + 1] = newR;
			reflectionsBuffer[delayPos * 2] = clamp16(mulHigh(preDiffusion, newL) + oldL);
			reflectionsBuffer[delayPos * 2 + 1] = clamp16(mulHigh(preDiffusion, newR) + oldR);
		}
		this.historyL = historyL;
		this.historyR = historyR;
		this.preDiffusionPos = pos;
	}

	private processReflections(offset: number, count: number, gain: number): void {
		const { sendBuffer: out, reflectionsBuffer: buffer, reflectionsOut, reflectionDelays, delayPos, outPos } = this;
		for(let n = 0; n < count; n++) {
			let left = 0, right = 0, stage1L = 0, stage1R = 0;
			for(let i = 0; i < NUM_USED_REFLECTIONS; i++) {
				if(i === 4) {
					stage1L = clamp16(shift15(left));
					stage1R = clamp16(shift15(right));
					left = right = 0;
				}
				const pos = ((delayPos - reflectionDelays[i] + n) & REFLECTIONS_DELAY_MASK) * 2, [, ll, rr, lr, rl] = REFLECTIONS[i];
				const l = buffer[pos], r = buffer[pos + 1];
				left += l * ll + r * rl;
				right += l * lr + r * rr;
			}
			const p = (outPos + n) * 2, o = (offset + n) * 2;
			out[o] = (reflectionsOut[p] = clamp16(stage1L + shift15(left))) * gain;
			out[o + 1] = (reflectionsOut[p + 1] = clamp16(stage1R + shift15(right))) * gain;
		}
	}

	/** Adds the late reverb to the output. The gains are for the same and for the opposite side. */
	private processLateReverb(inPos: number, offset: number, count: number, gainNear: number, gainFar: number): void {
		const { sendBuffer: out, reflectionsOut: input, diffusion1, diffusion2, delay1, delay2, diffusion, decay, decayLowPass } = this;
		let { tankPos: pos, decayHistoryL, decayHistoryR } = this;
		const offsetOf = (delay: number): number => ((pos - delay) & TANK_DELAY_MASK) * 2;
		for(let i = inPos * 2, o = offset * 2; o < (offset + count) * 2; i += 2, o += 2) {
			const oldL = delay2[offsetOf(DELAY_2L)], oldR = delay2[offsetOf(DELAY_2R) + 1];
			const diffusion1L = diffusion1[offsetOf(DIFFUSION_1L)], diffusion1R = diffusion1[offsetOf(DIFFUSION_1R) + 1];
			const diffusion2L = diffusion2[offsetOf(DIFFUSION_2L)], diffusion2R = diffusion2[offsetOf(DIFFUSION_2R) + 1];

			// Low-passed decay
			decayHistoryL = clamp16(clamp16(mulHigh(clamp16(decayHistoryL - oldL), decayLowPass) * 2) + oldL);
			decayHistoryR = clamp16(clamp16(mulHigh(clamp16(decayHistoryR - oldR), decayLowPass) * 2) + oldR);

			// Apply decay gain
			const decayInL = clamp16(clamp16(shift15(decay * decayHistoryL)) + idiv(input[i], 4));
			const decayInR = clamp16(clamp16(shift15(decay * decayHistoryR)) + idiv(input[i + 1], 4));
			const w = pos * 2;
			const inDiffL = diffusion1[w] = clamp16(decayInL - mulHigh(diffusion1L, diffusion));
			const inDiffR = diffusion1[w + 1] = clamp16(decayInR - mulHigh(diffusion1R, diffusion));

			// Insert the diffusion output in the reverb delay line
			const outL = delay1[w] = clamp16(mulHigh(diffusion, inDiffL) + diffusion1L);
			const outR = delay1[w + 1] = clamp16(mulHigh(diffusion, inDiffR) + diffusion1R);
			const sumL = clamp16(decayInL + outL), sumR = clamp16(decayInR + outR);

			// Input to second diffuser
			const delay1L = offsetOf(DELAY_1L), delay1R = offsetOf(DELAY_1R);
			const delay1LL = delay1[delay1L], delay1LR = delay1[delay1L + 1], delay1RL = delay1[delay1R], delay1RR = delay1[delay1R + 1];
			const gainsL = clamp16(shift15(delay1LL * DIFFUSION_GAIN_NEAR + delay1LR * DIFFUSION_GAIN_FAR));
			const gainsR = clamp16(shift15(delay1RL * DIFFUSION_GAIN_FAR + delay1RR * DIFFUSION_GAIN_NEAR));

			// Accumulate with reverb output
			const mixLL = clamp16(clamp16(sumL + delay1LL) - gainsL), mixLR = clamp16(clamp16(sumR + delay1LR) - gainsR);
			const mixRL = clamp16(clamp16(sumL + delay1RL) - gainsL), mixRR = clamp16(clamp16(sumR + delay1RR) - gainsR);
			const newL = diffusion2[w] = clamp16(gainsL - mulHigh(diffusion2L, diffusion));
			const newR = diffusion2[w + 1] = clamp16(gainsR - mulHigh(diffusion2R, diffusion));
			const newDelayL = mulHigh(diffusion, newL), newDelayR = mulHigh(diffusion, newR);
			const delay2OutL = delay2[w] = clamp16(newDelayL + diffusion2L);
			const delay2OutR = delay2[w + 1] = clamp16(newDelayR + diffusion2R);
			pos = (pos + 1) & TANK_DELAY_MASK;

			// The right output lacks the delayed part of the second diffuser.
			out[o] += clamp16(mixLL + delay2OutL) * gainNear + clamp16(mixLR + delay2OutR) * gainFar;
			out[o + 1] += clamp16(mixRL + newDelayL) * gainFar + clamp16(mixRR + newDelayR) * gainNear;
		}
		this.tankPos = pos;
		this.decayHistoryL = decayHistoryL;
		this.decayHistoryR = decayHistoryR;
	}

	/** Adds the reverb to the output while removing its DC offset. */
	private addOutput(out: Int32Array, count: number): void {
		const { sendBuffer: wet, dcInput, dcOutput } = this;
		for(let chn = 0; chn < 2; chn++) {
			let x = dcInput[chn], y = dcOutput[chn];
			for(let i = chn; i < count * 2; i += 2) {
				const diff = (x - wet[i]) | 0;
				x = wet[i];
				y = (y + idiv(diff, 1 << (DC_REMOVAL_SHIFT + 1)) - diff) | 0;
				out[i] += y;
				y -= idiv(y, 1 << DC_REMOVAL_SHIFT);
			}
			dcInput[chn] = x;
			dcOutput[chn] = y;
		}
	}
}
