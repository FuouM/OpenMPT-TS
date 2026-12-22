// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/opal.h.
// This is the Opal OPL3 emulator from Reality Adlib Tracker v2.0a (http://www.3eality.com/productions/reality-adlib-tracker).
// It was released by Shayde/Reality into the public domain.
// Minor modifications to fix a bug in the envelope generator have been applied by OpenMPT.
// Additional fixes by JP Cimalando.
//
// Note: this is not a complete emulator, just enough for Reality Adlib Tracker tunes.
// Missing features compared to a real OPL3: timers/interrupts, OPL3 enable bit (it defaults to always on),
// CSW mode, test register, percussion mode.

import { clamp, idiv, toInt16 } from './util.ts';

const OPL3_SAMPLE_RATE = 49716;
const NUM_CHANNELS = 18;
const NUM_OPERATORS = 36;

// Envelope stages
const ENV_OFF = -1, ENV_ATT = 0, ENV_DEC = 1, ENV_SUS = 2, ENV_REL = 3;

/** Four tables of eight entries. */
const RateTables = new Uint8Array([
	1, 0, 1, 0, 1, 0, 1, 0,
	1, 0, 1, 0, 0, 0, 1, 0,
	1, 0, 0, 0, 1, 0, 0, 0,
	1, 0, 0, 0, 0, 0, 0, 0,
]);

const ExpTable = new Uint16Array([
	1018, 1013, 1007, 1002, 996, 991, 986, 980, 975, 969, 964, 959, 953, 948, 942, 937,
	932, 927, 921, 916, 911, 906, 900, 895, 890, 885, 880, 874, 869, 864, 859, 854,
	849, 844, 839, 834, 829, 824, 819, 814, 809, 804, 799, 794, 789, 784, 779, 774,
	770, 765, 760, 755, 750, 745, 741, 736, 731, 726, 722, 717, 712, 708, 703, 698,
	693, 689, 684, 680, 675, 670, 666, 661, 657, 652, 648, 643, 639, 634, 630, 625,
	621, 616, 612, 607, 603, 599, 594, 590, 585, 581, 577, 572, 568, 564, 560, 555,
	551, 547, 542, 538, 534, 530, 526, 521, 517, 513, 509, 505, 501, 496, 492, 488,
	484, 480, 476, 472, 468, 464, 460, 456, 452, 448, 444, 440, 436, 432, 428, 424,
	420, 416, 412, 409, 405, 401, 397, 393, 389, 385, 382, 378, 374, 370, 367, 363,
	359, 355, 352, 348, 344, 340, 337, 333, 329, 326, 322, 318, 315, 311, 308, 304,
	300, 297, 293, 290, 286, 283, 279, 276, 272, 268, 265, 262, 258, 255, 251, 248,
	244, 241, 237, 234, 231, 227, 224, 220, 217, 214, 210, 207, 204, 200, 197, 194,
	190, 187, 184, 181, 177, 174, 171, 168, 164, 161, 158, 155, 152, 148, 145, 142,
	139, 136, 133, 130, 126, 123, 120, 117, 114, 111, 108, 105, 102, 99, 96, 93,
	90, 87, 84, 81, 78, 75, 72, 69, 66, 63, 60, 57, 54, 51, 48, 45,
	42, 40, 37, 34, 31, 28, 25, 22, 20, 17, 14, 11, 8, 6, 3, 0,
]);

const LogSinTable = new Uint16Array([
	2137, 1731, 1543, 1419, 1326, 1252, 1190, 1137, 1091, 1050, 1013, 979, 949, 920, 894, 869,
	846, 825, 804, 785, 767, 749, 732, 717, 701, 687, 672, 659, 646, 633, 621, 609,
	598, 587, 576, 566, 556, 546, 536, 527, 518, 509, 501, 492, 484, 476, 468, 461,
	453, 446, 439, 432, 425, 418, 411, 405, 399, 392, 386, 380, 375, 369, 363, 358,
	352, 347, 341, 336, 331, 326, 321, 316, 311, 307, 302, 297, 293, 289, 284, 280,
	276, 271, 267, 263, 259, 255, 251, 248, 244, 240, 236, 233, 229, 226, 222, 219,
	215, 212, 209, 205, 202, 199, 196, 193, 190, 187, 184, 181, 178, 175, 172, 169,
	167, 164, 161, 159, 156, 153, 151, 148, 146, 143, 141, 138, 136, 134, 131, 129,
	127, 125, 122, 120, 118, 116, 114, 112, 110, 108, 106, 104, 102, 100, 98, 96,
	94, 92, 91, 89, 87, 85, 83, 82, 80, 78, 77, 75, 74, 72, 70, 69,
	67, 66, 64, 63, 62, 60, 59, 57, 56, 55, 53, 52, 51, 49, 48, 47,
	46, 45, 43, 42, 41, 40, 39, 38, 37, 36, 35, 34, 33, 32, 31, 30,
	29, 28, 27, 26, 25, 24, 23, 23, 22, 21, 20, 20, 19, 18, 17, 17,
	16, 15, 15, 14, 13, 13, 12, 12, 11, 10, 10, 9, 9, 8, 8, 7,
	7, 7, 6, 6, 5, 5, 5, 4, 4, 4, 3, 3, 3, 2, 2, 2,
	2, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0,
]);

/** Key scale levels, indexed by octave and the top four bits of the frequency. */
const KeyScaleLevels = new Uint8Array([
	0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
	0, 0, 0, 0, 0, 0, 0, 0, 0, 8, 12, 16, 20, 24, 28, 32,
	0, 0, 0, 0, 0, 12, 20, 28, 32, 40, 44, 48, 52, 56, 60, 64,
	0, 0, 0, 20, 32, 44, 52, 60, 64, 72, 76, 80, 84, 88, 92, 96,
	0, 0, 32, 52, 64, 76, 84, 92, 96, 104, 108, 112, 116, 120, 124, 128,
	0, 32, 64, 84, 96, 108, 116, 124, 128, 136, 140, 144, 148, 152, 156, 160,
	0, 64, 96, 116, 128, 140, 148, 156, 160, 168, 172, 176, 180, 184, 188, 192,
	0, 96, 128, 148, 160, 172, 180, 188, 192, 200, 204, 208, 212, 216, 220, 224,
]);

const KeyScaleShifts = new Uint8Array([8, 1, 2, 0]);

/** Frequency multipliers times two, because the first entry is actually 0.5. */
const FreqMultipliersTimes2 = new Uint8Array([1, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 20, 24, 24, 30, 30]);

/** First operator of each channel. */
const ChannelOperators = [0, 1, 2, 6, 7, 8, 12, 13, 14, 18, 19, 20, 24, 25, 26, 30, 31, 32];

/** Operator number for the lower five bits of an operator register. */
const OperatorLookup = new Int8Array([
	0, 1, 2, 3, 4, 5, -1, -1, 6, 7, 8, 9, 10, 11, -1, -1,
	12, 13, 14, 15, 16, 17, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
]);

/** A single FM operator. */
class Operator {
	private readonly master: Opal;
	/** Owning channel, which determines the rates and key scale level */
	chan!: Channel;
	private phase = 0;
	waveform = 0;
	freqMultTimes2 = 1;
	private envelopeStage = ENV_OFF;
	/** Usually 0 - 0x1FF, 0 being the loudest */
	private envelopeLevel = 0x1FF;
	/** 0 - 0xFF */
	outputLevel = 0;
	attackRate = 0;
	decayRate = 0;
	sustainLevel = 0;
	releaseRate = 0;
	// The *Tab fields are offsets into RateTables.
	private attackShift = 0;
	private attackMask = 0;
	private attackAdd = 0;
	private attackTab = 0;
	private decayShift = 0;
	private decayMask = 0;
	private decayAdd = 0;
	private decayTab = 0;
	private releaseShift = 0;
	private releaseMask = 0;
	private releaseAdd = 0;
	private releaseTab = 0;
	keyScaleShift = 0;
	private keyScaleLevel = 0;
	private out0 = 0;
	private out1 = 0;
	private keyOn = false;
	/** Affects envelope rate scaling */
	keyScaleRate = false;
	/** Whether to sustain during the sustain phase, or release instead */
	sustainMode = false;
	tremoloEnable = false;
	vibratoEnable = false;

	constructor(master: Opal) {
		this.master = master;
	}

	/** Produces one sample. `mod` is the phase modulation, `fbshift` the feedback shift (0 = no feedback). */
	Output(phaseStep: number, vibrato: number, mod: number, fbshift: number): number {
		// Upstream also advances the phase of stopped operators, but it is reset when they are triggered again.
		if(this.envelopeStage === ENV_OFF) return 0;

		// Advance wave phase; only the lower 20 bits have an influence on the output
		if(this.vibratoEnable) phaseStep += vibrato;
		this.phase = (this.phase + ((phaseStep * this.freqMultTimes2) >>> 1)) & 0xFFFFF;

		const level = ((this.envelopeLevel + this.outputLevel + this.keyScaleLevel + (this.tremoloEnable ? this.master.tremoloLevel : 0)) << 3) & 0xFFFF;

		const clock = this.master.clock;
		switch(this.envelopeStage) {
		case ENV_ATT:
			if(this.attackRate !== 0 && (clock & this.attackMask) === 0) {
				const add = this.attackAdd >> RateTables[this.attackTab + ((clock >> this.attackShift) & 7)];
				// Wraps around if the attack rate is set to 15 while the attack phase is running, so the level can exceed 0x1FF
				this.envelopeLevel = toInt16(this.envelopeLevel + ((add * ~this.envelopeLevel) >> 3));
			}
			if(this.envelopeLevel <= 0) {
				this.envelopeLevel = 0;
				this.envelopeStage = ENV_DEC;
			}
			break;

		case ENV_DEC:
			if(this.decayRate !== 0 && (clock & this.decayMask) === 0) {
				this.envelopeLevel = toInt16(this.envelopeLevel + (this.decayAdd >> RateTables[this.decayTab + ((clock >> this.decayShift) & 7)]));
			}
			if(this.envelopeLevel >= this.sustainLevel) {
				this.envelopeLevel = this.sustainLevel;
				this.envelopeStage = ENV_SUS;
			}
			break;

		default: // ENV_SUS, ENV_REL
			if(this.envelopeStage === ENV_SUS && this.sustainMode) break;
			if(this.releaseRate !== 0 && (clock & this.releaseMask) === 0) {
				this.envelopeLevel = toInt16(this.envelopeLevel + (this.releaseAdd >> RateTables[this.releaseTab + ((clock >> this.releaseShift) & 7)]));
			}
			if(this.envelopeLevel >= 0x1FF) {
				this.envelopeLevel = 0x1FF;
				this.envelopeStage = ENV_OFF;
				this.out0 = this.out1 = 0;
				return 0;
			}
			break;
		}

		// Feedback? In that case we modulate by a blend of the last two samples
		if(fbshift) mod += (this.out0 + this.out1) >> fbshift;

		const phase = (this.phase >> 10) + mod;
		let offset = phase & 0xFF;
		let logsin: number;
		let negate = false;

		switch(this.waveform) {
		case 0: // Standard sine wave
			if(phase & 0x100) offset ^= 0xFF;
			logsin = LogSinTable[offset];
			negate = (phase & 0x200) !== 0;
			break;

		case 1: // Half sine wave
			if(phase & 0x200) offset = 0;
			else if(phase & 0x100) offset ^= 0xFF;
			logsin = LogSinTable[offset];
			break;

		case 2: // Positive sine wave
			if(phase & 0x100) offset ^= 0xFF;
			logsin = LogSinTable[offset];
			break;

		case 3: // Quarter positive sine wave
			if(phase & 0x100) offset = 0;
			logsin = LogSinTable[offset];
			break;

		case 4: // Double-speed sine wave
			if(phase & 0x200) {
				offset = 0;
			} else {
				if(phase & 0x80) offset ^= 0xFF;
				offset = (offset + offset) & 0xFF;
				negate = (phase & 0x100) !== 0;
			}
			logsin = LogSinTable[offset];
			break;

		case 5: // Double-speed positive sine wave
			if(phase & 0x200) {
				offset = 0;
			} else {
				offset = (offset + offset) & 0xFF;
				if(phase & 0x80) offset ^= 0xFF;
			}
			logsin = LogSinTable[offset];
			break;

		case 6: // Square wave
			logsin = 0;
			negate = (phase & 0x200) !== 0;
			break;

		default: // Exponentiation wave
			logsin = phase & 0x1FF;
			if(phase & 0x200) {
				logsin ^= 0x1FF;
				negate = true;
			}
			logsin <<= 3;
			break;
		}

		let mix = (logsin + level) & 0xFFFF;
		if(mix > 0x1FFF) mix = 0x1FFF;

		// From the OPLx decapsulated docs:
		// "When such a table is used for calculation of the exponential, the table is read at the
		// position given by the 8 LSB's of the input. The value + 1024 (the hidden bit) is then the
		// significand of the floating point output and the yet unused MSB's of the input are the
		// exponent of the floating point output."
		let v = ((ExpTable[mix & 0xFF] + 1024) >> (mix >> 8)) << 1;
		if(negate) v = ~v;

		// Keep last two results for feedback calculation
		this.out1 = this.out0;
		this.out0 = v;
		return v;
	}

	/** Triggers or releases the operator. */
	SetKeyOn(on: boolean): void {
		// Already on/off?
		if(this.keyOn === on) return;
		this.keyOn = on;

		if(on) {
			// The highest attack rate is instant; it bypasses the attack phase
			if(this.attackRate === 15) {
				this.envelopeStage = ENV_DEC;
				this.envelopeLevel = 0;
			} else {
				this.envelopeStage = ENV_ATT;
			}
			this.phase = 0;
		} else if(this.envelopeStage !== ENV_OFF) {
			this.envelopeStage = ENV_REL;
		}
	}

	/**
	 * Computes actual rates from register rates. From the Yamaha data sheet:
	 *
	 * Actual rate = Rate value * 4 + Rof, if Rate value = 0, actual rate = 0
	 *
	 * Rof is the key scale number if KSR = 1, or a quarter of it if KSR = 0.
	 * Note: zero rates are infinite, and are treated separately elsewhere.
	 */
	ComputeRates(): void {
		const rof = this.chan.keyScaleNumber >> (this.keyScaleRate ? 0 : 2);

		let rate = this.attackRate * 4 + rof;
		let high = rate >> 2;
		this.attackShift = high < 12 ? 12 - high : 0;
		this.attackMask = (1 << this.attackShift) - 1;
		// Attack rate of 15 is always instant
		this.attackAdd = this.attackRate === 15 ? 0xFFF : high < 12 ? 1 : 1 << (high - 12);
		this.attackTab = (rate & 3) * 8;

		rate = this.decayRate * 4 + rof;
		high = rate >> 2;
		this.decayShift = high < 12 ? 12 - high : 0;
		this.decayMask = (1 << this.decayShift) - 1;
		this.decayAdd = high < 12 ? 1 : 1 << (high - 12);
		this.decayTab = (rate & 3) * 8;

		rate = this.releaseRate * 4 + rof;
		high = rate >> 2;
		this.releaseShift = high < 12 ? 12 - high : 0;
		this.releaseMask = (1 << this.releaseShift) - 1;
		this.releaseAdd = high < 12 ? 1 : 1 << (high - 12);
		this.releaseTab = (rate & 3) * 8;
	}

	/** Computes the attenuation towards higher pitch from the channel frequency/octave and the key scale value. */
	ComputeKeyScaleLevel(): void {
		this.keyScaleLevel = KeyScaleLevels[(this.chan.octave << 4) | (this.chan.freq >> 6)] >> this.keyScaleShift;
	}
}

/** A single channel, which can contain two or more operators. */
class Channel {
	private readonly master: Opal;
	private readonly op0: Operator;
	private readonly op1: Operator;
	// Only present in channels that can be the primary channel of a 4-op pair
	private readonly op2: Operator | null;
	private readonly op3: Operator | null;
	/** Frequency; actually it's a phase stepping value */
	freq = 0;
	/** Also known as "block" in Yamaha parlance */
	octave = 0;
	private phaseStep = 0;
	keyScaleNumber = 0;
	feedbackShift = 0;
	modulationType = 0;
	channelPair: Channel | null = null;
	enable = true;
	leftEnable = true;
	rightEnable = true;

	constructor(master: Opal, op0: Operator, op1: Operator, op2: Operator | null, op3: Operator | null) {
		this.master = master;
		this.op0 = op0;
		this.op1 = op1;
		this.op2 = op2;
		this.op3 = op3;
		// The last two operators of a 4-op pair end up being owned by the secondary channel, as it is created later
		op0.chan = op1.chan = this;
		if(op2 !== null) op2.chan = this;
		if(op3 !== null) op3.chan = this;
	}

	/** Produces one sample, before panning. */
	Output(): number {
		// Has the channel been disabled? This is usually a result of the 4-op enables being used to
		// disable the secondary channel in each 4-op pair
		if(!this.enable) return 0;

		// 0  3  7  3  0  -3  -7  -3
		const clk = this.master.vibratoClock;
		let vibrato = 0; // Position 0 and 4 is zero
		if(clk & 3) {
			vibrato = (this.freq >> 7) & 7;
			if(!this.master.vibratoDepth) vibrato >>= 1;
			if(clk & 1) vibrato >>= 1; // Odd positions are half the magnitude
			vibrato <<= this.octave;
			if(clk & 4) vibrato = -vibrato; // The second half positions are negative
		}

		const step = this.phaseStep;
		const op0 = this.op0, op1 = this.op1, op2 = this.op2, op3 = this.op3;
		let out = op0.Output(step, vibrato, 0, this.feedbackShift);

		// Running in 4-op mode? The modulation type is the only thing from the secondary channel that is used
		if(this.channelPair !== null && op2 !== null && op3 !== null) {
			if(this.channelPair.modulationType === 0) {
				if(this.modulationType === 0) {
					// feedback -> modulator -> modulator -> modulator -> carrier
					out = op1.Output(step, vibrato, out, 0);
					out = op2.Output(step, vibrato, out, 0);
					out = op3.Output(step, vibrato, out, 0);
				} else {
					// (feedback -> carrier) + (modulator -> modulator -> carrier)
					let acc = op1.Output(step, vibrato, 0, 0);
					acc = op2.Output(step, vibrato, acc, 0);
					out += op3.Output(step, vibrato, acc, 0);
				}
			} else {
				if(this.modulationType === 0) {
					// (feedback -> modulator -> carrier) + (modulator -> carrier)
					out = op1.Output(step, vibrato, out, 0);
					const acc = op2.Output(step, vibrato, 0, 0);
					out += op3.Output(step, vibrato, acc, 0);
				} else {
					// (feedback -> carrier) + (modulator -> carrier) + carrier
					const acc = op1.Output(step, vibrato, 0, 0);
					out += op2.Output(step, vibrato, acc, 0);
					out += op3.Output(step, vibrato, 0, 0);
				}
			}
			return out;
		}

		// Standard 2-op mode
		if(this.modulationType === 0) {
			// Frequency modulation (well, phase modulation technically)
			return op1.Output(step, vibrato, out, 0);
		}
		// Additive
		return out + op1.Output(step, vibrato, 0, 0);
	}

	SetFrequencyLow(freq: number): void {
		this.freq = (this.freq & 0x300) | (freq & 0xFF);
		this.phaseStep = this.freq << this.octave;
	}

	/** Sets the octave (0 to 7) and the upper two bits of the frequency. */
	SetOctaveAndFrequencyHigh(octave: number, freq: number): void {
		this.octave = octave & 7;
		this.freq = (this.freq & 0xFF) | ((freq & 3) << 8);
		this.phaseStep = this.freq << this.octave;
		this.ComputeKeyScaleNumber();
	}

	/** Keys the channel on/off. */
	SetKeyOn(on: boolean): void {
		this.op0.SetKeyOn(on);
		this.op1.SetKeyOn(on);
	}

	/**
	 * Computes the key scale number and key scale levels.
	 *
	 * From the Yamaha data sheet this is the block/octave number as bits 3-1, with bit 0 coming from
	 * the MSB of the frequency if NoteSel is 1, and the 2nd MSB if NoteSel is 0.
	 */
	ComputeKeyScaleNumber(): void {
		const lsb = this.master.noteSel ? this.freq >> 9 : (this.freq >> 8) & 1;
		this.keyScaleNumber = (this.octave << 1) | lsb;

		// Get the channel operators to recompute their rates as they're dependent on this number. They
		// also need to recompute their key scale level
		this.op0.ComputeRates();
		this.op0.ComputeKeyScaleLevel();
		this.op1.ComputeRates();
		this.op1.ComputeKeyScaleLevel();
		if(this.op2 !== null && this.op3 !== null) {
			this.op2.ComputeRates();
			this.op2.ComputeKeyScaleLevel();
			this.op3.ComputeRates();
			this.op3.ComputeKeyScaleLevel();
		}
	}
}

/** The Opal OPL3 emulator. */
export class Opal {
	/** Output of the last call to Sample(), signed 16 bit. */
	left = 0;
	right = 0;

	// Global state that is read by the channels and operators
	clock = 0;
	tremoloLevel = 0;
	vibratoClock = 0;
	noteSel = false;
	vibratoDepth = false;

	private tremoloClock = 0;
	private vibratoTick = 0;
	private tremoloDepth = false;
	private sampleRate = OPL3_SAMPLE_RATE;
	private sampleAccum = 0;
	private lastLeft = 0;
	private lastRight = 0;
	private currLeft = 0;
	private currRight = 0;
	private readonly chan: Channel[] = [];
	private readonly op: Operator[] = [];

	constructor(sampleRate: number) {
		for(let i = 0; i < NUM_OPERATORS; i++) this.op.push(new Operator(this));

		// Add the operators to the channels. Note, some channels can't use all the operators
		for(let i = 0; i < NUM_CHANNELS; i++) {
			const op = ChannelOperators[i];
			const fourOp = i < 3 || (i >= 9 && i < 12);
			this.chan.push(new Channel(this, this.op[op], this.op[op + 3], fourOp ? this.op[op + 6] : null, fourOp ? this.op[op + 9] : null));
		}

		// Initialise the operator rate data
		for(let i = 0; i < NUM_OPERATORS; i++) this.op[i].ComputeRates();

		this.SetSampleRate(sampleRate);
	}

	/** Changes the sample rate. */
	SetSampleRate(sampleRate: number): void {
		this.sampleRate = sampleRate || OPL3_SAMPLE_RATE;
		this.sampleAccum = 0;
		this.lastLeft = this.lastRight = 0;
		this.currLeft = this.currRight = 0;
	}

	/** Writes an 8-bit value to an OPL3 register. */
	Port(reg: number, val: number): void {
		const type = reg & 0xE0;

		// Is it BD, the one-off register stuck in the middle of the register array?
		if(reg === 0xBD) {
			this.tremoloDepth = (val & 0x80) !== 0;
			this.vibratoDepth = (val & 0x40) !== 0;
			return;
		}

		if(type === 0x00) {
			// Global registers
			if(reg === 0x104) {
				// 4-op enables: The 4-op channels are 0, 1, 2, 9, 10, 11
				for(let i = 0; i < 6; i++) {
					const chan = i < 3 ? i : i + 6;
					const primary = this.chan[chan], secondary = this.chan[chan + 3];
					const on = (val & (1 << i)) !== 0;
					// Let primary channel know whether it's controlling the secondary channel
					primary.channelPair = on ? secondary : null;
					secondary.enable = !on;
				}
			} else if(reg === 0x08) {
				// CSW / Note-sel
				this.noteSel = (val & 0x40) !== 0;
				// Get the channels to recompute the Key Scale No. as this varies based on NoteSel
				for(const chan of this.chan) chan.ComputeKeyScaleNumber();
			}
		} else if(type >= 0xA0 && type <= 0xC0) {
			// Channel registers
			let chanNum = reg & 15;
			if(chanNum >= 9) return;
			// Is it the other bank of channels?
			if(reg & 0x100) chanNum += 9;

			// Registers Ax and Bx affect both channels
			const chan = this.chan[chanNum], pair = chan.channelPair;
			switch(reg & 0xF0) {
			case 0xA0: // Frequency low
				chan.SetFrequencyLow(val);
				if(pair !== null) pair.SetFrequencyLow(val);
				break;
			case 0xB0: { // Key-on / Octave / Frequency High
				const on = (val & 0x20) !== 0;
				chan.SetKeyOn(on);
				chan.SetOctaveAndFrequencyHigh(val >> 2, val);
				if(pair !== null) {
					pair.SetKeyOn(on);
					pair.SetOctaveAndFrequencyHigh(val >> 2, val);
				}
				break;
			}
			case 0xC0: { // Right Stereo Channel Enable / Left Stereo Channel Enable / Feedback Factor / Modulation Type
				const feedback = (val >> 1) & 7;
				chan.rightEnable = (val & 0x20) !== 0;
				chan.leftEnable = (val & 0x10) !== 0;
				chan.feedbackShift = feedback ? 9 - feedback : 0;
				chan.modulationType = val & 1;
				break;
			}
			}
		} else if((type >= 0x20 && type <= 0x80) || type === 0xE0) {
			// Operator registers
			let opNum = OperatorLookup[reg & 0x1F];
			if(opNum < 0) return;
			// Is it the other bank of operators?
			if(reg & 0x100) opNum += 18;

			const op = this.op[opNum];
			switch(type) {
			case 0x20: // Tremolo Enable / Vibrato Enable / Sustain Mode / Envelope Scaling / Frequency Multiplier
				op.tremoloEnable = (val & 0x80) !== 0;
				op.vibratoEnable = (val & 0x40) !== 0;
				op.sustainMode = (val & 0x20) !== 0;
				op.keyScaleRate = (val & 0x10) !== 0;
				op.freqMultTimes2 = FreqMultipliersTimes2[val & 15];
				op.ComputeRates();
				break;
			case 0x40: // Key Scale / Output Level
				op.keyScaleShift = KeyScaleShifts[(val >> 6) & 3];
				op.outputLevel = (val & 0x3F) * 4;
				op.ComputeKeyScaleLevel();
				break;
			case 0x60: // Attack Rate / Decay Rate
				op.attackRate = (val >> 4) & 15;
				op.decayRate = val & 15;
				op.ComputeRates();
				break;
			case 0x80: { // Sustain Level / Release Rate
				const level = (val >> 4) & 15;
				op.sustainLevel = (level < 15 ? level : 31) * 16;
				op.releaseRate = val & 15;
				op.ComputeRates();
				break;
			}
			case 0xE0: // Waveform
				op.waveform = val & 7;
				break;
			}
		}
	}

	/** Generates one stereo sample at the destination sample rate; the result is placed in `left` and `right`. */
	Sample(): void {
		// If the destination sample rate is lower than the OPL3 sample rate, we need to skip ahead
		while(this.sampleAccum >= this.sampleRate) {
			this.lastLeft = this.currLeft;
			this.lastRight = this.currRight;
			this.Output();
			this.sampleAccum -= this.sampleRate;
		}

		// Mix with the partial accumulation (the products wrap around at 32 bits, as they do upstream)
		const fract = idiv(this.sampleAccum * 65536 + (this.sampleRate >>> 1), this.sampleRate);
		this.left = toInt16(this.lastLeft + idiv(Math.imul(fract, this.currLeft - this.lastLeft), 65536));
		this.right = toInt16(this.lastRight + idiv(Math.imul(fract, this.currRight - this.lastRight), 65536));

		this.sampleAccum += OPL3_SAMPLE_RATE;
	}

	/** Produces final output from the chip. This is at the OPL3 sample-rate. */
	private Output(): void {
		let left = 0, right = 0;

		// Sum the output of each channel
		for(let i = 0; i < NUM_CHANNELS; i++) {
			const chan = this.chan[i];
			const out = chan.Output();
			if(chan.leftEnable) left += out;
			if(chan.rightEnable) right += out;
		}
		this.currLeft = clamp(left, -0x8000, 0x7FFF);
		this.currRight = clamp(right, -0x8000, 0x7FFF);

		this.clock = (this.clock + 1) & 0xFFFF;

		// Tremolo. According to this post, the OPL3 tremolo is a 13,440 sample length triangle wave
		// with a peak at 26 and a trough at 0 and is simply added to the logarithmic level accumulator
		//      http://forums.submarine.org.uk/phpBB/viewtopic.php?f=9&t=1171
		this.tremoloClock = (this.tremoloClock + 1) % 13440;
		this.tremoloLevel = (this.tremoloClock < 13440 / 2 ? this.tremoloClock : 13440 - this.tremoloClock) >> 8;
		if(!this.tremoloDepth) this.tremoloLevel >>= 2;

		// Vibrato. This appears to be a 8 sample long triangle wave with a magnitude of the three
		// high bits of the channel frequency, positive and negative, divided by two if the vibrato
		// depth is zero. It is only cycled every 1,024 samples.
		if(++this.vibratoTick >= 1024) {
			this.vibratoTick = 0;
			this.vibratoClock = (this.vibratoClock + 1) & 7;
		}
	}
}
