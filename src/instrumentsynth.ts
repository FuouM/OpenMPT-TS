// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/InstrumentSynth.h and soundlib/InstrumentSynth.cpp: scripts that control the instruments of
// MED, GT2, Puma, His Master's Noise, Face The Music and Future Composer modules.

import type { ModChannel, PlayState } from './channel.ts';
import * as D from './defs.ts';
import { defineFields, type Fields, FieldStore } from './fields.ts';
import type { ModInstrument } from './instrument.ts';
import { isNote } from './modcommand.ts';
import type { SoundFileBase } from './soundfile.ts';
import { ITSinusTable, LinearSlideDownTable, LinearSlideUpTable, ModSinusTable } from './tables.ts';
import { clamp, idiv, muldivr, saturateRoundInt32, saturateRoundUint32, toInt16, toInt8 } from './util.ts';

/** What the scripts need from the engine. */
export interface SynthEngine extends SoundFileBase {
	GetPeriodFromNote(note: number, nFineTune: number, nC5Speed: number): number;
	/** Returns the new period. */
	DoFreqSlide(chn: ModChannel, period: number, amount: number): number;
}

/** Script event. The parameters are one unsigned byte and one unsigned 16-bit number, which can also be two bytes. */
export interface SynthEvent {
	type: number;
	u8: number;
	u16: number;
}
export const eventI8 = (e: SynthEvent): number => toInt8(e.u8);
export const eventI16 = (e: SynthEvent): number => toInt16(e.u16);
export const eventByte1 = (e: SynthEvent): number => e.u16 & 0xFF;
export const eventByte2 = (e: SynthEvent): number => e.u16 >> 8;
export const eventValue24Bit = (e: SynthEvent): number => e.u8 | (e.u16 << 8);

const event = (type: number, u8 = 0, u16 = 0): SynthEvent => ({ type, u8: u8 & 0xFF, u16: u16 & 0xFFFF });
const bytes = (type: number, b0: number, b1: number, b2 = 0): SynthEvent => event(type, b0, (b1 & 0xFF) | (b2 << 8));
const event24Bit = (type: number, value: number): SynthEvent => {
	value = Math.min(value, 0xFFFFFF);
	return event(type, value, value >> 8);
};

/** Kinds of script events. The comments describe the parameters. */
export const EventType = {
	StopScript: 0,
	Jump: 1, // Event index (uint16)
	JumpIfTrue: 2, // Event index (uint16)
	Delay: 3, // Number of ticks (uint16)
	SetStepSpeed: 4, // Speed (uint8), update speed now? (bool)
	JumpMarker: 5, // Marker ID (uint16)
	SampleOffset: 6, // Offset (uint32)
	SampleOffsetAdd: 7, // Offset (uint32)
	SampleOffsetSub: 8, // Offset (uint32)
	SetLoopCounter: 9, // Count (uint16), force? (bool)
	EvaluateLoopCounter: 10, // Event index (uint16)
	NoteCut: 11,
	GTK_KeyOff: 12, // Jump target once key is released (uint16)
	GTK_SetVolume: 13, // Volume (uint16)
	GTK_SetPitch: 14, // Pitch (uint16)
	GTK_SetPanning: 15, // Panning (uint16)
	GTK_SetVolumeStep: 16, // Step size (int16)
	GTK_SetPitchStep: 17, // Step size (int16)
	GTK_SetPanningStep: 18, // Step size (int16)
	GTK_SetSpeed: 19, // Speed (uint8)
	GTK_EnableTremor: 20, // Enable (uint8)
	GTK_SetTremorTime: 21, // On time (uint8), off time (uint8)
	GTK_EnableTremolo: 22, // Enable (uint8)
	GTK_EnableVibrato: 23, // Enable (uint8)
	GTK_SetVibratoParams: 24, // Width (uint8), speed (uint8)
	Puma_SetWaveform: 25, // Waveform (uint8), wavestorm step (uint8), number of waveforms to cycle (uint8)
	Puma_VolumeRamp: 26, // Start volume (uint8), end volume (uint8), number of ticks (uint8)
	Puma_StopVoice: 27,
	Puma_SetPitch: 28, // Pitch offset (int8), <unused> (uint8), number of ticks (uint8)
	Puma_PitchRamp: 29, // Start pitch offset (int8), end pitch offset (int8), number of ticks (uint8)
	Mupp_SetWaveform: 30, // Source instrument (uint8), waveform (uint8), volume (uint8)
	MED_DefineArpeggio: 31, // Arpeggio note (uint8), arp length or 0 if it's not the first note (uint16)
	MED_JumpScript: 32, // Script index (uint8), jump target (uint16 - JumpMarker ID, not event index!)
	MED_SetEnvelope: 33, // Envelope index (uint8), loop on/off (uint8), is volume envelope (uint8)
	MED_SetVolume: 34, // Volume (uint8)
	MED_SetWaveform: 35, // Waveform (uint8)
	MED_SetVibratoSpeed: 36, // Speed (uint8)
	MED_SetVibratoDepth: 37, // Depth (uint8)
	MED_SetVolumeStep: 38, // Volume step (int16)
	MED_SetPeriodStep: 39, // Period step (int16)
	MED_HoldDecay: 40, // Hold time (uint8), decay point (uint16)
	FTM_PlaySample: 41,
	FTM_SetPitch: 42, // New pitch (uint16)
	FTM_AddPitch: 43, // Pitch amount (int16)
	FTM_SetDetune: 44, // Detune amount (uint16)
	FTM_AddDetune: 45, // Detune amount (int16)
	FTM_SetVolume: 46, // Channel volume (uint8)
	FTM_AddVolume: 47, // Volume amount (int16)
	FTM_SetSample: 48, // New sample (uint8)
	FTM_SetCondition: 49, // Pitch/volume threshold (uint16), condition type (uint8)
	FTM_SetInterrupt: 50, // Jump target (uint16), interrupt type (uint8)
	FTM_SetSampleStart: 51, // Offset (uint16), modification type (uint8)
	FTM_SetOneshotLength: 52, // Length (uint16), modification type (uint8)
	FTM_SetRepeatLength: 53, // Length (uint16), modification type (uint8)
	FTM_CloneTrack: 54, // Track (uint8), properties (uint8)
	FTM_StartLFO: 55, // LFO index (uint8), target/waveform (uint8)
	FTM_LFOAddSub: 56, // LFO/addSub (uint8), speed (uint8), depth (uint8)
	FTM_SetWorkTrack: 57, // Channel index (uint8), is relative? (bool)
	FTM_SetGlobalVolume: 58, // Global volume (uint16)
	FTM_SetTempo: 59, // Tempo (uint16)
	FTM_SetSpeed: 60, // Speed (uint16)
	FTM_SetPlayPosition: 61, // Pattern to play (uint16), row in pattern (uint8)
	FC_SetWaveform: 62, // Command type (uint8), waveform (uint8), sample pack (uint8)
	FC_SetPitch: 63, // Pitch (int8)
	FC_SetVibrato: 64, // Speed (uint8), depth (uint8), delay (uint8)
	FC_PitchSlide: 65, // Speed (uint8), time (uint8)
	FC_VolumeSlide: 66, // Speed (uint8), time (uint8)
} as const;

/** Creates events, with one function per constructor of upstream's Event class. */
export const Event = {
	StopScript: (): SynthEvent => event(EventType.StopScript),
	Jump: (target: number): SynthEvent => event(EventType.Jump, 0, target),
	JumpIfTrue: (target: number): SynthEvent => event(EventType.JumpIfTrue, 0, target),
	Delay: (ticks: number): SynthEvent => event(EventType.Delay, 0, ticks),
	SetStepSpeed: (speed: number, updateNow: boolean): SynthEvent => bytes(EventType.SetStepSpeed, speed, +updateNow),
	JumpMarker: (data: number): SynthEvent => event(EventType.JumpMarker, 0, data),
	SampleOffset: (offset: number): SynthEvent => event24Bit(EventType.SampleOffset, offset),
	SampleOffsetAdd: (offset: number): SynthEvent => event24Bit(EventType.SampleOffsetAdd, offset),
	SampleOffsetSub: (offset: number): SynthEvent => event24Bit(EventType.SampleOffsetSub, offset),
	SetLoopCounter: (count: number, force: boolean): SynthEvent => event(EventType.SetLoopCounter, +force, count),
	EvaluateLoopCounter: (target: number): SynthEvent => event(EventType.EvaluateLoopCounter, 0, target),
	NoteCut: (): SynthEvent => event(EventType.NoteCut),
	GTK_KeyOff: (target: number): SynthEvent => event(EventType.GTK_KeyOff, 0, target),
	GTK_SetVolume: (volume: number): SynthEvent => event(EventType.GTK_SetVolume, 0, volume),
	GTK_SetPitch: (pitch: number): SynthEvent => event(EventType.GTK_SetPitch, 0, pitch),
	GTK_SetPanning: (panning: number): SynthEvent => event(EventType.GTK_SetPanning, 0, panning),
	GTK_SetVolumeStep: (stepSize: number): SynthEvent => event(EventType.GTK_SetVolumeStep, 0, stepSize),
	GTK_SetPitchStep: (stepSize: number): SynthEvent => event(EventType.GTK_SetPitchStep, 0, stepSize),
	GTK_SetPanningStep: (stepSize: number): SynthEvent => event(EventType.GTK_SetPanningStep, 0, stepSize),
	GTK_SetSpeed: (speed: number): SynthEvent => event(EventType.GTK_SetSpeed, speed),
	GTK_EnableTremor: (enable: number): SynthEvent => event(EventType.GTK_EnableTremor, enable),
	GTK_SetTremorTime: (onTime: number, offTime: number): SynthEvent => bytes(EventType.GTK_SetTremorTime, onTime, offTime),
	GTK_EnableTremolo: (enable: number): SynthEvent => event(EventType.GTK_EnableTremolo, enable),
	GTK_EnableVibrato: (enable: number): SynthEvent => event(EventType.GTK_EnableVibrato, enable),
	GTK_SetVibratoParams: (width: number, speed: number): SynthEvent => bytes(EventType.GTK_SetVibratoParams, width, speed),
	Puma_SetWaveform: (waveform: number, step: number, count: number): SynthEvent => bytes(EventType.Puma_SetWaveform, waveform, step, count),
	Puma_VolumeRamp: (startVol: number, endVol: number, ticks: number): SynthEvent => bytes(EventType.Puma_VolumeRamp, startVol, endVol, ticks),
	Puma_StopVoice: (): SynthEvent => event(EventType.Puma_StopVoice),
	Puma_SetPitch: (pitchOffset: number, ticks: number): SynthEvent => bytes(EventType.Puma_SetPitch, pitchOffset, 0, ticks),
	Puma_PitchRamp: (startPitch: number, endPitch: number, ticks: number): SynthEvent => bytes(EventType.Puma_PitchRamp, startPitch, endPitch, ticks),
	Mupp_SetWaveform: (instr: number, waveform: number, volume: number): SynthEvent => bytes(EventType.Mupp_SetWaveform, instr, waveform, volume),
	MED_DefineArpeggio: (note: number, noteCount: number): SynthEvent => event(EventType.MED_DefineArpeggio, note, noteCount),
	MED_JumpScript: (scriptIndex: number, target: number): SynthEvent => event(EventType.MED_JumpScript, scriptIndex, target),
	MED_SetEnvelope: (envelope: number, loop: boolean, volumeEnv: boolean): SynthEvent => bytes(EventType.MED_SetEnvelope, envelope, +loop, +volumeEnv),
	MED_SetVolume: (volume: number): SynthEvent => event(EventType.MED_SetVolume, volume),
	MED_SetWaveform: (waveform: number): SynthEvent => event(EventType.MED_SetWaveform, waveform),
	MED_SetVibratoSpeed: (depth: number): SynthEvent => event(EventType.MED_SetVibratoSpeed, depth),
	MED_SetVibratoDepth: (depth: number): SynthEvent => event(EventType.MED_SetVibratoDepth, depth),
	MED_SetVolumeStep: (volumeStep: number): SynthEvent => event(EventType.MED_SetVolumeStep, 0, volumeStep),
	MED_SetPeriodStep: (periodStep: number): SynthEvent => event(EventType.MED_SetPeriodStep, 0, periodStep),
	MED_HoldDecay: (hold: number, decay: number): SynthEvent => event(EventType.MED_HoldDecay, hold, decay),
	FTM_SetCondition: (threshold: number, condition: number): SynthEvent => event(EventType.FTM_SetCondition, condition, threshold),
	FTM_SetInterrupt: (target: number, type: number): SynthEvent => event(EventType.FTM_SetInterrupt, type, target),
	FTM_PlaySample: (): SynthEvent => event(EventType.FTM_PlaySample),
	FTM_SetPitch: (pitch: number): SynthEvent => event(EventType.FTM_SetPitch, 0, pitch),
	FTM_AddPitch: (pitch: number): SynthEvent => event(EventType.FTM_AddPitch, 0, pitch),
	FTM_SetDetune: (detune: number): SynthEvent => event(EventType.FTM_SetDetune, 0, detune),
	FTM_AddDetune: (detune: number): SynthEvent => event(EventType.FTM_AddDetune, 0, detune),
	FTM_SetVolume: (volume: number): SynthEvent => event(EventType.FTM_SetVolume, volume),
	FTM_AddVolume: (volume: number): SynthEvent => event(EventType.FTM_AddVolume, 0, volume),
	FTM_SetSample: (sample: number): SynthEvent => event(EventType.FTM_SetSample, sample),
	FTM_SetSampleStart: (offset: number, type: number): SynthEvent => event(EventType.FTM_SetSampleStart, type, offset),
	FTM_SetOneshotLength: (length: number, type: number): SynthEvent => event(EventType.FTM_SetOneshotLength, type, length),
	FTM_SetRepeatLength: (length: number, type: number): SynthEvent => event(EventType.FTM_SetRepeatLength, type, length),
	FTM_CloneTrack: (track: number, properties: number): SynthEvent => bytes(EventType.FTM_CloneTrack, track, properties),
	FTM_StartLFO: (lfo: number, targetWaveform: number): SynthEvent => bytes(EventType.FTM_StartLFO, lfo, targetWaveform, 0),
	FTM_LFOAddSub: (lfoAddSub: number, speed: number, depth: number): SynthEvent => bytes(EventType.FTM_LFOAddSub, lfoAddSub, speed, depth),
	FTM_SetWorkTrack: (track: number, relative: boolean): SynthEvent => bytes(EventType.FTM_SetWorkTrack, track, +relative, 0),
	FTM_SetGlobalVolume: (globalVolume: number): SynthEvent => event(EventType.FTM_SetGlobalVolume, 0, globalVolume),
	FTM_SetTempo: (tempo: number): SynthEvent => event(EventType.FTM_SetTempo, 0, tempo),
	FTM_SetSpeed: (speed: number): SynthEvent => event(EventType.FTM_SetSpeed, 0, speed),
	FTM_SetPlayPosition: (pattern: number, row: number): SynthEvent => event(EventType.FTM_SetPlayPosition, row, pattern),
	FC_SetWaveform: (command: number, waveform: number, samplePack: number): SynthEvent => bytes(EventType.FC_SetWaveform, command, waveform, samplePack),
	FC_SetPitch: (pitch: number): SynthEvent => event(EventType.FC_SetPitch, pitch),
	FC_SetVibrato: (speed: number, depth: number, delay: number): SynthEvent => bytes(EventType.FC_SetVibrato, speed, depth, delay),
	FC_PitchSlide: (speed: number, time: number): SynthEvent => bytes(EventType.FC_PitchSlide, speed, time),
	FC_VolumeSlide: (speed: number, time: number): SynthEvent => bytes(EventType.FC_VolumeSlide, speed, time),
} as const;

const isJumpEvent = (type: number): boolean =>
	type === EventType.Jump || type === EventType.JumpIfTrue || type === EventType.EvaluateLoopCounter
	|| type === EventType.GTK_KeyOff || type === EventType.MED_HoldDecay || type === EventType.FTM_SetInterrupt;

/**
 * Replaces the target of a jump, which is an offset in the file, by the index of the first event at or after it.
 * `offsetToIndex` is sorted by offset. Other events are not changed.
 */
export function fixupJumpTarget(e: SynthEvent, offsetToIndex: readonly (readonly [offset: number, index: number])[]): void {
	if(!isJumpEvent(e.type)) return;
	let lo = 0, hi = offsetToIndex.length;
	while(lo < hi) {
		const mid = (lo + hi) >> 1;
		if(offsetToIndex[mid][0] < e.u16) lo = mid + 1;
		else hi = mid;
	}
	e.u16 = lo < offsetToIndex.length ? offsetToIndex[lo][1] & 0xFFFF : 0xFFFF;
}

const STOP_ROW = 0xFFFF;

/** Limits the length of scripts so that all events can be addressed. */
export function sanitizeScripts(scripts: SynthEvent[][]): void {
	for(const script of scripts) if(script.length >= STOP_ROW) script.length = STOP_ROW - 1;
}

const INT32_MAX = 0x7FFFFFFF;

// Bits of State.flags
const JumpConditionSet = 1 << 0;
const GTKTremorEnabled = 1 << 1;
const GTKTremorMute = 1 << 2;
const GTKTremoloEnabled = 1 << 3;
const GTKVibratoEnabled = 1 << 4;
const FCVibratoDelaySet = 1 << 5;
const FCVibratoStep = 1 << 6;
const FCPitchBendStep = 1 << 7;
const FCVolumeBendStep = 1 << 8;

// Values of AutoSlide in channel.ts, which cannot be imported here because it depends on this file
const AUTOSLIDE_TONEPORTA_DURATION = 1;
const AUTOSLIDE_VOLUMEDOWN_DURATION = 11;

const STATE_LAYOUT = {
	u32: ['ftmSampleStart'],
	u16: [
		'flags', 'currentRow', 'nextRow', 'ticksRemain', 'volumeFactor', 'panning', 'loopCount', 'gtkKeyOffOffset', 'gtkPitch',
		'medVibratoPos', 'medArpOffset', 'medDecay', 'ftmVolumeChangeJump', 'ftmPitchChangeJump', 'ftmSampleChangeJump',
		'ftmReleaseJump', 'ftmVolumeDownJump', 'ftmPortamentoJump',
	],
	i16: [
		'volumeAdd', 'linearPitchFactor', 'periodFreqSlide', 'periodAdd', 'gtkVolumeStep', 'gtkPitchStep', 'gtkPanningStep',
		'medVolumeStep', 'medPeriodStep', 'ftmDetune', 'fcVibratoValue',
	],
	u8: [
		'stepSpeed', 'stepsRemain', 'gtkSpeed', 'gtkSpeedRemain', 'gtkTremorOnTime', 'gtkTremorOffTime', 'gtkTremorPos',
		'gtkVibratoWidth', 'gtkVibratoSpeed', 'gtkVibratoPos', 'pumaStartWaveform', 'pumaEndWaveform', 'pumaWaveform',
		'medVibratoEnvelope', 'medVibratoSpeed', 'medVibratoDepth', 'medArpPos', 'medHold', 'medVolumeEnv', 'medVolumeEnvPos',
		'ftmWorkTrack', 'fcVibratoDelay', 'fcVibratoSpeed', 'fcVibratoDepth', 'fcVolumeBendRemain', 'fcPitchBendRemain',
	],
	i8: ['pumaWaveformStep', 'medVibratoValue', 'fcPitch', 'fcVolumeBendSpeed', 'fcPitchBendSpeed'],
} as const;

// Members of the four LFOs of a state
const NUM_LFOS = 4;
const LFO_SIZE = 4;
const LFO_TARGET = 0;
const LFO_SPEED = 1;
const LFO_DEPTH = 2;
const LFO_POSITION = 3;

/** Execution state of one script. */
class State {
	readonly store = new FieldStore(STATE_SIZE + NUM_LFOS * LFO_SIZE);
	readonly lfo = this.store.raw.subarray(STATE_SIZE);

	constructor() { this.Reset(); }
	Reset(): void {
		this.store.raw.fill(0);
		this.currentRow = STOP_ROW;
		this.stepSpeed = 1;
		this.volumeFactor = 16384;
		this.volumeAdd = -32768;
		this.panning = 2048;
		this.gtkKeyOffOffset = STOP_ROW;
		this.gtkPitch = 4096;
		this.gtkSpeed = this.gtkSpeedRemain = 1;
		this.gtkTremorOnTime = this.gtkTremorOffTime = 3;
		this.medVibratoEnvelope = this.medHold = this.medVolumeEnv = 0xFF;
		this.medArpOffset = this.medDecay = STOP_ROW;
		this.ftmDetune = 1;
		this.ftmVolumeChangeJump = this.ftmPitchChangeJump = this.ftmSampleChangeJump = STOP_ROW;
		this.ftmReleaseJump = this.ftmVolumeDownJump = this.ftmPortamentoJump = STOP_ROW;
	}

	private setFlag(flag: number, on: boolean): void { this.flags = on ? this.flags | flag : this.flags & ~flag; }

	FTMRealChannel(channel: number, snd: SynthEngine): number {
		return this.ftmWorkTrack ? (this.ftmWorkTrack - 1) % snd.GetNumChannels() : channel;
	}

	JumpToPosition(events: readonly SynthEvent[], position: number): void {
		const pos = events.findIndex(e => e.type === EventType.JumpMarker && e.u16 >= position);
		if(pos < 0) return;
		this.nextRow = pos;
		this.ticksRemain = 0;
	}

	private jumpTo(row: number): void {
		this.nextRow = row;
		this.ticksRemain = 0;
		this.stepsRemain = 0;
	}

	private HandleFTMInterrupts(chn: ModChannel): void {
		const m = chn.rowCommand;
		if(this.ftmPitchChangeJump !== STOP_ROW && isNote(m.note)) {
			this.jumpTo(this.ftmPitchChangeJump);
			this.ftmPitchChangeJump = STOP_ROW;
		}
		if(this.ftmVolumeChangeJump !== STOP_ROW && m.command === D.CMD_CHANNELVOLUME) {
			this.jumpTo(this.ftmVolumeChangeJump);
			this.ftmVolumeChangeJump = STOP_ROW;
		}
		if(this.ftmSampleChangeJump !== STOP_ROW && m.instr !== 0) {
			this.jumpTo(this.ftmSampleChangeJump);
			this.ftmSampleChangeJump = STOP_ROW;
		}
		if(this.ftmReleaseJump !== STOP_ROW && m.note === D.NOTE_KEYOFF) {
			this.jumpTo(this.ftmReleaseJump);
			this.ftmReleaseJump = STOP_ROW;
		}
		if(this.ftmVolumeDownJump !== STOP_ROW && m.command === D.CMD_VOLUMEDOWN_DURATION) {
			this.jumpTo(this.ftmVolumeDownJump);
			this.ftmVolumeDownJump = STOP_ROW;
		}
		if(this.ftmPortamentoJump !== STOP_ROW && m.command === D.CMD_TONEPORTA_DURATION) {
			this.jumpTo(this.ftmPortamentoJump);
			this.ftmPortamentoJump = STOP_ROW;
		}
	}

	NextTick(events: readonly SynthEvent[], playState: PlayState, channel: number, snd: SynthEngine, states: SynthStates): void {
		if(!events.length) return;
		const origChannel = channel;
		channel = this.FTMRealChannel(channel, snd);
		let chn = playState.Chn[channel];

		if(this.gtkKeyOffOffset !== STOP_ROW && chn.dwFlags & D.CHN_KEYOFF) {
			this.nextRow = this.gtkKeyOffOffset;
			this.ticksRemain = 0;
			this.gtkKeyOffOffset = STOP_ROW;
		}
		if(this.pumaWaveformStep) {
			this.pumaWaveform = clamp(this.pumaWaveform + this.pumaWaveformStep, this.pumaStartWaveform, this.pumaEndWaveform);
			if(this.pumaWaveform <= this.pumaStartWaveform || this.pumaWaveform >= this.pumaEndWaveform) this.pumaWaveformStep = -this.pumaWaveformStep;
			channelSetSample(chn, snd, this.pumaWaveform);
		}
		if(this.medHold !== 0xFF) {
			// Becomes 0xFF at the end, which turns this off
			if(!this.medHold) this.nextRow = this.medDecay;
			this.medHold--;
		}
		this.HandleFTMInterrupts(chn);

		if(!this.HandleFCVolumeBend(false) && this.stepSpeed) {
			const stepDone = this.stepsRemain === 0;
			this.stepsRemain--;
			if(stepDone) {
				// MED executes this before a potential SPD command may change the step speed on this very row
				this.stepsRemain = this.stepSpeed - 1;
				if(this.medVolumeStep) this.volumeFactor = clamp(this.volumeFactor + this.medVolumeStep, 0, 16384);
				if(this.medPeriodStep) this.periodAdd = clamp(this.periodAdd - this.medPeriodStep, -32768, 32767);
				if(this.medVolumeEnv !== 0xFF && chn.pModInstrument) {
					const value = medEnvelopeFromSample(chn.pModInstrument, snd, this.medVolumeEnv & 0x7F, this.medVolumeEnvPos);
					this.volumeFactor = clamp((value + 128) * 64, 0, 16384);
					if(this.medVolumeEnvPos < 127) this.medVolumeEnvPos++;
					else if(this.medVolumeEnv & 0x80) this.medVolumeEnvPos = 0;
				}

				if(this.ticksRemain) {
					if(this.currentRow < events.length) this.EvaluateRunningEvent(events[this.currentRow]);
					this.ticksRemain--;
				} else {
					const end = Math.min(events.length, STOP_ROW);
					let jumpCount = 0;
					while(!this.ticksRemain) {
						this.currentRow = this.nextRow;
						if(this.currentRow >= end) break;
						this.nextRow++;
						const e = events[this.currentRow];
						if(this.EvaluateEvent(e, playState, channel, snd, states)) break;
						// This smells like an infinite loop
						if(isJumpEvent(e.type) && jumpCount++ > 10) break;
						channel = this.FTMRealChannel(origChannel, snd);
						chn = playState.Chn[channel];
					}
				}
			}
		}

		// MED
		const arpOffset = this.medArpOffset;
		if(arpOffset < events.length && this.medArpPos < events.length - arpOffset && events[arpOffset].u16) {
			this.linearPitchFactor = 16 * events[arpOffset + this.medArpPos].u8;
			this.medArpPos = (this.medArpPos + 1) % events[arpOffset].u16;
		}
		if(this.medVibratoDepth) {
			const offset = this.medVibratoPos >> 4;
			if(this.medVibratoEnvelope === 0xFF) this.medVibratoValue = ModSinusTable[(offset * 2) & 63];
			else if(chn.pModInstrument) this.medVibratoValue = medEnvelopeFromSample(chn.pModInstrument, snd, this.medVibratoEnvelope, offset);
			this.medVibratoPos = (this.medVibratoPos + this.medVibratoSpeed) % (32 * 16);
		}

		// Graoumf Tracker
		if(this.currentRow < events.length && this.gtkSpeed) {
			this.gtkSpeedRemain--;
			if(!this.gtkSpeedRemain) {
				this.gtkSpeedRemain = this.gtkSpeed;
				if(this.gtkVolumeStep) this.volumeFactor = clamp(this.volumeFactor + this.gtkVolumeStep, 0, 16384);
				if(this.gtkPanningStep) this.panning = clamp(this.panning + this.gtkPanningStep, 0, 4096);
				if(this.gtkPitchStep) {
					this.gtkPitch = clamp(this.gtkPitch + this.gtkPitchStep, 0, 32768);
					this.linearPitchFactor = translateGT2Pitch(this.gtkPitch);
				}
			}
		}
		if(this.flags & GTKTremorEnabled) {
			if(this.gtkTremorPos >= this.gtkTremorOnTime + this.gtkTremorOffTime) this.gtkTremorPos = 0;
			this.setFlag(GTKTremorMute, this.gtkTremorPos >= this.gtkTremorOnTime);
			this.gtkTremorPos++;
		}
		if(this.flags & GTKTremoloEnabled) {
			this.volumeAdd = idiv(ModSinusTable[(this.gtkVibratoPos >> 2) & 63] * this.gtkVibratoWidth, 2);
			this.gtkVibratoPos += this.gtkVibratoSpeed;
		}
		if(this.flags & GTKVibratoEnabled) {
			this.periodFreqSlide = idiv(-ModSinusTable[(this.gtkVibratoPos >> 2) & 63] * this.gtkVibratoWidth, 96);
			this.gtkVibratoPos += this.gtkVibratoSpeed;
		}

		this.ProcessFTMLFOs();

		// Future Composer
		if(this.flags & FCVibratoDelaySet && this.fcVibratoDelay > 0) {
			this.fcVibratoDelay--;
		} else if(this.fcVibratoDepth) {
			if(this.flags & FCVibratoStep) {
				const delta = this.fcVibratoDepth * 2;
				this.fcVibratoValue += this.fcVibratoSpeed;
				if(this.fcVibratoValue > delta) {
					this.fcVibratoValue = delta;
					this.flags ^= FCVibratoStep;
				}
			} else {
				this.fcVibratoValue -= this.fcVibratoSpeed;
				if(this.fcVibratoValue < 0) {
					this.fcVibratoValue = 0;
					this.flags ^= FCVibratoStep;
				}
			}
		}
		if(this.fcPitchBendRemain) {
			this.flags ^= FCPitchBendStep;
			if(this.flags & FCPitchBendStep) {
				this.fcPitchBendRemain--;
				this.periodAdd -= this.fcPitchBendSpeed * 4;
			}
		}
	}

	private ProcessFTMLFOs(): void {
		const { lfo } = this;
		for(let i = 0; i < NUM_LFOS * LFO_SIZE; i += LFO_SIZE) {
			if(!lfo[i + LFO_SPEED] && !lfo[i + LFO_DEPTH]) continue;
			const target = lfo[i + LFO_TARGET];
			const lutPos = idiv(lfo[i + LFO_POSITION] * 256 + 96, 192) & 0xFF;
			let value = 0;
			switch(target & 0x07) {
			case 0: value = ITSinusTable[lutPos]; break;
			case 1: value = lutPos < 128 ? 64 : -64; break;
			case 2: value = 64 - Math.abs(((lutPos + 64) % 256) - 128); break;
			case 3: value = 64 - (lutPos >> 1); break;
			case 4: value = (lutPos >> 1) - 64; break;
			}
			const type = target >> 4;
			if(type < 0xA) value += 64;
			// -8192...+8192 or 0...16384 for LFO targets
			value *= lfo[i + LFO_DEPTH];

			if(type >= 1 && type <= 4) lfo[(type - 1) * LFO_SIZE + LFO_SPEED] = idiv(value, 64);
			else if(type >= 5 && type <= 8) lfo[(type - 5) * LFO_SIZE + LFO_DEPTH] = idiv(value, 64);
			else if(type === 0xA) this.volumeAdd = clamp(value * 4, -32768, 32767);
			else if(type === 0xF) this.periodFreqSlide = idiv(value, 8);

			let newPos = lfo[i + LFO_POSITION] + lfo[i + LFO_SPEED];
			if(newPos >= 192) {
				newPos -= 192;
				if(target & 0x08) {
					lfo[i + LFO_SPEED] = 0;
					newPos = 191;
				}
			}
			lfo[i + LFO_POSITION] = newPos;
		}
	}

	/** Returns the new period. */
	ApplyChannelState(chn: ModChannel, period: number, snd: SynthEngine): number {
		if(this.volumeFactor !== 16384) chn.nRealVolume = muldivr(chn.nRealVolume, this.volumeFactor, 16384);
		if(this.volumeAdd !== -32768) chn.nRealVolume = clamp(chn.nRealVolume + this.volumeAdd, 0, 16384);
		if(this.flags & GTKTremorEnabled && this.flags & GTKTremorMute) chn.nRealVolume = 0;
		if(this.panning !== 2048) {
			chn.nRealPan += idiv((this.panning - 2048) * (chn.nRealPan >= 128 ? 256 - chn.nRealPan : chn.nRealPan), 2048);
		}

		const periodsAreFrequencies = snd.PeriodsAreFrequencies();
		if(this.linearPitchFactor !== 0) period = applyLinearPitchSlide(period, this.linearPitchFactor, periodsAreFrequencies);
		if(this.periodFreqSlide !== 0) period = snd.DoFreqSlide(chn, period, this.periodFreqSlide);
		period += periodsAreFrequencies ? -this.periodAdd : this.periodAdd;
		if(this.medVibratoDepth) period += idiv(this.medVibratoValue * this.medVibratoDepth, 64);

		let vibratoFC = this.fcVibratoValue - this.fcVibratoDepth;
		const doVibratoFC = vibratoFC !== 0 && this.fcVibratoDelay < 1;
		const { fcPitch } = this;
		if(fcPitch || doVibratoFC) {
			const fcNote = (fcPitch >= 0 ? fcPitch + chn.nLastNote - D.NOTE_MIN : fcPitch) & 0x7F;
			if(fcPitch && isNote(chn.nLastNote)) {
				const { NoteMap } = chn.pModInstrument!;
				period += snd.GetPeriodFromNote(NoteMap[fcNote], chn.nFineTune, chn.nC5Speed)
					- snd.GetPeriodFromNote(NoteMap[chn.nLastNote - D.NOTE_MIN], chn.nFineTune, chn.nC5Speed);
			}
			if(doVibratoFC) {
				for(let note = fcNote * 2 + 160; note < 256; note += 24) vibratoFC = toInt16(vibratoFC * 2);
				period += vibratoFC * 4;
			}
		}

		// Very high frequencies wrap around and become negative
		period |= 0;
		if((this.linearPitchFactor || this.periodFreqSlide || this.periodAdd) && !periodsAreFrequencies) {
			if(period < snd.m_nMinPeriod) period = snd.m_nMinPeriod;
			else if(period > snd.m_nMaxPeriod && snd.m_playBehaviour[D.kApplyUpperPeriodLimit]) period = snd.m_nMaxPeriod;
		}
		if(period < 1) period = 1;
		if(this.ftmDetune !== 1) chn.microTuning = this.ftmDetune;
		return period;
	}

	/** Executes an event. Returns true if this is the last one of the current tick. */
	EvaluateEvent(e: SynthEvent, playState: PlayState, channel: number, snd: SynthEngine, states: SynthStates): boolean {
		const chn = playState.Chn[channel];
		switch(e.type) {
		case EventType.StopScript:
			this.nextRow = STOP_ROW;
			return true;
		case EventType.Jump:
			this.nextRow = e.u16;
			return false;
		case EventType.JumpIfTrue:
			if(this.flags & JumpConditionSet) this.nextRow = e.u16;
			return false;
		case EventType.Delay:
			this.ticksRemain = e.u16;
			return true;
		case EventType.SetStepSpeed:
			this.stepSpeed = e.u8;
			if(eventByte1(e)) this.stepsRemain = this.stepSpeed - 1;
			return false;
		case EventType.JumpMarker:
			return false;
		case EventType.SampleOffset:
		case EventType.SampleOffsetAdd:
		case EventType.SampleOffsetSub: {
			let pos = eventValue24Bit(e);
			const current = Number(chn.position >> 32n);
			if(e.type === EventType.SampleOffsetAdd) pos += current;
			else if(e.type === EventType.SampleOffsetSub) pos = current - pos;
			else pos += this.ftmSampleStart;
			chn.setPos(Math.min(chn.nLength, clamp(pos, 0, 0xFFFFFFFF)));
			return false;
		}
		case EventType.SetLoopCounter:
			if(!this.loopCount || e.u8) this.loopCount = 1 + Math.min(e.u16, 0xFFFE);
			return false;
		case EventType.EvaluateLoopCounter:
			if(this.loopCount > 1) this.nextRow = e.u16;
			if(this.loopCount) this.loopCount--;
			return false;
		case EventType.NoteCut:
			chn.nFadeOutVol = 0;
			chn.dwFlags |= D.CHN_NOTEFADE;
			return false;

		case EventType.GTK_KeyOff:
			this.gtkKeyOffOffset = e.u16;
			return false;
		case EventType.GTK_SetVolume:
			this.volumeFactor = e.u16;
			chn.dwFlags |= D.CHN_FASTVOLRAMP;
			return false;
		case EventType.GTK_SetPitch:
			this.gtkPitch = e.u16;
			this.linearPitchFactor = translateGT2Pitch(e.u16);
			this.periodAdd = 0;
			return false;
		case EventType.GTK_SetPanning:
			this.panning = e.u16;
			return false;
		case EventType.GTK_SetVolumeStep:
			this.gtkVolumeStep = e.u16;
			return false;
		case EventType.GTK_SetPitchStep:
			this.gtkPitchStep = e.u16;
			return false;
		case EventType.GTK_SetPanningStep:
			this.gtkPanningStep = e.u16;
			return false;
		case EventType.GTK_SetSpeed:
			this.gtkSpeed = this.gtkSpeedRemain = e.u8;
			return false;
		case EventType.GTK_EnableTremor:
			this.setFlag(GTKTremorEnabled, e.u8 !== 0);
			return false;
		case EventType.GTK_SetTremorTime:
			if(e.u8) this.gtkTremorOnTime = e.u8;
			if(eventByte1(e)) this.gtkTremorOffTime = eventByte1(e);
			this.gtkTremorPos = 0;
			return false;
		case EventType.GTK_EnableTremolo:
			this.setFlag(GTKTremoloEnabled, e.u8 !== 0);
			this.gtkVibratoPos = 0;
			if(!this.gtkVibratoWidth) this.gtkVibratoWidth = 8;
			if(!this.gtkVibratoSpeed) this.gtkVibratoSpeed = 16;
			return false;
		case EventType.GTK_EnableVibrato:
			this.setFlag(GTKVibratoEnabled, e.u8 !== 0);
			this.periodFreqSlide = 0;
			this.gtkVibratoPos = 0;
			if(!this.gtkVibratoWidth) this.gtkVibratoWidth = 3;
			if(!this.gtkVibratoSpeed) this.gtkVibratoSpeed = 8;
			return false;
		case EventType.GTK_SetVibratoParams:
			if(e.u8) this.gtkVibratoWidth = e.u8;
			if(eventByte1(e)) this.gtkVibratoSpeed = eventByte1(e);
			return false;

		case EventType.Puma_SetWaveform:
			this.pumaWaveform = this.pumaStartWaveform = e.u8 + 1;
			if(e.u8 < 10) {
				this.pumaWaveformStep = 0;
			} else {
				this.pumaWaveformStep = eventByte1(e);
				this.pumaEndWaveform = eventByte2(e) + this.pumaStartWaveform;
			}
			channelSetSample(chn, snd, this.pumaWaveform);
			return false;
		case EventType.Puma_VolumeRamp:
			this.ticksRemain = eventByte2(e);
			this.volumeAdd = e.u8 * 256 - 16384;
			chn.dwFlags |= D.CHN_FASTVOLRAMP;
			return true;
		case EventType.Puma_StopVoice:
			chn.Stop();
			this.nextRow = STOP_ROW;
			return true;
		case EventType.Puma_SetPitch:
			this.linearPitchFactor = eventI8(e) * 8;
			this.periodAdd = 0;
			this.ticksRemain = Math.max(eventByte2(e), 1) - 1;
			return true;
		case EventType.Puma_PitchRamp:
			this.linearPitchFactor = 0;
			this.periodAdd = eventI8(e) * 4;
			this.ticksRemain = Math.max(eventByte2(e), 1) - 1;
			return true;

		case EventType.Mupp_SetWaveform:
			channelSetSample(chn, snd, 32 + e.u8 * 28 + eventByte1(e));
			this.volumeFactor = Math.min(eventByte2(e) & 0x7F, 64) * 256;
			chn.dwFlags |= D.CHN_FASTVOLRAMP;
			return true;

		case EventType.MED_DefineArpeggio:
			if(!e.u16) return false;
			this.nextRow = this.currentRow + e.u16;
			this.medArpOffset = this.currentRow;
			this.medArpPos = 0;
			return true;
		case EventType.MED_JumpScript: {
			const state = chn.synthState.states[e.u8], script = chn.pModInstrument?.synthScripts[e.u8];
			if(state && script) {
				state.JumpToPosition(script, e.u16);
				state.stepsRemain = 0;
			}
			return false;
		}
		case EventType.MED_SetEnvelope:
			if(eventByte2(e)) this.medVolumeEnv = (e.u8 & 0x3F) | (eventByte1(e) ? 0x80 : 0x00);
			else this.medVibratoEnvelope = e.u8;
			this.medVolumeEnvPos = 0;
			return false;
		case EventType.MED_SetVolume:
			this.volumeFactor = e.u8 * 256;
			chn.dwFlags |= D.CHN_FASTVOLRAMP;
			return true;
		case EventType.MED_SetWaveform:
			if(chn.pModInstrument) channelSetSample(chn, snd, chn.pModInstrument.Keyboard[D.NOTE_MIDDLEC - D.NOTE_MIN] + e.u8);
			return true;
		case EventType.MED_SetVibratoSpeed:
			this.medVibratoSpeed = e.u8;
			return false;
		case EventType.MED_SetVibratoDepth:
			this.medVibratoDepth = e.u8;
			return false;
		case EventType.MED_SetVolumeStep:
			this.medVolumeStep = eventI16(e) * 256;
			return false;
		case EventType.MED_SetPeriodStep:
			this.medPeriodStep = eventI16(e) * 4;
			return false;
		case EventType.MED_HoldDecay:
			this.medHold = e.u8;
			this.medDecay = e.u16;
			return false;

		case EventType.FTM_SetCondition: {
			const isPitch = e.u8 < 3;
			const threshold = isPitch ? INT32_MAX - translateFTMPitch(e.u16, chn, snd) : e.u16;
			const compare = isPitch ? INT32_MAX - chn.nPeriod : chn.nGlobalVol;
			switch(e.u8 % 3) {
			case 0: this.setFlag(JumpConditionSet, compare === threshold); break;
			case 1: this.setFlag(JumpConditionSet, compare < threshold); break;
			case 2: this.setFlag(JumpConditionSet, compare > threshold); break;
			}
			return false;
		}
		case EventType.FTM_SetInterrupt:
			if(e.u8 & 0x01) this.ftmPitchChangeJump = e.u16;
			if(e.u8 & 0x02) this.ftmVolumeChangeJump = e.u16;
			if(e.u8 & 0x04) this.ftmSampleChangeJump = e.u16;
			if(e.u8 & 0x08) this.ftmReleaseJump = e.u16;
			if(e.u8 & 0x10) this.ftmPortamentoJump = e.u16;
			if(e.u8 & 0x20) this.ftmVolumeDownJump = e.u16;
			return false;
		case EventType.FTM_PlaySample: {
			if(chn.nNewIns > 0 && chn.nNewIns <= snd.m_nSamples) chn.pModSample = snd.Samples[chn.nNewIns];
			const sample = chn.pModSample;
			if(sample) {
				chn.nVolume = sample.nVolume;
				chn.UpdateInstrumentVolume(sample, null);
				chn.nC5Speed = sample.nC5Speed;
				chn.dwFlags = (chn.dwFlags & (D.CHN_CHANNELFLAGS ^ D.CHN_NOTEFADE)) | sample.uFlags;
				chn.nLength = sample.uFlags & D.CHN_LOOP ? sample.nLoopEnd : sample.nLength;
				chn.nLoopStart = sample.nLoopStart;
				chn.nLoopEnd = sample.nLoopEnd;
			}
			chn.setPos(0);
			return false;
		}
		case EventType.FTM_SetPitch:
			chn.nPeriod = translateFTMPitch((e.u16 * 2) & 0xFFFF, chn, snd);
			return false;
		case EventType.FTM_SetDetune: {
			// Detune always applies to the first channel of a channel pair (and only if the other channel is playing a sample)
			const state = states.states[channel & ~1];
			if(state) state.ftmDetune = e.u16 * -8;
			return false;
		}
		case EventType.FTM_AddDetune: {
			const state = states.states[channel & ~1];
			if(state) state.ftmDetune -= eventI16(e) * 8;
			return false;
		}
		case EventType.FTM_AddPitch: {
			const amount = eventI16(e);
			if(!amount) return false;
			chn.nPeriod = snd.DoFreqSlide(chn, chn.nPeriod, amount * 8);
			const limit = translateFTMPitch(amount < 0 ? 0 : 0x21E, chn, snd);
			chn.nPeriod = (amount > 0) === snd.PeriodsAreFrequencies() ? Math.min(chn.nPeriod, limit) : Math.max(chn.nPeriod, limit);
			return false;
		}
		case EventType.FTM_SetVolume:
			chn.nGlobalVol = Math.min(e.u8, 64);
			chn.dwFlags |= D.CHN_FASTVOLRAMP;
			return false;
		case EventType.FTM_AddVolume:
			chn.nGlobalVol = clamp(chn.nGlobalVol + eventI16(e), 0, 64);
			return false;
		case EventType.FTM_SetSample:
			chn.swapSampleIndex = e.u8 + 1;
			return false;
		case EventType.FTM_SetSampleStart:
			// Documentation says this should be in words, but it really appears to work with bytes.
			// The relative variants appear to be completely broken.
			if(e.u8 === 1) this.ftmSampleStart = Math.min(this.ftmSampleStart + e.u16, 0xFFFFFFFF);
			else if(e.u8 === 2) this.ftmSampleStart = Math.max(this.ftmSampleStart - e.u16, 0);
			else this.ftmSampleStart = e.u16 * 2;
			return false;
		case EventType.FTM_SetOneshotLength:
			if(chn.pModSample) {
				const loopLength = chn.nLoopEnd - chn.nLoopStart;
				let loopStart = e.u16 * 2;
				if(e.u8 === 1) loopStart += chn.nLoopStart;
				else if(e.u8 === 2) loopStart = chn.nLoopStart - loopStart;
				chn.nLoopStart = clamp(loopStart, 0, chn.pModSample.nLength);
				setLoopEnd(chn, Math.min((chn.nLoopStart + loopLength) >>> 0, chn.pModSample.nLength));
			}
			return false;
		case EventType.FTM_SetRepeatLength:
			if(chn.pModSample) {
				let loopEnd: number;
				// Negative values wrap around in upstream
				if(e.u8 === 1) loopEnd = chn.nLoopEnd + e.u16 * 2;
				else if(e.u8 === 2) loopEnd = (chn.nLoopEnd - e.u16 * 2) >>> 0;
				else loopEnd = chn.nLoopStart + e.u16 * 2;
				setLoopEnd(chn, clamp(loopEnd, chn.nLoopStart, chn.pModSample.nLength));
			}
			return false;
		case EventType.FTM_CloneTrack:
			if(e.u8 < snd.GetNumChannels()) cloneTrack(chn, playState.Chn[e.u8], eventByte1(e));
			return false;
		case EventType.FTM_StartLFO: {
			const i = (e.u8 & 3) * LFO_SIZE;
			this.lfo[i + LFO_TARGET] = eventByte1(e);
			this.lfo[i + LFO_SPEED] = this.lfo[i + LFO_DEPTH] = this.lfo[i + LFO_POSITION] = 0;
			return false;
		}
		case EventType.FTM_LFOAddSub: {
			const i = (e.u8 & 3) * LFO_SIZE, factor = e.u8 & 4 ? -1 : 1;
			this.lfo[i + LFO_SPEED] = clamp(this.lfo[i + LFO_SPEED] + eventByte1(e) * factor, 0, 0xBF);
			this.lfo[i + LFO_DEPTH] = clamp(this.lfo[i + LFO_DEPTH] + eventByte2(e) * factor, 0, 0x7F);
			return false;
		}
		case EventType.FTM_SetWorkTrack: {
			const isRelative = eventByte1(e) !== 0;
			if(e.u8 === 0xFF) {
				this.ftmWorkTrack = 0;
			} else if(isRelative && e.u8) {
				if(!this.ftmWorkTrack) this.ftmWorkTrack = channel + 1;
				this.ftmWorkTrack = (this.ftmWorkTrack - 1 + e.u8) % snd.GetNumChannels() + 1;
			} else if(!isRelative) {
				this.ftmWorkTrack = e.u8 + 1;
			}
			return false;
		}
		case EventType.FTM_SetGlobalVolume:
			playState.m_nGlobalVolume = e.u16;
			return false;
		case EventType.FTM_SetTempo:
			playState.m_nMusicTempo = saturateRoundUint32((1777517.482 / clamp(e.u16, 0x1000, 0x4FFF)) * D.TEMPO_FRACT);
			return false;
		case EventType.FTM_SetSpeed:
			playState.m_nMusicSpeed = e.u16 || 0xFFFF;
			return false;
		case EventType.FTM_SetPlayPosition: {
			const playPos = snd.Order.findOrder(e.u16, e.u16);
			if(playPos !== D.ORDERINDEX_INVALID) {
				playState.m_nNextOrder = playPos;
				playState.m_nNextRow = e.u8;
			}
			return false;
		}

		case EventType.FC_SetWaveform: {
			let waveform = eventByte1(e) + 1;
			if(e.u8 === 0xE9) waveform += eventByte2(e) * 10 + 90;
			channelSetSample(chn, snd, waveform & 0xFF, e.u8 === 0xE4);
			return false;
		}
		case EventType.FC_SetPitch:
			this.fcPitch = e.u8;
			return true;
		case EventType.FC_SetVibrato:
			this.fcVibratoSpeed = e.u8;
			this.fcVibratoDepth = eventByte1(e);
			if(!(this.flags & FCVibratoDelaySet)) {
				this.flags |= FCVibratoDelaySet;
				this.fcVibratoDelay = eventByte2(e);
				this.fcVibratoValue = this.fcVibratoDepth;
			}
			return false;
		case EventType.FC_PitchSlide:
			this.fcPitchBendSpeed = e.u8;
			this.fcPitchBendRemain = eventByte1(e);
			return false;
		case EventType.FC_VolumeSlide:
			this.fcVolumeBendSpeed = e.u8;
			this.fcVolumeBendRemain = eventByte1(e);
			this.HandleFCVolumeBend(true);
			return true;
		}
		return false;
	}

	/** Updates the result of an event that takes several ticks. */
	private EvaluateRunningEvent(e: SynthEvent): void {
		const ticks = eventByte2(e);
		if(!ticks) return;
		if(e.type === EventType.Puma_VolumeRamp) {
			const end = eventByte1(e);
			this.volumeAdd = (end + muldivr(e.u8 - end, this.ticksRemain, ticks)) * 256 - 16384;
		} else if(e.type === EventType.Puma_PitchRamp) {
			const end = toInt8(eventByte1(e));
			this.periodAdd = (end + muldivr(eventI8(e) - end, this.ticksRemain, ticks)) * 4;
		}
	}

	private HandleFCVolumeBend(forceRun: boolean): boolean {
		if(!this.fcVolumeBendRemain && !forceRun) return false;
		this.flags ^= FCVolumeBendStep;
		if(this.flags & FCVolumeBendStep) {
			this.fcVolumeBendRemain--;
			const target = this.volumeFactor + this.fcVolumeBendSpeed * 256;
			if(target < 0 || target >= 32768) this.fcVolumeBendRemain = 0;
			this.volumeFactor = clamp(target, 0, 16384);
		}
		return true;
	}
}
interface State extends Fields<typeof STATE_LAYOUT> {}
const STATE_SIZE = defineFields(State.prototype, STATE_LAYOUT);

function applyLinearPitchSlide(target: number, totalAmount: number, periodsAreFrequencies: boolean): number {
	const table = periodsAreFrequencies !== totalAmount < 0 ? LinearSlideUpTable : LinearSlideDownTable;
	let value = Math.abs(totalAmount);
	while(value > 0) {
		const amount = Math.min(value, table.length - 1);
		target = Math.min(muldivr(target, table[amount], 65536), INT32_MAX);
		value -= amount;
	}
	return target;
}

/** 4096 = normal, 8192 = one octave up */
function translateGT2Pitch(pitch: number): number {
	return clamp(saturateRoundInt32((Math.log2(8192 / Math.max(pitch, 1)) - 1) * (16 * 12)), -32768, 32767);
}

function translateFTMPitch(pitch: number, chn: ModChannel, snd: SynthEngine): number {
	const period = snd.GetPeriodFromNote(D.NOTE_MIDDLEC - 12 + (pitch >> 4), chn.nFineTune, chn.nC5Speed);
	return snd.DoFreqSlide(chn, period, (pitch & 15) * 4);
}

function medEnvelopeFromSample(ins: ModInstrument, snd: SynthEngine, envelope: number, envelopePos: number): number {
	const smp = ins.Keyboard[D.NOTE_MIDDLEC - D.NOTE_MIN] + envelope;
	if(smp < 1 || smp > snd.m_nSamples) return 0;
	const sample = snd.Samples[smp];
	if(envelopePos >= sample.nLength || sample.uFlags & D.CHN_16BIT || !sample.data) return 0;
	return sample.data[sample.start + envelopePos];
}

function channelSetSample(chn: ModChannel, snd: SynthEngine, smp: number, swapAtEnd = true): void {
	if(smp < 1 || smp > snd.m_nSamples) return;
	const channelIsActive = chn.pCurrentSample && chn.nLength !== 0;
	if(snd.m_playBehaviour[D.kMODSampleSwap] && smp <= 0xFF && swapAtEnd && channelIsActive) {
		chn.swapSampleIndex = smp;
		return;
	}
	const sample = snd.Samples[smp];
	if(chn.pModSample === sample && channelIsActive) return;
	if(chn.increment === 0n && chn.nLength === 0 && chn.nVolume === 0) chn.nVolume = 256;
	chn.pModSample = sample;
	chn.pCurrentSample = sample.data !== null;
	chn.dwFlags = (chn.dwFlags & D.CHN_CHANNELFLAGS) | sample.uFlags;
	chn.nLength = sample.uFlags & D.CHN_LOOP ? sample.nLoopEnd : sample.nLength;
	chn.nLoopStart = sample.nLoopStart;
	chn.nLoopEnd = sample.nLoopEnd;
	if(chn.posUInt() >= chn.nLength) chn.setPos(0);
}

/** Makes the sample end at the new end of the loop. */
function setLoopEnd(chn: ModChannel, loopEnd: number): void {
	chn.nLoopEnd = chn.nLength = loopEnd;
	chn.setFlag(D.CHN_LOOP, chn.nLoopEnd > chn.nLoopStart);
	if(chn.posUInt() >= chn.nLength && chn.dwFlags & D.CHN_LOOP) chn.setPosInt(chn.nLoopStart);
}

function cloneTrack(chn: ModChannel, src: ModChannel, properties: number): void {
	if(properties & (0x01 | 0x08)) chn.nPeriod = src.nPeriod;
	if(properties & (0x02 | 0x08)) chn.nGlobalVol = src.nGlobalVol;
	if(properties & (0x04 | 0x08)) {
		chn.nNewIns = src.nNewIns;
		chn.swapSampleIndex = src.swapSampleIndex;
		chn.pModSample = src.pModSample;
		chn.position = src.position;
		chn.dwFlags = (chn.dwFlags & D.CHN_CHANNELFLAGS) | (src.dwFlags & D.CHN_SAMPLEFLAGS);
		chn.nLength = src.nLength;
		chn.nLoopStart = src.nLoopStart;
		chn.nLoopEnd = src.nLoopEnd;
	}
	if(properties & 0x08) {
		// Note: This does not appear to behave entirely as documented.
		// When the command is triggered, it copies frequency, volume, sample and the state of running slide commands.
		// Running LFOs are not copied. But any notes and effects (including newly triggered LFOs) on the source track on following rows are copied.
		// There appears to be no way to stop this cloning once it has started.
		// As no FTM in the wild makes use of this command, we will glance over this ugly detail.
		chn.portamentoSlide = src.portamentoSlide;
		chn.nPortamentoDest = src.nPortamentoDest;
		chn.volSlideDownStart = src.volSlideDownStart;
		chn.volSlideDownTotal = src.volSlideDownTotal;
		chn.volSlideDownRemain = src.volSlideDownRemain;
		chn.setAutoSlide(AUTOSLIDE_TONEPORTA_DURATION, src.isAutoSlide(AUTOSLIDE_TONEPORTA_DURATION));
		chn.setAutoSlide(AUTOSLIDE_VOLUMEDOWN_DURATION, src.isAutoSlide(AUTOSLIDE_VOLUMEDOWN_DURATION));
	}
}

/** States of all scripts of the instrument that is playing on a channel (upstream: InstrumentSynth::States). */
export class SynthStates {
	/** Empty until an instrument with scripts is played. */
	readonly states: State[] = [];
	private oldInstr: ModInstrument | null = null;

	/** Back to the state of a new object. */
	Reset(): void {
		if(this.states.length) this.states.length = 0;
		this.oldInstr = null;
	}
	assign(src: SynthStates): void {
		const count = src.states.length;
		if(this.states.length !== count) this.resize(count);
		for(let i = 0; i < count; i++) this.states[i].store.raw.set(src.states[i].store.raw);
		this.oldInstr = src.oldInstr;
	}
	protected resize(count: number): void {
		while(this.states.length < count) this.states.push(new State());
		this.states.length = count;
	}
	Stop(): void {
		for(const state of this.states) state.currentRow = state.nextRow = STOP_ROW;
	}

	NextTick(playState: PlayState, channel: number, snd: SynthEngine): void {
		const chn = playState.Chn[channel], ins = chn.pModInstrument;
		if(!ins || !ins.synthScripts.length) return;
		const scripts = ins.synthScripts;
		this.resize(scripts.length);
		for(let i = 0; i < scripts.length; i++) {
			const script = scripts[i], state = this.states[i];
			if(chn.triggerNote || this.oldInstr !== ins) state.Reset();
			if(i === 1 && chn.rowCommand.command === D.CMD_MED_SYNTH_JUMP && chn.isFirstTick) {
				// Ugly special case: If the script didn't run yet (not triggered on same row), we need to run at least the first SetStepSpeed command.
				if(state.nextRow === 0 && script.length && script[0].type === EventType.SetStepSpeed) {
					state.EvaluateEvent(script[0], playState, channel, snd, this);
					state.stepsRemain = 0;
				}
				state.JumpToPosition(script, chn.rowCommand.param);
			}
			state.NextTick(script, playState, channel, snd, this);
		}
		this.oldInstr = ins;
	}

	/** Applies the results of the scripts to the volume and panning of the channel and returns the new period. */
	ApplyChannelState(chn: ModChannel, period: number, snd: SynthEngine): number {
		if(!chn.pModInstrument || !chn.pModInstrument.synthScripts.length) return period;
		for(const state of this.states) period = state.ApplyChannelState(chn, period, snd);
		return period;
	}
}

/** State of the global script, which has one instance per pattern channel. */
export class GlobalScriptState extends SynthStates {
	Initialize(snd: Pick<SoundFileBase, 'm_globalScript' | 'GetNumChannels'>): void {
		if(!snd.m_globalScript.length) return;
		this.resize(snd.GetNumChannels());
		for(const state of this.states) state.Reset();
	}

	NextGlobalTick(playState: PlayState, snd: SynthEngine): void {
		const script = snd.m_globalScript;
		if(!script.length) return;
		this.resize(snd.GetNumChannels());
		for(let i = 0; i < this.states.length; i++) {
			const state = this.states[i], m = playState.Chn[i].rowCommand;
			if(m.command === D.CMD_MED_SYNTH_JUMP && !playState.m_nTickCount) state.JumpToPosition(script, m.param);
			state.NextTick(script, playState, i, snd, this);
		}
	}

	/** Applies the results of all scripts that control a channel and returns the new period. */
	ApplyGlobalState(playState: PlayState, chn: number, period: number, snd: SynthEngine): number {
		if(!snd.m_globalScript.length) return period;
		for(let i = 0; i < this.states.length; i++) {
			const state = this.states[i];
			if(state.FTMRealChannel(i, snd) === chn) period = state.ApplyChannelState(playState.Chn[chn], period, snd);
		}
		return period;
	}
}
