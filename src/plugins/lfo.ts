// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/plugins/LFOPlugin.cpp.

import type { MixPluginSlot } from '../mixplugin.ts';
import { clamp, roundHalfAway } from '../util.ts';
import { clampParam, MixPlugin, type PluginHost } from './plugin.ts';

const f = Math.fround;
const AMPLITUDE = 0, OFFSET = 1, FREQUENCY = 2, TEMPO_SYNC = 3, WAVEFORM = 4, POLARITY = 5, BYPASSED = 6, LOOP_MODE = 7, CURRENT_PHASE = 8, NUM_PARAMETERS = 9;
const Waveform = { Sine: 0, Triangle: 1, Saw: 2, Square: 3, SHNoise: 4, SmoothNoise: 5, NumWaveforms: 6 } as const;
const CHUNK_SIZE = 33;

/** Controls a parameter of the plugin it is routed to. The audio is passed on unchanged. */
export class LFOPlugin extends MixPlugin {
	readonly numParameters = NUM_PARAMETERS;
	private amplitude = 0.5;
	private offset = 0.5;
	private frequency = f(0.290241);
	private waveForm: number = Waveform.Sine;
	private outputParam = 0xFFFFFFFF;
	private tempoSync = false;
	private polarity = false;
	private bypassed = false;
	/** Output is sent as MIDI messages, which none of the available plugins reacts to. */
	private outputToCC = false;
	private oneshot = false;

	private computedFrequency = 0;
	private phase = 0;
	private increment = 0;
	private randomValue = 0;
	private nextRandomValue = 0;
	private tempo = 0;

	constructor(host: PluginHost, slot: MixPluginSlot, index: number) {
		super(host, slot, index);
		this.recalculateFrequency();
	}

	private target(): MixPlugin | null {
		const out = this.slot.outputPlugin;
		return out !== null && out > this.index ? this.host.m_plugins[out] ?? null : null;
	}

	override restoreParameters(): void {
		const data = new Uint8Array(CHUNK_SIZE);
		data.set(this.slot.pluginData.subarray(0, CHUNK_SIZE));
		const view = new DataView(data.buffer);
		// 'LFO ', version 0
		if(!this.slot.pluginData.length || view.getUint32(0, false) !== 0x4C464F20 || view.getUint32(4, true) !== 0) return;
		this.amplitude = clampParam(view.getFloat32(8, true));
		this.offset = clampParam(view.getFloat32(12, true));
		this.frequency = clampParam(view.getFloat32(16, true));
		const waveForm = view.getUint32(20, true);
		if(waveForm < Waveform.NumWaveforms) this.waveForm = waveForm;
		this.outputParam = view.getUint32(24, true);
		this.tempoSync = data[28] !== 0;
		this.polarity = data[29] !== 0;
		this.bypassed = data[30] !== 0;
		this.outputToCC = data[31] !== 0;
		this.oneshot = data[32] !== 0;
		this.recalculateFrequency();
	}

	override saveParameters(): Uint8Array {
		const data = new Uint8Array(CHUNK_SIZE), view = new DataView(data.buffer);
		view.setUint32(0, 0x4C464F20, false);
		view.setFloat32(8, this.amplitude, true);
		view.setFloat32(12, this.offset, true);
		view.setFloat32(16, this.frequency, true);
		view.setUint32(20, this.waveForm, true);
		view.setUint32(24, this.outputParam, true);
		data.set([+this.tempoSync, +this.polarity, +this.bypassed, +this.outputToCC, +this.oneshot], 28);
		return data;
	}

	override getParameter(index: number): number {
		switch(index) {
		case AMPLITUDE: return this.amplitude;
		case OFFSET: return this.offset;
		case FREQUENCY: return this.frequency;
		case TEMPO_SYNC: return this.tempoSync ? 1 : 0;
		case WAVEFORM: return this.waveForm / 32;
		case POLARITY: return this.polarity ? 1 : 0;
		case BYPASSED: return this.bypassed ? 1 : 0;
		case LOOP_MODE: return this.oneshot ? 1 : 0;
		default: return 0;
		}
	}

	override setParameter(index: number, value: number): void {
		this.resetSilence();
		value = clampParam(f(value));
		switch(index) {
		case AMPLITUDE: this.amplitude = value; break;
		case OFFSET: this.offset = value; break;
		case FREQUENCY:
			this.frequency = value;
			this.recalculateFrequency();
			break;
		case TEMPO_SYNC:
			this.tempoSync = value >= 0.5;
			this.recalculateFrequency();
			break;
		case WAVEFORM: this.waveForm = Math.min(roundHalfAway(value * 32), Waveform.NumWaveforms - 1); break;
		case POLARITY: this.polarity = value >= 0.5; break;
		case BYPASSED: this.bypassed = value >= 0.5; break;
		case LOOP_MODE: this.oneshot = value >= 0.5; break;
		case CURRENT_PHASE:
			// Enforce next random value for random LFOs
			if(value === 0) this.nextRandom();
			this.phase = value;
			break;
		}
	}

	/** Notes restart the waveform. */
	override noteOn(): void {
		this.setParameter(CURRENT_PHASE, 0);
		this.target()?.noteOn();
	}

	protected override onResume(): void {
		this.recalculateIncrement();
		this.nextRandom();
		this.positionChanged();
	}

	override positionChanged(): void {
		this.phase = this.increment * this.host.m_PlayState.m_lTotalSampleCount;
		this.phase -= Math.trunc(this.phase);
	}

	private nextRandom(): void {
		this.randomValue = this.nextRandomValue;
		this.nextRandomValue = Math.random() * 2 - 1;
	}

	private recalculateFrequency(): void {
		let frequency = 0.25 * Math.pow(2, this.frequency * 8) - 0.25;
		if(this.tempoSync) {
			if(frequency > 0.00045) {
				let freqLog = Math.log(frequency) / Math.LN2;
				let freqFrac = freqLog - Math.floor(freqLog);
				freqLog -= freqFrac;
				// Lock to powers of two and 1.5 times or 1.333333... times the powers of two
				if(freqFrac < 0.20751874963942190927313052802609) freqFrac = 0;
				else if(freqFrac < 0.5) freqFrac = 0.41503749927884381854626105605218;
				else if(freqFrac < 0.79248125036057809072686947197391) freqFrac = 0.58496250072115618145373894394782;
				else freqFrac = 1;
				frequency = Math.pow(2, freqLog + freqFrac) * 0.5;
			} else {
				frequency = 0;
			}
		}
		this.computedFrequency = frequency;
		this.recalculateIncrement();
	}

	private recalculateIncrement(): void {
		this.increment = this.computedFrequency / this.host.m_nMixingFreq;
		if(this.tempoSync) this.increment *= this.tempo / 60;
	}

	private waveformValue(): number {
		const { phase } = this;
		switch(this.waveForm) {
		case Waveform.Sine: return Math.sin(phase * (2 * Math.PI));
		case Waveform.Triangle: return 1 - 4 * Math.abs(phase - 0.5);
		case Waveform.Saw: return 2 * phase - 1;
		case Waveform.Square: return phase < 0.5 ? -1 : 1;
		case Waveform.SHNoise: return this.randomValue;
		default: {
			const mix = phase * phase * phase * (phase * (phase * 6 - 15) + 10); // Smootherstep
			return this.nextRandomValue * mix + this.randomValue * (1 - mix);
		}
		}
	}

	override process(outL: Float32Array, outR: Float32Array, count: number): void {
		if(!this.bypassed) {
			this.resetSilence();
			if(this.tempoSync) {
				const tempo = this.host.GetCurrentBPM();
				if(tempo !== this.tempo) {
					this.tempo = tempo;
					this.recalculateIncrement();
				}
			}

			if(this.oneshot) {
				this.phase = Math.min(this.phase, 1);
			} else {
				const intPhase = Math.trunc(this.phase);
				// Phase wrap-around happened
				if(intPhase > 0 && this.waveForm >= Waveform.SHNoise) this.nextRandom();
				this.phase -= intPhase;
			}

			let value = this.waveformValue();
			if(this.polarity) value = -value;
			// Transform value from -1...+1 to 0...1 range and apply offset/amplitude
			value = clamp(value * this.amplitude + this.offset, 0, 1);
			if(!this.outputToCC) this.target()?.setParameter(this.outputParam, f(value));

			this.phase += this.increment * count;
		}
		this.processMixOps(outL, outR, this.inL, this.inR, count);
	}
}
