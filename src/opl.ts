// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/OPL.h and soundlib/OPL.cpp.
// Original authors: OpenMPT Devs, Schism Tracker contributors (bisqwit, JosepMa, Malvineous).
// Translates data coming from the mixer into OPL commands to be sent to the Opal emulator.
// The register logger and its helper functions are left out.

import * as D from './defs.ts';
import { Opal } from './opal.ts';
import { muldiv, muldivr } from './util.ts';

// Operator registers (combine with result of OperatorToRegister)
const AM_VIB = 0x20;
const KSL_LEVEL = 0x40;
const ATTACK_DECAY = 0x60;
const SUSTAIN_RELEASE = 0x80;
const WAVE_SELECT = 0xE0;

// Channel registers (combine with result of ChannelToRegister)
const FNUM_LOW = 0xA0;
const KEYON_BLOCK = 0xB0;
const FEEDBACK_CONNECTION = 0xC0;

// Register values
const KSL_MASK = 0xC0; // Envelope scaling bits
const TOTAL_LEVEL_MASK = 0x3F; // Strength (volume) of OP
const KEYON_BIT = 0x20;
const CONNECTION_BIT = 0x01;
const VOICE_TO_LEFT = 0x10;
const VOICE_TO_RIGHT = 0x20;
const STEREO_BITS = VOICE_TO_LEFT | VOICE_TO_RIGHT;

const OPL_CHANNELS = 18; // 9 for OPL2 or 18 for OPL3
const OPL_CHANNEL_CUT = 0x80; // Indicates that the channel has been cut and used as a hint to re-use the channel for the same tracker channel if possible
const OPL_CHANNEL_MASK = 0x7F;
const OPL_CHANNEL_INVALID = 0xFF;
const OPL_BASERATE = 49716;
const PATCH_SIZE = 12;

const ChannelToOperator = [0, 1, 2, 8, 9, 10, 16, 17, 18];

const ChannelToRegister = (oplCh: number): number => (oplCh < 9 ? oplCh : (oplCh - 9) | 0x100);

/** Translates a channel's first operator address into a register. */
const OperatorToRegister = (oplCh: number): number =>
	(oplCh < 9 ? ChannelToOperator[oplCh] : ChannelToOperator[oplCh - 9] | 0x100);

function CalcVolume(trackerVol: number, kslVolume: number): number {
	if(trackerVol >= 63) return kslVolume;
	if(trackerVol > 0) trackerVol++;
	return (kslVolume & KSL_MASK) | (63 - (((63 - (kslVolume & TOTAL_LEVEL_MASK)) * trackerVol) >> 6));
}

/** OPL3 synthesizer with dynamic allocation of its 18 voices to mixer channels. */
export class OPL {
	private readonly m_opl: Opal;
	private readonly m_KeyOnBlock = new Uint8Array(OPL_CHANNELS);
	private readonly m_OPLtoChan = new Uint16Array(OPL_CHANNELS);
	private readonly m_ChanToOPL = new Uint8Array(D.MAX_CHANNELS);
	/** OPL_CHANNELS patches of PATCH_SIZE bytes. */
	private readonly m_Patches = new Uint8Array(OPL_CHANNELS * PATCH_SIZE);
	private m_isActive = false;

	constructor(sampleRate: number) {
		this.m_opl = new Opal(sampleRate);
		this.Reset();
	}

	/** Changes the output sample rate and resets all voices. */
	setSampleRate(sampleRate: number): void {
		this.m_opl.SetSampleRate(sampleRate);
		this.Reset();
	}

	/** Adds `count` stereo frames to the interleaved mix buffer. */
	Mix(buffer: Int32Array, count: number, volumeFactorQ16: number): void {
		if(!this.m_isActive) return;

		// This factor causes a sample voice to be more or less as loud as an OPL voice
		const factor = muldiv(volumeFactorQ16, 6169, 1 << 16) | 0;
		const opl = this.m_opl;
		for(let i = 0; i < count * 2; i += 2) {
			opl.Sample();
			buffer[i] += Math.imul(opl.left, factor);
			buffer[i + 1] += Math.imul(opl.right, factor);
		}
	}

	private GetVoice(c: number): number {
		// This also covers OPL_CHANNEL_INVALID
		const oplCh = this.m_ChanToOPL[c];
		return (oplCh & OPL_CHANNEL_CUT) ? OPL_CHANNEL_INVALID : oplCh;
	}

	private AllocateVoice(c: number): number {
		// Can we re-use a previous channel?
		let oplCh = this.m_ChanToOPL[c];
		if(oplCh !== OPL_CHANNEL_INVALID) {
			if(!(oplCh & OPL_CHANNEL_CUT)) return oplCh;
			// Check re-use hint
			oplCh &= OPL_CHANNEL_MASK;
			if(this.m_OPLtoChan[oplCh] === D.CHANNELINDEX_INVALID || this.m_OPLtoChan[oplCh] === c) {
				this.m_OPLtoChan[oplCh] = c;
				this.m_ChanToOPL[c] = oplCh;
				return oplCh;
			}
		}
		// Search for unused channel or channel with released note
		let releasedChn = OPL_CHANNEL_INVALID, releasedCutChn = OPL_CHANNEL_INVALID;
		for(oplCh = 0; oplCh < OPL_CHANNELS; oplCh++) {
			if(this.m_OPLtoChan[oplCh] === D.CHANNELINDEX_INVALID) {
				this.m_OPLtoChan[oplCh] = c;
				this.m_ChanToOPL[c] = oplCh;
				return oplCh;
			} else if(!(this.m_KeyOnBlock[oplCh] & KEYON_BIT)) {
				releasedChn = oplCh;
				if(this.m_ChanToOPL[this.m_OPLtoChan[oplCh]] & OPL_CHANNEL_CUT) releasedCutChn = oplCh;
			}
		}
		if(releasedChn !== OPL_CHANNEL_INVALID) {
			// Prefer channel that has been marked as cut over channel that has just been released
			if(releasedCutChn !== OPL_CHANNEL_INVALID) releasedChn = releasedCutChn;
			this.m_ChanToOPL[this.m_OPLtoChan[releasedChn]] = OPL_CHANNEL_INVALID;
			this.m_OPLtoChan[releasedChn] = c;
			this.m_ChanToOPL[c] = releasedChn;
		}
		return this.GetVoice(c);
	}

	/** Moves the voice of a mixer channel to another mixer channel. */
	MoveChannel(from: number, to: number): void {
		const oplCh = this.GetVoice(from);
		if(oplCh === OPL_CHANNEL_INVALID) return;
		this.m_OPLtoChan[oplCh] = to;
		this.m_ChanToOPL[from] = OPL_CHANNEL_INVALID;
		this.m_ChanToOPL[to] = oplCh;
	}

	NoteOff(c: number): void {
		const oplCh = this.GetVoice(c);
		if(oplCh === OPL_CHANNEL_INVALID || !(this.m_KeyOnBlock[oplCh] & KEYON_BIT)) return;
		this.m_KeyOnBlock[oplCh] &= ~KEYON_BIT;
		this.m_opl.Port(KEYON_BLOCK | ChannelToRegister(oplCh), this.m_KeyOnBlock[oplCh]);
	}

	NoteCut(c: number, unassign = true): void {
		const oplCh = this.GetVoice(c);
		if(oplCh === OPL_CHANNEL_INVALID) return;
		this.NoteOff(c);
		this.Volume(c, 0, false); // Note that a volume of 0 is not complete silence; the release portion of the sound will still be heard at -48dB
		if(unassign) {
			this.m_OPLtoChan[oplCh] = D.CHANNELINDEX_INVALID;
			this.m_ChanToOPL[c] |= OPL_CHANNEL_CUT;
		}
	}

	/** Sets the frequency and triggers the note, or releases it if `keyOff` is set. */
	Frequency(c: number, milliHertz: number, keyOff: boolean, beatingOscillators: boolean): void {
		const oplCh = this.GetVoice(c);
		if(oplCh === OPL_CHANNEL_INVALID) return;

		let fnum = 1023, block = 7;
		if(milliHertz <= 6208431) {
			if(milliHertz > 3104215) block = 7;
			else if(milliHertz > 1552107) block = 6;
			else if(milliHertz > 776053) block = 5;
			else if(milliHertz > 388026) block = 4;
			else if(milliHertz > 194013) block = 3;
			else if(milliHertz > 97006) block = 2;
			else if(milliHertz > 48503) block = 1;
			else block = 0;

			fnum = muldivr(milliHertz, 1 << (20 - block), OPL_BASERATE * 1000);
		}

		// Evil CDFM hack! Composer 670 slightly detunes each note based on the OPL channel number modulo 4.
		// We allocate our OPL channels dynamically, which would result in slightly different beating characteristics,
		// but we can just take the pattern channel number instead, as the pattern channel layout is always identical.
		if(beatingOscillators) fnum = Math.min(fnum + (c & 3), 1023);

		fnum |= block << 10;

		const channel = ChannelToRegister(oplCh);
		this.m_KeyOnBlock[oplCh] = (keyOff ? 0 : KEYON_BIT) | (fnum >> 8); // Key on bit + Octave (block) + F-number high 2 bits
		this.m_opl.Port(FNUM_LOW | channel, fnum & 0xFF); // F-Number low 8 bits
		this.m_opl.Port(KEYON_BLOCK | channel, this.m_KeyOnBlock[oplCh]);

		this.m_isActive = true;
	}

	/** Sets the volume (0...63) of the carrier, and in additive mode of both operators, or only that of the modulator. */
	Volume(c: number, vol: number, applyToModulator: boolean): void {
		const oplCh = this.GetVoice(c);
		if(oplCh === OPL_CHANNEL_INVALID) return;

		vol &= 0xFF;
		const patch = oplCh * PATCH_SIZE;
		const modulator = OperatorToRegister(oplCh), carrier = modulator + 3;
		if((this.m_Patches[patch + 10] & CONNECTION_BIT) || applyToModulator) {
			// Set volume of both operators in additive mode
			this.m_opl.Port(KSL_LEVEL + modulator, CalcVolume(vol, this.m_Patches[patch + 2]));
		}
		if(!applyToModulator) {
			this.m_opl.Port(KSL_LEVEL + carrier, CalcVolume(vol, this.m_Patches[patch + 3]));
		}
	}

	/** Sets the panning (0...256). Returns the panning in effect: -1 = left, 0 = center, 1 = right. */
	Pan(c: number, pan: number): number {
		const oplCh = this.GetVoice(c);
		if(oplCh === OPL_CHANNEL_INVALID) return 0;

		let fbConn = this.m_Patches[oplCh * PATCH_SIZE + 10] & ~STEREO_BITS;
		// OPL3 only knows hard left, center and right, so we need to translate our
		// continuous panning range into one of those three states.
		// 0...84 = left, 85...170 = center, 171...256 = right
		if(pan <= 170) fbConn |= VOICE_TO_LEFT;
		if(pan >= 85) fbConn |= VOICE_TO_RIGHT;

		this.m_opl.Port(FEEDBACK_CONNECTION | ChannelToRegister(oplCh), fbConn);
		return ((fbConn & VOICE_TO_LEFT) ? -1 : 0) + ((fbConn & VOICE_TO_RIGHT) ? 1 : 0);
	}

	/** Allocates a voice for the mixer channel if necessary, and loads the 12-byte patch into it. */
	Patch(c: number, patch: Uint8Array): void {
		const oplCh = this.AllocateVoice(c);
		if(oplCh === OPL_CHANNEL_INVALID) return;

		for(let i = 0; i < PATCH_SIZE; i++) this.m_Patches[oplCh * PATCH_SIZE + i] = patch[i];

		const modulator = OperatorToRegister(oplCh);
		for(let op = 0; op < 2; op++) {
			const opReg = modulator + op * 3;
			this.m_opl.Port(AM_VIB | opReg, patch[0 + op]);
			this.m_opl.Port(KSL_LEVEL | opReg, patch[2 + op]);
			this.m_opl.Port(ATTACK_DECAY | opReg, patch[4 + op]);
			this.m_opl.Port(SUSTAIN_RELEASE | opReg, patch[6 + op]);
			this.m_opl.Port(WAVE_SELECT | opReg, patch[8 + op]);
		}

		this.m_opl.Port(FEEDBACK_CONNECTION | ChannelToRegister(oplCh), patch[10]);
	}

	/** Returns whether a voice is assigned to the mixer channel. */
	IsActive(c: number): boolean { return this.GetVoice(c) !== OPL_CHANNEL_INVALID; }

	Reset(): void {
		if(this.m_isActive) {
			for(let chn = 0; chn < D.MAX_CHANNELS; chn++) this.NoteCut(chn);
			this.m_isActive = false;
		}

		this.m_KeyOnBlock.fill(0);
		this.m_OPLtoChan.fill(D.CHANNELINDEX_INVALID);
		this.m_ChanToOPL.fill(OPL_CHANNEL_INVALID);

		this.m_opl.Port(0x105, 1); // Enable OPL3
		this.m_opl.Port(0x104, 0); // No 4-op voices
	}
}
