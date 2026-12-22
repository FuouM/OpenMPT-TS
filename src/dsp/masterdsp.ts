// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE. The effects are applied like in soundlib/Sndmix.cpp.

import { AutomaticGainControl } from './agc.ts';
import { BitCrush, MegaBass, Surround } from './dsp.ts';
import { Equalizer } from './eq.ts';

/** Effects that are applied to the mixed output. Only those that are specified are enabled. */
export interface DspOptions {
	/** Dolby Pro Logic surround: depth from 0 to 100 (default: 75), delay in milliseconds from 4 to 50 (default: 20) */
	surround?: { depth?: number; delay?: number };
	/** Bass expansion: depth from 0 to 100 (default: 40), range from 10 to 100 (default: 60) */
	megaBass?: { depth?: number; range?: number };
	/** Gains of the six bands from 0 (-12 dB) to 32 (+12 dB), with 16 being neutral, and their center frequencies in Hz */
	equalizer?: { gains: readonly number[]; frequencies?: readonly number[] };
	automaticGainControl?: boolean;
	/** Number of bits per sample to keep, from 1 to 28 */
	bitCrush?: number;
	/** Sends all channels to the reverb: depth from 0 to 16 (default: 8), type as index of `reverbTypes` (default: 0) */
	reverb?: { depth?: number; type?: number };
}

const EQUALIZER_FREQUENCIES: readonly number[] = [125, 300, 600, 1250, 4000, 8000];

/** The effects of {@link DspOptions}, except for the reverb, which is part of the mixer. */
export class MasterDsp {
	private readonly surround: Surround | null = null;
	private readonly megaBass: MegaBass | null = null;
	private readonly equalizer: Equalizer | null = null;
	readonly automaticGainControl: AutomaticGainControl | null = null;
	private readonly bitCrush: BitCrush | null = null;

	constructor({ surround, megaBass, equalizer, automaticGainControl, bitCrush }: DspOptions, mixingFreq: number) {
		if(surround) {
			this.surround = new Surround();
			this.surround.setParameters(surround.depth ?? 75, surround.delay ?? 20);
		}
		if(megaBass) {
			this.megaBass = new MegaBass();
			this.megaBass.setParameters(megaBass.depth ?? 40, megaBass.range ?? 60);
		}
		if(equalizer) {
			this.equalizer = new Equalizer();
			this.equalizer.setGains(equalizer.gains, equalizer.frequencies ?? EQUALIZER_FREQUENCIES);
		}
		if(automaticGainControl) this.automaticGainControl = new AutomaticGainControl();
		if(bitCrush !== undefined) {
			this.bitCrush = new BitCrush();
			this.bitCrush.bits = bitCrush;
		}
		this.initialize(mixingFreq);
	}

	/** Clears the state of all effects. */
	initialize(mixingFreq: number): void {
		this.surround?.initialize(mixingFreq);
		this.megaBass?.initialize(true, mixingFreq);
		this.equalizer?.initialize(true, mixingFreq);
		this.automaticGainControl?.initialize(true, mixingFreq);
	}

	/** Processes `count` frames of interleaved stereo. */
	process(buffer: Int32Array, count: number): void {
		this.surround?.process(buffer, count);
		this.megaBass?.process(buffer, count);
		this.equalizer?.process(buffer, count);
		this.automaticGainControl?.process(buffer, count);
		this.bitCrush?.process(buffer, count);
	}
}
