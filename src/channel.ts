// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/ModChannel.h, soundlib/ModChannel.cpp and soundlib/PlayState.h.

import * as D from './defs.ts';
import { defineFields, type Fields, FieldStore } from './fields.ts';
import type { ModInstrument } from './instrument.ts';
import { GlobalScriptState, SynthStates } from './instrumentsynth.ts';
import { ModCommand } from './modcommand.ts';
import { PaulaState } from './paula.ts';
import type { ModSample } from './sample.ts';

const ENV_LAYOUT = { u32: ['nEnvPosition'], i16: ['nEnvValueAtReleaseJump'], u8: ['flags'] } as const;

export class EnvInfo {
	readonly store = new FieldStore(ENV_SIZE);
	constructor() { this.Reset(); }
	Reset(): void {
		this.nEnvPosition = 0;
		this.nEnvValueAtReleaseJump = D.NOT_YET_RELEASED;
	}
}
export interface EnvInfo extends Fields<typeof ENV_LAYOUT> {}
const ENV_SIZE = defineFields(EnvInfo.prototype, ENV_LAYOUT);

const CHANNEL_LAYOUT = {
	u32: ['nLength', 'nLoopStart', 'nLoopEnd', 'nRampLength', 'prevNoteOffset', 'oldOffset', 'nEFxOffset', 'nPatternLoop'],
	i32: [
		'leftVol', 'rightVol', 'leftRamp', 'rightRamp', 'rampLeftVol', 'rampRightVol',
		'filterY00', 'filterY01', 'filterY10', 'filterY11', 'nFilter_A0', 'nFilter_B0', 'nFilter_B1', 'nFilter_HP',
		'dwFlags', 'dwOldFlags', 'nROfs', 'nLOfs', 'newLeftVol', 'newRightVol', 'nRealVolume', 'nRealPan',
		'nVolume', 'nPan', 'nFadeOutVol', 'nPeriod', 'nC5Speed', 'nPortamentoDest', 'cachedPeriod', 'glissandoPeriod',
		'nCalcVolume', 'nAutoVibDepth', 'm_PortamentoFineSteps', 'm_PortamentoTickSlide',
	],
	u16: [
		// In upstream, nnaChannelAge shares its storage with nRestorePanOnNewNote.
		'portamentoSlide', 'nRestorePanOnNewNote', 'autoSlide', 'volSlideDownRemain', 'volSlideDownTotal', 'm_RowPlugParam',
		'nnaGeneration', 'nMasterChn', 'swapSampleIndex',
	],
	i16: ['nFineTune', 'microTuning', 'nVolSwing', 'nPanSwing', 'nCutSwing', 'nResSwing'],
	u8: [
		'nGlobalVol', 'nInsVol', 'resamplingMode', 'nRestoreResonanceOnNewNote', 'nRestoreCutoffOnNewNote', 'nNote', 'nNNA',
		'nLastNote', 'nArpeggioLastNote', 'lastMidiNoteWithoutArp', 'nNewNote', 'nNewIns', 'nOldIns', 'nCommand', 'nArpeggio', 'nRetrigParam', 'nRetrigCount',
		'nOldVolumeSlide', 'nOldFineVolUpDown', 'nOldPortaUp', 'nOldPortaDown', 'nOldFinePortaUpDown', 'nOldExtraFinePortaUpDown',
		'nOldPanSlide', 'nOldChnVolSlide', 'nOldGlobalVolSlide', 'nAutoVibPos', 'nVibratoPos', 'nTremoloPos', 'nPanbrelloPos',
		'nVibratoType', 'nVibratoSpeed', 'nVibratoDepth', 'nTremoloType', 'nTremoloSpeed', 'nTremoloDepth',
		'nPanbrelloType', 'nPanbrelloSpeed', 'nPanbrelloDepth', 'nOldCmdEx', 'nOldVolParam', 'nOldTempo', 'nOldHiOffset',
		'nCutOff', 'nResonance', 'nTremorCount', 'nTremorParam', 'nPatternLoopCount', 'nLeftVU', 'nRightVU', 'nActiveMacro',
		'nFilterMode', 'nEFxSpeed', 'nEFxDelay', 'lastZxxParam', 'volSlideDownStart', 'noteSlideParam', 'noteSlideCounter', 'm_RowPlug',
	],
	i8: ['nTranspose', 'nPanbrelloOffset', 'nPanbrelloRandomMemory'],
} as const;

/** Slides that continue on the following rows without a command; bit numbers in ModChannel.autoSlide. */
export const AutoSlide = {
	TonePortamento: 0,
	TonePortamentoWithDuration: 1,
	PortamentoUp: 2,
	PortamentoDown: 3,
	FinePortamentoUp: 4,
	FinePortamentoDown: 5,
	PortamentoFC: 6,
	FineVolumeSlideUp: 7,
	FineVolumeSlideDown: 8,
	VolumeDownETX: 9,
	VolumeSlideSTK: 10,
	VolumeDownWithDuration: 11,
	GlobalVolumeSlide: 12,
	Vibrato: 13,
	Tremolo: 14,
} as const;

export const ResetFlags = {
	ChannelSettings: 1,
	SetPosBasic: 2,
	SetPosAdvanced: 4,
	SetPosFull: 7,
	Total: 7,
} as const;

/** What ModChannel needs to know about the module it belongs to. */
export interface ChannelContext {
	readonly m_playBehaviour: Uint8Array;
	readonly m_nType: number;
	readonly Samples: readonly ModSample[];
	readonly ChnSettings: readonly ModChannelSettings[];
}

export class ModChannel {
	readonly store = new FieldStore(CHANNEL_SIZE);
	/** Sample position and increment as signed 32.32 fixed point numbers. */
	position = 0n;
	increment = 0n;
	/** Whether a waveform is being mixed (upstream: pointer to the waveform). */
	pCurrentSample = false;
	pModSample: ModSample | null = null;
	pModInstrument: ModInstrument | null = null;
	readonly VolEnv = new EnvInfo();
	readonly PanEnv = new EnvInfo();
	readonly PitchEnv = new EnvInfo();
	readonly rowCommand = new ModCommand();
	isFirstTick = false;
	triggerNote = false;
	isPaused = false;
	portaTargetReached = false;
	isPreviewNote = false;
	fcPortaTick = false;
	m_ReCalculateFreqOnFirstTick = false;
	m_CalculateFreq = false;
	m_plugParamValueStep = 0;
	m_plugParamTargetValue = 0;
	readonly synthState = new SynthStates();
	readonly paulaState = new PaulaState();

	/** Struct assignment. */
	assign(src: ModChannel): void {
		this.store.raw.set(src.store.raw);
		this.VolEnv.store.raw.set(src.VolEnv.store.raw);
		this.PanEnv.store.raw.set(src.PanEnv.store.raw);
		this.PitchEnv.store.raw.set(src.PitchEnv.store.raw);
		this.position = src.position;
		this.increment = src.increment;
		this.pCurrentSample = src.pCurrentSample;
		this.pModSample = src.pModSample;
		this.pModInstrument = src.pModInstrument;
		this.rowCommand.assign(src.rowCommand);
		this.isFirstTick = src.isFirstTick;
		this.triggerNote = src.triggerNote;
		this.isPaused = src.isPaused;
		this.portaTargetReached = src.portaTargetReached;
		this.isPreviewNote = src.isPreviewNote;
		this.fcPortaTick = src.fcPortaTick;
		this.m_ReCalculateFreqOnFirstTick = src.m_ReCalculateFreqOnFirstTick;
		this.m_CalculateFreq = src.m_CalculateFreq;
		this.m_plugParamValueStep = src.m_plugParamValueStep;
		this.m_plugParamTargetValue = src.m_plugParamTargetValue;
		this.synthState.assign(src.synthState);
		this.paulaState.assign(src.paulaState);
	}

	/** Whole frames of the position as an unsigned number: like in upstream, a position before the start counts as being far past the end. */
	posUInt(): number { return Number(BigInt.asUintN(32, this.position >> 32n)); }
	/** Sets the position to a whole frame. */
	setPos(frame: number): void { this.position = BigInt(frame) << 32n; }
	/** Sets the integer part of the position, keeping the fraction. */
	setPosInt(frame: number): void { this.position = (BigInt(frame) << 32n) | (this.position & 0xFFFFFFFFn); }

	setFlag(flag: number, on: unknown): void {
		this.dwFlags = on ? this.dwFlags | flag : this.dwFlags & ~flag;
	}

	/** `command` is one of {@link AutoSlide}. */
	isAutoSlide(command: number): boolean { return (this.autoSlide & (1 << command)) !== 0; }
	setAutoSlide(command: number, on = true): void {
		this.autoSlide = on ? this.autoSlide | (1 << command) : this.autoSlide & ~(1 << command);
	}

	GetEnvelope(envType: number): EnvInfo {
		return envType === D.ENV_PANNING ? this.PanEnv : envType === D.ENV_PITCH ? this.PitchEnv : this.VolEnv;
	}
	ResetEnvelopes(): void {
		this.VolEnv.Reset();
		this.PanEnv.Reset();
		this.PitchEnv.Reset();
	}

	Reset(mask: number, snd: ChannelContext, sourceChannel: number, muteFlag: number): void {
		const sample0 = snd.Samples[0];
		const defaultSample = snd.m_nType === D.MOD_TYPE_MOD && sample0.HasSampleData() ? sample0 : null;
		if(mask & ResetFlags.SetPosBasic) {
			this.nNote = this.nNewNote = snd.m_playBehaviour[D.kITInitialNoteMemory] ? D.NOTE_MIN : D.NOTE_NONE;
			this.nArpeggioLastNote = this.lastMidiNoteWithoutArp = D.NOTE_NONE;
			this.nNewIns = this.nOldIns = 0;
			this.swapSampleIndex = 0;
			this.pModSample = defaultSample;
			this.pModInstrument = null;
			this.nPortamentoDest = 0;
			this.nCommand = D.CMD_NONE;
			this.nPatternLoopCount = 0;
			this.nPatternLoop = 0;
			this.nFadeOutVol = 0;
			this.dwFlags |= D.CHN_KEYOFF | D.CHN_NOTEFADE;
			this.dwOldFlags = 0;
			this.autoSlide = 0;
			this.nInsVol = 64;
			this.nnaGeneration = 0;
			if(snd.m_playBehaviour[D.kITRetrigger]) {
				this.nRetrigParam = 1;
				this.nRetrigCount = 0;
			}
			this.microTuning = 0;
			this.nTremorCount = 0;
			this.nEFxSpeed = 0;
			this.prevNoteOffset = 0;
			this.lastZxxParam = 0xFF;
			this.isFirstTick = this.triggerNote = this.isPreviewNote = this.isPaused = this.portaTargetReached = false;
			this.rowCommand.clear();
			this.synthState.Reset();
		}
		if(mask & ResetFlags.SetPosAdvanced) {
			this.increment = 0n;
			this.nPeriod = 0;
			this.position = 0n;
			this.nLength = this.nLoopStart = this.nLoopEnd = 0;
			this.nROfs = this.nLOfs = 0;
			this.pModSample = defaultSample;
			this.pModInstrument = null;
			this.nCutOff = 0x7F;
			this.nResonance = 0;
			this.nFilterMode = D.FilterMode.LowPass;
			this.rightVol = this.leftVol = this.newRightVol = this.newLeftVol = 0;
			this.rightRamp = this.leftRamp = 0;
			this.nVolume = 0;
			this.nVibratoPos = this.nTremoloPos = this.nPanbrelloPos = 0;
			this.nOldHiOffset = 0;
			this.nLeftVU = this.nRightVU = 0;
			this.nOldExtraFinePortaUpDown = this.nOldFinePortaUpDown = this.nOldPortaDown = this.nOldPortaUp = 0;
			this.portamentoSlide = 0;
			this.nMasterChn = 0;
			this.m_ReCalculateFreqOnFirstTick = this.m_CalculateFreq = false;
			this.m_PortamentoFineSteps = this.m_PortamentoTickSlide = 0;
		}
		if(mask & ResetFlags.ChannelSettings) {
			const settings = snd.ChnSettings[sourceChannel];
			if(settings) {
				this.dwFlags = settings.dwFlags;
				this.nPan = settings.nPan;
				this.nGlobalVol = settings.nVolume;
				if(this.dwFlags & D.CHN_MUTE) this.dwFlags = (this.dwFlags & ~D.CHN_MUTE) | muteFlag;
			} else {
				this.dwFlags = 0;
				this.nPan = 128;
				this.nGlobalVol = 64;
			}
			this.nRestorePanOnNewNote = this.nRestoreCutoffOnNewNote = this.nRestoreResonanceOnNewNote = 0;
		}
	}

	IsSamplePlaying(): boolean { return this.increment !== 0n; }
	HasCustomTuning(): boolean { return this.pModInstrument !== null && this.pModInstrument.pTuning !== null; }
	HasMIDIOutput(): boolean { return this.pModInstrument !== null && this.pModInstrument.HasValidMIDIChannel(); }
	InSustainLoop(): boolean {
		return (this.dwFlags & (D.CHN_LOOP | D.CHN_KEYOFF)) === D.CHN_LOOP && (this.pModSample!.uFlags & D.CHN_SUSTAINLOOP) !== 0;
	}
	/** Volume of an instrument plugin (0...256). */
	GetVSTVolume(): number { return this.pModInstrument ? this.pModInstrument.nGlobalVol * 4 : this.nVolume; }
	Stop(): void {
		this.nPeriod = 0;
		this.increment = 0n;
		this.position = 0n;
		this.nLeftVU = this.nRightVU = 0;
		this.nVolume = 0;
		this.pCurrentSample = false;
	}
	UpdateInstrumentVolume(smp: ModSample | null, ins: ModInstrument | null): void {
		this.nInsVol = 64;
		if(smp) this.nInsVol = smp.nGlobalVol;
		if(ins) this.nInsVol = (this.nInsVol * ins.nGlobalVol) >> 6;
	}
	SetInstrumentPan(pan: number, snd: ChannelContext): void {
		if(snd.m_playBehaviour[D.kITDoNotOverrideChannelPan]) {
			this.nRestorePanOnNewNote = this.nPan + 1;
			if(this.dwFlags & D.CHN_SURROUND) this.nRestorePanOnNewNote |= 0x8000;
		}
		this.nPan = pan;
	}
	RestorePanAndFilter(): void {
		if(this.nRestorePanOnNewNote > 0) {
			this.nPan = (this.nRestorePanOnNewNote & 0x7FFF) - 1;
			if(this.nRestorePanOnNewNote & 0x8000) this.dwFlags |= D.CHN_SURROUND;
			this.nRestorePanOnNewNote = 0;
		}
		if(this.nRestoreResonanceOnNewNote > 0) {
			this.nResonance = this.nRestoreResonanceOnNewNote - 1;
			this.nRestoreResonanceOnNewNote = 0;
		}
		if(this.nRestoreCutoffOnNewNote > 0) {
			this.nCutOff = this.nRestoreCutoffOnNewNote - 1;
			this.nRestoreCutoffOnNewNote = 0;
		}
	}
	InstrumentControl(param: number, songType: number): void {
		switch(param & 0x0F) {
		case 0x3: this.nNNA = D.NewNoteAction.NoteCut; break;
		case 0x4: this.nNNA = D.NewNoteAction.Continue; break;
		case 0x5: this.nNNA = D.NewNoteAction.NoteOff; break;
		case 0x6: this.nNNA = D.NewNoteAction.NoteFade; break;
		case 0x7: this.VolEnv.flags &= ~D.ENV_ENABLED; break;
		case 0x8: this.VolEnv.flags |= D.ENV_ENABLED; break;
		case 0x9: this.PanEnv.flags &= ~D.ENV_ENABLED; break;
		case 0xA: this.PanEnv.flags |= D.ENV_ENABLED; break;
		case 0xB: this.PitchEnv.flags &= ~D.ENV_ENABLED; break;
		case 0xC: this.PitchEnv.flags |= D.ENV_ENABLED; break;
		case 0xD: // S7D: Enable pitch envelope, force to play as pitch envelope
		case 0xE: // S7E: Enable pitch envelope, force to play as filter envelope
			if(songType !== D.MOD_TYPE_MPT) break;
			this.PitchEnv.flags = (this.PitchEnv.flags & ~D.ENV_FILTER) | D.ENV_ENABLED | ((param & 0x0F) === 0xE ? D.ENV_FILTER : 0);
			break;
		}
	}
	PlayControl(param: number): void {
		switch(param) {
		case 0: this.isPaused = true; break;
		case 1: this.isPaused = false; break;
		case 2: this.dwFlags &= ~D.CHN_PINGPONGFLAG; break;
		case 3: this.dwFlags |= D.CHN_PINGPONGFLAG; break;
		case 4: this.dwFlags ^= D.CHN_PINGPONGFLAG; break;
		case 5: this.oldOffset = this.posUInt(); break;
		case 6: this.setPos(this.oldOffset); break;
		}
	}
	/** Shares storage with nRestorePanOnNewNote, which is only used on pattern channels. */
	get nnaChannelAge(): number { return this.nRestorePanOnNewNote; }
	set nnaChannelAge(v: number) { this.nRestorePanOnNewNote = v; }
}
export interface ModChannel extends Fields<typeof CHANNEL_LAYOUT> {}
const CHANNEL_SIZE = defineFields(ModChannel.prototype, CHANNEL_LAYOUT);

export interface ModChannelSettings {
	dwFlags: number;
	nPan: number;
	nVolume: number;
	szName: string;
	/** Plugin the channel is sent to, or 0. */
	nMixPlugin: number;
	/** Color for the display (0xBBGGRR); missing if none has been chosen */
	color?: number;
}
export const defaultChannelSettings = (): ModChannelSettings => ({ dwFlags: 0, nPan: 128, nVolume: 64, szName: '', nMixPlugin: 0 });

export class PlayState {
	m_lTotalSampleCount = 0;
	m_nBufferCount = 0;
	m_dBufferDiff = 0;
	m_nTickCount = 0;
	m_nPatternDelay = 0;
	m_nFrameDelay = 0;
	m_nSamplesPerTick = 0;
	m_nCurrentRowsPerBeat = 0;
	m_nCurrentRowsPerMeasure = 0;
	m_nMusicSpeed = 0;
	/** Tempo in units of 1 / TEMPO_FRACT BPM. */
	m_nMusicTempo = 0;
	m_nRow = 0;
	m_nNextRow = 0;
	m_nextPatStartRow = 0;
	m_breakRow = 0;
	m_patLoopRow = 0;
	m_posJump = 0;
	m_nPattern = 0;
	m_nCurrentOrder = 0;
	m_nNextOrder = 0;
	m_lastMovedChannel: number = D.CHANNELINDEX_INVALID;
	m_nGlobalVolume: number = D.MAX_GLOBAL_VOLUME;
	m_nSamplesToGlobalVolRampDest = 0;
	m_nGlobalVolumeRampAmount = 0;
	m_nGlobalVolumeDestination = 0;
	m_lHighResRampingGlobalVolume = 0;
	m_flags: number = D.SONG_POSITIONCHANGED;
	readonly m_globalScriptState = new GlobalScriptState();
	readonly ChnMix = new Uint16Array(D.MAX_CHANNELS);
	readonly Chn: ModChannel[] = Array.from({ length: D.MAX_CHANNELS }, () => new ModChannel());

	/** Copies the state including the first `numChannels` channels. The state of the global script is not copied. */
	assign(src: PlayState, numChannels: number): void {
		const { m_globalScriptState, ChnMix, Chn, ...values } = src;
		Object.assign(this, values);
		this.ChnMix.set(ChnMix);
		for(let i = 0; i < numChannels; i++) this.Chn[i].assign(Chn[i]);
	}
	ResetGlobalVolumeRamping(): void {
		this.m_lHighResRampingGlobalVolume = this.m_nGlobalVolume << D.VOLUMERAMPPRECISION;
		this.m_nGlobalVolumeDestination = this.m_nGlobalVolume;
		this.m_nSamplesToGlobalVolRampDest = 0;
		this.m_nGlobalVolumeRampAmount = 0;
	}
	TicksOnRow(): number { return (this.m_nMusicSpeed + this.m_nFrameDelay) * Math.max(this.m_nPatternDelay, 1); }
}
