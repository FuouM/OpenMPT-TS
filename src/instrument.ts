// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/ModInstrument.h and soundlib/ModInstrument.cpp.

import * as D from './defs.ts';
import type { SynthEvent } from './instrumentsynth.ts';
import type { Tuning } from './tuning.ts';
import { clamp, muldiv } from './util.ts';

export interface EnvelopeNode {
	tick: number;
	value: number;
}

export class InstrumentEnvelope {
	nodes: EnvelopeNode[] = [];
	dwFlags = 0;
	nLoopStart = 0;
	nLoopEnd = 0;
	nSustainStart = 0;
	nSustainEnd = 0;
	nReleaseNode: number = D.ENV_RELEASE_NODE_UNSET;

	empty(): boolean { return this.nodes.length === 0; }
	back(): EnvelopeNode { return this.nodes[this.nodes.length - 1]; }
	lastPoint(): number { return Math.max(this.nodes.length, 1) - 1; }
	setFlag(flag: number, on = true): void {
		this.dwFlags = on ? this.dwFlags | flag : this.dwFlags & ~flag;
	}

	/** Interpolated envelope value at a tick, scaled to `rangeOut`. */
	GetValueFromPosition(position: number, rangeOut: number, rangeIn: number = D.ENVELOPE_MAX): number {
		if(this.empty()) return 0;
		const PRECISION = 1 << 16;
		const last = this.lastPoint();
		let pt = last;
		for(let i = 0; i < last; i++) {
			if(position <= this.nodes[i].tick) {
				pt = i;
				break;
			}
		}
		const scaled = (n: number): number => (this.nodes[n].value * PRECISION / rangeIn) | 0;
		const x2 = this.nodes[pt].tick;
		let value = 0;
		if(position >= x2) {
			value = scaled(pt);
		} else {
			let x1 = 0;
			if(pt) {
				value = scaled(pt - 1);
				x1 = this.nodes[pt - 1].tick;
			}
			if(x2 > x1 && position > x1) value += muldiv(position - x1, scaled(pt) - value, x2 - x1);
		}
		value = clamp(value, 0, PRECISION);
		return Math.trunc((value * rangeOut + PRECISION / 2) / PRECISION);
	}

	sanitize(maxValue: number = D.ENVELOPE_MAX): void {
		if(this.empty()) {
			this.nLoopStart = this.nLoopEnd = this.nSustainStart = this.nSustainEnd = 0;
			this.nReleaseNode = D.ENV_RELEASE_NODE_UNSET;
			return;
		}
		this.nodes[0].tick = 0;
		let prev = 0;
		for(const n of this.nodes) {
			n.tick = prev = Math.max(n.tick, prev);
			n.value = Math.min(n.value, maxValue);
		}
		const last = this.lastPoint();
		this.nLoopEnd = Math.min(this.nLoopEnd, last);
		this.nLoopStart = Math.min(this.nLoopStart, this.nLoopEnd);
		this.nSustainEnd = Math.min(this.nSustainEnd, last);
		this.nSustainStart = Math.min(this.nSustainStart, this.nSustainEnd);
		if(this.nReleaseNode !== D.ENV_RELEASE_NODE_UNSET) this.nReleaseNode = Math.min(this.nReleaseNode, last);
	}

	/** Adjusts a non-XM envelope to XM semantics or vice versa (InstrumentEnvelope::Convert). */
	convert(fromType: number, toType: number): void {
		if(!(fromType & D.MOD_TYPE_XM) && toType & D.MOD_TYPE_XM) {
			this.nSustainStart = this.nSustainEnd;
			this.dwFlags &= ~D.ENV_CARRY;
			if(this.nLoopEnd > this.nLoopStart && this.dwFlags & D.ENV_LOOP) {
				for(let node = this.nLoopEnd; node < this.nodes.length; node++) this.nodes[node].tick++;
			}
		} else if(fromType & D.MOD_TYPE_XM && !(toType & D.MOD_TYPE_XM)) {
			if(this.nSustainStart > this.nLoopEnd && this.dwFlags & D.ENV_LOOP) this.dwFlags &= ~D.ENV_SUSTAIN;
			if(!(this.dwFlags & (D.ENV_LOOP | D.ENV_SUSTAIN))) {
				this.dwFlags |= D.ENV_SUSTAIN;
				this.nSustainStart = this.nSustainEnd = this.lastPoint();
			}
			if(this.nLoopEnd > this.nLoopStart && this.dwFlags & D.ENV_LOOP && this.nLoopEnd < this.nodes.length) {
				if(this.nodes[this.nLoopEnd].tick - 1 > this.nodes[this.nLoopEnd - 1].tick) {
					const tick = this.nodes[this.nLoopEnd].tick - 1;
					this.nodes.splice(this.nLoopEnd, 0, { tick, value: this.GetValueFromPosition(tick, 64) & 0xFF });
				} else {
					this.nLoopEnd--;
				}
			}
		}
		if(toType !== D.MOD_TYPE_MPT) this.nReleaseNode = D.ENV_RELEASE_NODE_UNSET;
	}
}

export class ModInstrument {
	nFadeOut = 256;
	nGlobalVol = 64;
	nPan = 128;
	nVolRampUp = 0;
	resampling: number = D.SRCMODE_DEFAULT;
	dwFlags = 0;
	nNNA: number = D.NewNoteAction.NoteCut;
	nDCT: number = D.DuplicateCheckType.None;
	nDNA: number = D.DuplicateNoteAction.NoteCut;
	nPanSwing = 0;
	nVolSwing = 0;
	nIFC = 0;
	nIFR = 0;
	nCutSwing = 0;
	nResSwing = 0;
	filterMode: number = D.FilterMode.Unchanged;
	nPPS = 0;
	nPPC: number = D.NOTE_MIDDLEC - D.NOTE_MIN;
	wMidiBank = 0;
	nMidiProgram = 0;
	nMidiChannel = 0;
	nMidiDrumKey = 0;
	midiPWD = 2;
	nMixPlug = 0;
	/** How the note volume is sent to the plugin. */
	pluginVelocityHandling: number = D.PLUGIN_VELOCITYHANDLING_CHANNEL;
	/** What volume commands do with the plugin. */
	pluginVolumeHandling: number = D.PLUGIN_VOLUMEHANDLING_IGNORE;
	/** Custom tuning, or null to use the regular one of the format. */
	pTuning: Tuning | null = null;
	/** Synthesiser scripts (upstream: synth.m_scripts). */
	synthScripts: SynthEvent[][] = [];
	/** Tempo in units of 1 / TEMPO_FRACT BPM, or 0. */
	pitchToTempoLock = 0;
	readonly VolEnv = new InstrumentEnvelope();
	readonly PanEnv = new InstrumentEnvelope();
	readonly PitchEnv = new InstrumentEnvelope();
	readonly NoteMap = new Uint8Array(128);
	readonly Keyboard = new Uint16Array(128);
	name = '';
	filename = '';

	constructor(sample = 0) {
		for(let i = 0; i < 128; i++) this.NoteMap[i] = D.NOTE_MIN + i;
		this.Keyboard.fill(sample);
	}

	IsCutoffEnabled(): boolean { return (this.nIFC & 0x80) !== 0; }
	IsResonanceEnabled(): boolean { return (this.nIFR & 0x80) !== 0; }
	GetCutoff(): number { return this.nIFC & 0x7F; }
	GetResonance(): number { return this.nIFR & 0x7F; }
	HasValidMIDIChannel(): boolean { return this.nMidiChannel >= 1 && this.nMidiChannel <= 17; }
	GetEnvelope(envType: number): InstrumentEnvelope {
		return envType === D.ENV_PANNING ? this.PanEnv : envType === D.ENV_PITCH ? this.PitchEnv : this.VolEnv;
	}

	sanitize(modType: number): void {
		this.nFadeOut = Math.min(this.nFadeOut, 65536);
		this.nGlobalVol = Math.min(this.nGlobalVol, 64);
		this.nPan = Math.min(this.nPan, 256);
		this.wMidiBank = Math.min(this.wMidiBank, 16384);
		this.nMidiProgram = Math.min(this.nMidiProgram, 128);
		this.nMidiChannel = Math.min(this.nMidiChannel, 17);
		if(this.nNNA > D.NewNoteAction.NoteFade) this.nNNA = D.NewNoteAction.NoteCut;
		if(this.nDCT > D.DuplicateCheckType.Plugin) this.nDCT = D.DuplicateCheckType.None;
		if(this.nDNA > D.DuplicateNoteAction.NoteFade) this.nDNA = D.DuplicateNoteAction.NoteCut;
		this.nPanSwing = Math.min(this.nPanSwing, 64);
		this.nVolSwing = Math.min(this.nVolSwing, 100);
		this.nPPS = clamp(this.nPPS, -32, 32);
		this.nCutSwing = Math.min(this.nCutSwing, 64);
		this.nResSwing = Math.min(this.nResSwing, 64);
		this.VolEnv.sanitize();
		this.PanEnv.sanitize();
		this.PitchEnv.sanitize(modType === D.MOD_TYPE_AMS ? 255 : D.ENVELOPE_MAX);
		for(let i = 0; i < 128; i++) {
			if(this.NoteMap[i] < D.NOTE_MIN || this.NoteMap[i] > D.NOTE_MAX) this.NoteMap[i] = i + D.NOTE_MIN;
			if(this.Keyboard[i] >= D.MAX_SAMPLES) this.Keyboard[i] = 0;
		}
		if(this.nMixPlug > D.MAX_MIXPLUGINS) this.nMixPlug = 0;
	}
}
