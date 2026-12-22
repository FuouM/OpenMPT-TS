// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of the module state and initialisation in soundlib/Sndfile.h and soundlib/Sndfile.cpp.

import { defaultPlayBehaviour } from './behaviour.ts';
import { defaultChannelSettings, type ModChannelSettings, PlayState, ResetFlags } from './channel.ts';
import * as D from './defs.ts';
import type { ModInstrument } from './instrument.ts';
import { MidiMacroConfig } from './macros.ts';
import { isNote, Pattern } from './modcommand.ts';
import { RowVisitor } from './rowvisitor.ts';
import { ModSample } from './sample.ts';
import { ModSequence } from './sequence.ts';
import type { Charset } from './charset.ts';
import { clamp, muldiv } from './util.ts';

/** Tick count that makes the player advance to the next row (upstream: TICKS_ROW_FINISHED). */
const TICKS_ROW_FINISHED = 0xFFFFFFFE;

export interface FormatSpecs {
	readonly patternsMax: number;
	readonly ordersMax: number;
	readonly tempoMin: number;
	readonly tempoMax: number;
}

export const FORMAT_SPECS: Readonly<Record<number, FormatSpecs>> = {
	[D.MOD_TYPE_MOD]: { patternsMax: 128, ordersMax: 128, tempoMin: 32, tempoMax: 255 },
	[D.MOD_TYPE_S3M]: { patternsMax: 100, ordersMax: 255, tempoMin: 33, tempoMax: 255 },
	[D.MOD_TYPE_XM]: { patternsMax: 256, ordersMax: 255, tempoMin: 32, tempoMax: 1000 },
	[D.MOD_TYPE_IT]: { patternsMax: 240, ordersMax: 256, tempoMin: 32, tempoMax: 512 },
};
const MPTM_TEMPO_MAX = 1000;

/** Gain staging parameters, depending on the mix level setting (CSoundFilePlayConfig). */
export interface MixLevelConfig {
	globalVolumeAppliesToMaster: boolean;
	useGlobalPreAmp: boolean;
	panningMode: number;
	extraSampleAttenuation: number;
}

function mixLevelConfig(level: number): MixLevelConfig {
	switch(level) {
	case D.MixLevels.Original:
	case D.MixLevels.v1_17RC1:
		return { globalVolumeAppliesToMaster: false, useGlobalPreAmp: true, panningMode: D.PanningMode.Undetermined, extraSampleAttenuation: D.MIXING_ATTENUATION };
	case D.MixLevels.v1_17RC2:
		return { globalVolumeAppliesToMaster: true, useGlobalPreAmp: true, panningMode: D.PanningMode.Undetermined, extraSampleAttenuation: D.MIXING_ATTENUATION };
	case D.MixLevels.Compatible:
	case D.MixLevels.CompatibleFT2:
		return {
			globalVolumeAppliesToMaster: true, useGlobalPreAmp: false, extraSampleAttenuation: 1,
			panningMode: level === D.MixLevels.Compatible ? D.PanningMode.NoSoftPanning : D.PanningMode.FT2Panning,
		};
	default:
		return { globalVolumeAppliesToMaster: true, useGlobalPreAmp: false, panningMode: D.PanningMode.SoftPanning, extraSampleAttenuation: 0 };
	}
}

export class SoundFileBase {
	readonly m_nType: number;
	readonly ChnSettings: ModChannelSettings[] = [];
	/** Samples, starting at index 1. Index 0 is always a silent dummy. */
	readonly Samples: ModSample[] = [new ModSample()];
	/** Instruments, starting at index 1. */
	readonly Instruments: (ModInstrument | null)[] = [null];
	readonly Patterns: (Pattern | null)[] = [];
	readonly Order = new ModSequence();
	readonly m_MidiCfg = new MidiMacroConfig();
	m_nSamples = 0;
	m_nInstruments = 0;

	m_songName = '';
	m_songMessage = '';
	m_songArtist = '';
	charset: Charset = 'windows-1252';
	formatName = '';
	trackerName = '';

	m_SongFlags = 0;
	m_playBehaviour: Uint8Array;
	m_nTempoMode: number = D.TempoMode.Classic;
	m_nMixLevels: number = D.MixLevels.Compatible;
	m_PlayConfig: MixLevelConfig = mixLevelConfig(D.MixLevels.Compatible);
	m_nResampling: number = D.SRCMODE_DEFAULT;
	m_nDefaultGlobalVolume: number = D.MAX_GLOBAL_VOLUME;
	m_nSamplePreAmp = 48;
	m_nDefaultRowsPerBeat = 0;
	m_nDefaultRowsPerMeasure = 0;
	m_nMinPeriod = 16;
	m_nMaxPeriod = 32767;
	/** Version of OpenMPT that saved the file, as 0xAABBCCDD, or 0. */
	m_dwLastSavedWithVersion = 0;
	m_dwCreatedWithVersion = 0;
	m_tempoSwing: number[] = [];

	m_nMixingFreq = 48000;
	m_PlayState = new PlayState();
	/** Number of additional times the song is played after it ended; -1 repeats forever. */
	m_nRepeatCount = 0;
	m_visitedRows = new RowVisitor(this);
	/** While set, playback must not modify the module (used for measuring the duration). */
	protected m_dryRun = false;
	private prng = 0x2545F491;

	constructor(type: number, numChannels: number) {
		this.m_nType = type;
		this.m_playBehaviour = defaultPlayBehaviour(type);
		if(type === D.MOD_TYPE_MOD) this.m_SongFlags = D.SONG_ISAMIGA;
		for(let i = 0; i < Math.min(numChannels, D.MAX_BASECHANNELS); i++) this.ChnSettings.push(defaultChannelSettings());
	}

	GetNumChannels(): number { return this.ChnSettings.length; }
	setSongFlag(flag: number, on: boolean): void {
		this.m_SongFlags = on ? this.m_SongFlags | flag : this.m_SongFlags & ~flag;
	}
	isPattern(pat: number): boolean { return pat < this.Patterns.length && this.Patterns[pat] !== null; }
	insertPattern(index: number, numRows: number): Pattern {
		while(this.Patterns.length <= index) this.Patterns.push(null);
		return (this.Patterns[index] = new Pattern(numRows, this.GetNumChannels()));
	}
	/** Sets the number of samples and creates the missing ones. */
	setNumSamples(count: number): void {
		this.m_nSamples = count;
		while(this.Samples.length <= count) this.Samples.push(new ModSample(this.m_nType));
	}
	SetMixLevels(level: number): void {
		this.m_nMixLevels = level;
		this.m_PlayConfig = mixLevelConfig(level);
	}
	get specs(): FormatSpecs { return FORMAT_SPECS[this.m_nType]; }

	UseFinetuneAndTranspose(): boolean { return this.m_nType === D.MOD_TYPE_MOD || this.m_nType === D.MOD_TYPE_XM; }
	PeriodsAreFrequencies(): boolean { return this.m_playBehaviour[D.kPeriodsAreHertz] !== 0 && !this.UseFinetuneAndTranspose(); }
	UseCombinedPortamentoCommands(): boolean { return this.m_nType === D.MOD_TYPE_S3M || this.m_nType === D.MOD_TYPE_IT; }

	GetSampleIndex(note: number, instr: number): number {
		let smp = instr;
		if(this.m_nInstruments) {
			const ins = isNote(note) && instr <= this.m_nInstruments ? this.Instruments[instr] : null;
			smp = ins ? ins.Keyboard[note - D.NOTE_MIN] : 0;
		}
		return smp <= this.m_nSamples ? smp : 0;
	}

	/** Uniformly distributed integer with the given number of bits. */
	protected random(bits: number): number {
		let x = this.prng;
		x ^= x << 13;
		x ^= x >>> 17;
		x ^= x << 5;
		this.prng = x;
		return x >>> (32 - bits);
	}

	/** Duration of the current tick in frames. */
	protected GetTickDuration(state: PlayState): number {
		const freq = this.m_nMixingFreq;
		let frames: number;
		switch(this.m_nTempoMode) {
		case D.TempoMode.Alternative:
			frames = muldiv(freq, D.TEMPO_FRACT, Math.max(1, state.m_nMusicTempo));
			break;
		case D.TempoMode.Modern: {
			let accurate = freq * (60.0 / ((state.m_nMusicTempo / D.TEMPO_FRACT) * (state.m_nMusicSpeed * state.m_nCurrentRowsPerBeat)));
			if(this.m_tempoSwing.length) accurate = (accurate * this.m_tempoSwing[state.m_nRow % this.m_tempoSwing.length]) / 16777216;
			frames = Math.trunc(accurate);
			state.m_dBufferDiff += accurate - frames;
			if(state.m_dBufferDiff >= 1) {
				frames++;
				state.m_dBufferDiff--;
			} else if(state.m_dBufferDiff <= -1) {
				frames--;
				state.m_dBufferDiff++;
			}
			break;
		}
		default:
			frames = muldiv(freq, 5 * D.TEMPO_FRACT, Math.max(1, state.m_nMusicTempo * 2));
		}
		return frames || 1;
	}

	/** Sanitises a freshly loaded module and prepares it for playback. */
	finishLoading(upgrade: () => void): void {
		for(const chn of this.ChnSettings) {
			chn.nVolume = Math.min(chn.nVolume, 64);
			if(chn.nPan > 256) chn.nPan = 128;
		}
		for(let i = 1; i <= this.m_nSamples; i++) {
			const smp = this.Samples[i];
			smp.sanitizeLoops();
			if(smp.HasSampleData()) {
				smp.precomputeLoops(this.m_playBehaviour[D.kITPingPongMode] !== 0);
			} else {
				smp.nLength = smp.nLoopStart = smp.nLoopEnd = smp.nSustainStart = smp.nSustainEnd = 0;
				smp.uFlags &= ~(D.CHN_LOOP | D.CHN_PINGPONGLOOP | D.CHN_SUSTAINLOOP | D.CHN_PINGPONGSUSTAIN);
			}
			smp.nGlobalVol = Math.min(smp.nGlobalVol, 64);
		}
		let maxInstr = 0;
		for(let i = 1; i <= this.m_nInstruments; i++) {
			const ins = this.Instruments[i];
			if(!ins) continue;
			maxInstr = i;
			ins.sanitize();
		}
		this.m_nInstruments = maxInstr;
		if(!this.m_nDefaultRowsPerBeat && this.m_nTempoMode === D.TempoMode.Modern) this.m_nDefaultRowsPerBeat = 1;
		this.m_nDefaultRowsPerMeasure = Math.max(this.m_nDefaultRowsPerMeasure, this.m_nDefaultRowsPerBeat);
		this.m_nDefaultGlobalVolume = clamp(this.m_nDefaultGlobalVolume, 0, D.MAX_GLOBAL_VOLUME);
		this.m_nSamplePreAmp = Math.min(this.m_nSamplePreAmp, D.MAX_PREAMP);
		if(this.UseFinetuneAndTranspose()) this.m_playBehaviour[D.kPeriodsAreHertz] = 0;
		this.Order.shrink();
		if(this.Order.restartPos >= this.Order.length) this.Order.restartPos = 0;
		if(this.m_dwLastSavedWithVersion) upgrade();
		this.SetMixLevels(this.m_nMixLevels);
		this.ResetPlayPos();
	}

	/** Rewinds to the start of the song. */
	ResetPlayPos(): void {
		const s = this.m_PlayState;
		s.Chn.forEach((chn, i) => chn.Reset(ResetFlags.SetPosFull, this, i, D.CHN_SYNCMUTE));
		this.m_visitedRows.initialize();
		s.m_flags &= ~(D.SONG_FADINGSONG | D.SONG_ENDREACHED);
		s.m_nGlobalVolume = this.m_nDefaultGlobalVolume;
		s.m_nMusicSpeed = this.Order.defaultSpeed;
		s.m_nMusicTempo = this.Order.defaultTempo;
		s.m_nCurrentRowsPerBeat = this.m_nDefaultRowsPerBeat;
		s.m_nCurrentRowsPerMeasure = this.m_nDefaultRowsPerMeasure;
		s.ResetGlobalVolumeRamping();
		s.m_nCurrentOrder = s.m_nNextOrder = 0;
		s.m_nRow = s.m_nNextRow = 0;
		s.m_nPattern = 0;
		s.m_nTickCount = TICKS_ROW_FINISHED;
		s.m_nBufferCount = 0;
		s.m_dBufferDiff = 0;
		s.m_nPatternDelay = s.m_nFrameDelay = 0;
		s.m_nextPatStartRow = 0;
		s.m_lTotalSampleCount = 0;
		s.m_lastMovedChannel = D.CHANNELINDEX_INVALID;
	}

	/** Upper tempo limit for tempo commands, in BPM. */
	protected maxTempo(): number {
		if(this.m_playBehaviour[D.kTempoClamp]) return 255;
		return this.m_nType === D.MOD_TYPE_XM || this.m_nType === D.MOD_TYPE_IT ? this.specs.tempoMax : MPTM_TEMPO_MAX;
	}
}
