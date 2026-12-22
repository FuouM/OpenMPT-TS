// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of the module state and initialisation in soundlib/Sndfile.h and soundlib/Sndfile.cpp.

import { defaultPlayBehaviour } from './behaviour.ts';
import { defaultChannelSettings, type ModChannelSettings, PlayState, ResetFlags } from './channel.ts';
import * as D from './defs.ts';
import type { ModInstrument } from './instrument.ts';
import type { SynthEvent } from './instrumentsynth.ts';
import { OPL } from './opl.ts';
import type { MixPluginSlot } from './mixplugin.ts';
import { MidiMacroConfig } from './macros.ts';
import { isNote, Pattern } from './modcommand.ts';
import { AmigaFilter } from './paula.ts';
import { createPlugin } from './plugins/manager.ts';
import type { MixPlugin } from './plugins/plugin.ts';
import { RowVisitor } from './rowvisitor.ts';
import { ModSample } from './sample.ts';
import { ModSequence } from './sequence.ts';
import type { Charset } from './charset.ts';
import { resizeTempoSwing } from './temposwing.ts';
import { TuningCollection } from './tuning.ts';
import { clamp, muldiv } from './util.ts';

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
	[D.MOD_TYPE_MPT]: { patternsMax: 4000, ordersMax: 4000, tempoMin: 32, tempoMax: 1000 },
};
const MPTM_TEMPO_MAX = 1000;

/** Gain staging parameters, depending on the mix level setting (CSoundFilePlayConfig). */
export interface MixLevelConfig {
	globalVolumeAppliesToMaster: boolean;
	useGlobalPreAmp: boolean;
	panningMode: number;
	extraSampleAttenuation: number;
	/** Factor between the mix buffer and the input of plugins; its reciprocal is used for the output. */
	floatToInt: number;
}

function mixLevelConfig(level: number): MixLevelConfig {
	switch(level) {
	case D.MixLevels.Original:
	case D.MixLevels.v1_17RC1:
		return {
			globalVolumeAppliesToMaster: false, useGlobalPreAmp: true, panningMode: D.PanningMode.Undetermined, extraSampleAttenuation: D.MIXING_ATTENUATION,
			floatToInt: level === D.MixLevels.Original ? 2 ** 28 : 2 ** 31,
		};
	case D.MixLevels.v1_17RC2:
		return {
			globalVolumeAppliesToMaster: true, useGlobalPreAmp: true, panningMode: D.PanningMode.Undetermined, extraSampleAttenuation: D.MIXING_ATTENUATION,
			floatToInt: D.MIXING_SCALEF,
		};
	case D.MixLevels.Compatible:
	case D.MixLevels.CompatibleFT2:
		return {
			globalVolumeAppliesToMaster: true, useGlobalPreAmp: false, extraSampleAttenuation: 1, floatToInt: D.MIXING_SCALEF,
			panningMode: level === D.MixLevels.Compatible ? D.PanningMode.NoSoftPanning : D.PanningMode.FT2Panning,
		};
	default:
		return { globalVolumeAppliesToMaster: true, useGlobalPreAmp: false, panningMode: D.PanningMode.SoftPanning, extraSampleAttenuation: 0, floatToInt: D.MIXING_SCALEF };
	}
}

export interface FileHistory {
	/** Date and time at which the file was loaded in the tracker, in the format of FAT file systems, or 0 */
	fatDate: number;
	fatTime: number;
	/** Time the file was open in the editor, in 1/18.2 seconds */
	openTime: number;
}

export class SoundFileBase {
	m_nType: number;
	readonly ChnSettings: ModChannelSettings[] = [];
	/** Samples, starting at index 1. Index 0 is always a silent dummy. */
	readonly Samples: ModSample[] = [new ModSample()];
	/** Instruments, starting at index 1. */
	readonly Instruments: (ModInstrument | null)[] = [null];
	readonly Patterns: (Pattern | null)[] = [];
	/** Order lists; there is always at least one. */
	readonly Sequences: ModSequence[] = [new ModSequence()];
	currentSequence = 0;
	/** Plugin slots, starting at index 0. Unused slots may be null. */
	readonly m_MixPlugins: (MixPluginSlot | null)[] = [];
	/** Instances of the plugins by slot; empty if the module has none that is supported. */
	m_plugins: (MixPlugin | null)[] = [];
	/** Custom tunings that the instruments can use. */
	readonly m_tunings = new TuningCollection();
	readonly m_MidiCfg = new MidiMacroConfig();
	/** Script that controls all channels (Face The Music). */
	m_globalScript: SynthEvent[] = [];
	/** AdLib emulator; only exists if the module has AdLib instruments. */
	m_opl: OPL | null = null;
	m_nSamples = 0;
	m_nInstruments = 0;

	m_songName = '';
	m_songMessage = '';
	m_songArtist = '';
	charset: Charset = 'windows-1252';
	/** File extension of the format, like 'xm'. */
	formatType = '';
	formatName = '';
	trackerName = '';
	/** Format of the song before it was converted, for formats like MO3 and GDM. */
	originalFormatType = '';
	originalFormatName = '';
	/** Compression or package format that contained the module, like 'mmcmp'. */
	containerType = '';

	m_SongFlags = 0;
	m_playBehaviour: Uint8Array;
	m_nTempoMode: number = D.TempoMode.Classic;
	m_nMixLevels: number = D.MixLevels.Compatible;
	m_PlayConfig: MixLevelConfig = mixLevelConfig(D.MixLevels.Compatible);
	m_nResampling: number = D.SRCMODE_DEFAULT;
	m_nDefaultGlobalVolume: number = D.MAX_GLOBAL_VOLUME;
	m_nSamplePreAmp = 48;
	/** Volume of AdLib instruments and instrument plugins. */
	m_nVSTiVolume = 48;
	m_nDefaultRowsPerBeat = 4;
	m_nDefaultRowsPerMeasure = 16;
	m_nMinPeriod = 16;
	m_nMaxPeriod = 32767;
	/** Version of OpenMPT that saved the file, as 0xAABBCCDD, or 0. */
	m_dwLastSavedWithVersion = 0;
	m_dwCreatedWithVersion = 0;
	/** Edit history that Impulse Tracker and OpenMPT store in their files. */
	m_fileHistory: FileHistory[] = [];
	m_tempoSwing: number[] = [];

	m_nMixingFreq = 48000;
	/** Amiga model used for playing Amiga modules, one of {@link AmigaFilter}. Call InitAmigaResampler() after changing it during playback. */
	emulateAmiga: number = AmigaFilter.Off;
	m_PlayState = new PlayState();
	/** While seeking, the state before seeking. Some effects look at its speed, tempo and flags instead of those at the evaluated position. */
	stateBeforeSeek: PlayState | null = null;
	protected get livePlayState(): PlayState { return this.stateBeforeSeek ?? this.m_PlayState; }
	/** Number of additional times the song is played after it ended; -1 repeats forever. */
	m_nRepeatCount = 0;
	m_visitedRows = new RowVisitor(this);
	/** Files of old OpenMPT versions do not use IT's initial note memory, except when playing from the start without seeking. */
	private keepsInitialNote = false;
	private prng = 0x2545F491;

	constructor(type: number, numChannels: number) {
		this.m_nType = type;
		this.m_playBehaviour = defaultPlayBehaviour(this.GetBestSaveFormat());
		// This is such an odd behaviour that it's unlikely that any of the other formats will need it by default.
		if(type !== D.MOD_TYPE_IT && this.GetBestSaveFormat() === D.MOD_TYPE_IT) this.m_playBehaviour[D.kITInitialNoteMemory] = 0;
		if(type & (D.MOD_TYPE_DIGI | D.MOD_TYPE_MED | D.MOD_TYPE_MOD | D.MOD_TYPE_OKT | D.MOD_TYPE_SFX | D.MOD_TYPE_STP)) this.m_SongFlags |= D.SONG_ISAMIGA;
		if(type & (D.MOD_TYPE_AMF0 | D.MOD_TYPE_DIGI | D.MOD_TYPE_MTM)) this.m_SongFlags |= D.SONG_FORMAT_NO_VOLCOL;
		for(let i = 0; i < Math.min(numChannels, D.MAX_BASECHANNELS); i++) this.ChnSettings.push(defaultChannelSettings());
	}

	/** Changes the format after loading and resets the playback behaviour to its defaults. */
	SetType(type: number): void {
		this.m_nType = type;
		this.m_playBehaviour = defaultPlayBehaviour(this.GetBestSaveFormat());
	}
	/** The current order list. */
	get Order(): ModSequence { return this.Sequences[this.currentSequence]; }
	GetNumChannels(): number { return this.ChnSettings.length; }
	GetNumSequences(): number { return this.Sequences.length; }
	setSongFlag(flag: number, on: boolean): void {
		this.m_SongFlags = on ? this.m_SongFlags | flag : this.m_SongFlags & ~flag;
	}
	isPattern(pat: number): boolean { return pat < this.Patterns.length && this.Patterns[pat] !== null; }
	insertPattern(index: number, numRows: number): Pattern {
		while(this.Patterns.length <= index) this.Patterns.push(null);
		return (this.Patterns[index] = new Pattern(numRows, this.GetNumChannels()));
	}
	/** Adds a pattern in the first free slot and returns its index. */
	insertAnyPattern(numRows: number): number {
		const free = this.Patterns.indexOf(null), index = free < 0 ? this.Patterns.length : free;
		this.insertPattern(index, numRows);
		return index;
	}
	/** Changes the length of a pattern by adding or removing rows at its end. */
	resizePattern(index: number, numRows: number): Pattern {
		const old = this.Patterns[index]!, pattern = this.insertPattern(index, numRows);
		pattern.name = old.name;
		pattern.setSignature(old.rowsPerBeat, old.rowsPerMeasure);
		pattern.tempoSwing = old.tempoSwing;
		for(let row = 0; row < Math.min(numRows, old.numRows); row++) {
			for(let chn = 0; chn < pattern.numChannels; chn++) pattern.set(row, chn, old.get(row, chn));
		}
		return pattern;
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
	get specs(): FormatSpecs { return FORMAT_SPECS[this.GetBestSaveFormat()]; }

	/** The writable format that can represent this module best. */
	GetBestSaveFormat(): number {
		switch(this.m_nType) {
		case D.MOD_TYPE_MOD:
		case D.MOD_TYPE_S3M:
		case D.MOD_TYPE_XM:
		case D.MOD_TYPE_IT:
		case D.MOD_TYPE_MPT:
			return this.m_nType;
		case D.MOD_TYPE_AMF0:
		case D.MOD_TYPE_DIGI:
		case D.MOD_TYPE_SFX:
		case D.MOD_TYPE_STP:
			return D.MOD_TYPE_MOD;
		case D.MOD_TYPE_MED:
			return this.m_nInstruments || this.Patterns.some((pat) => pat && pat.numRows !== 64) ? D.MOD_TYPE_XM : D.MOD_TYPE_MOD;
		case D.MOD_TYPE_PSM:
			if(this.GetNumSequences() > 1) return D.MOD_TYPE_MPT;
			return this.GetNumChannels() > 16 || this.ChnSettings.some((chn) => (chn.dwFlags & D.CHN_SURROUND) || chn.nVolume !== 64) ? D.MOD_TYPE_IT : D.MOD_TYPE_S3M;
		case D.MOD_TYPE_669:
		case D.MOD_TYPE_FAR:
		case D.MOD_TYPE_STM:
		case D.MOD_TYPE_DSM:
		case D.MOD_TYPE_AMF:
		case D.MOD_TYPE_MTM:
			return D.MOD_TYPE_S3M;
		case D.MOD_TYPE_MID:
			return D.MOD_TYPE_MPT;
		default:
			return D.MOD_TYPE_IT;
		}
	}
	/** Changes the output sample rate. */
	SetMixingFreq(freq: number): void {
		// Plugins adapt to the new rate when they are used the next time.
		if(freq !== this.m_nMixingFreq) for(const plugin of this.m_plugins) if(plugin) plugin.isResumed = false;
		this.m_nMixingFreq = freq;
		this.m_opl?.setSampleRate(freq);
	}

	UseFinetuneAndTranspose(): boolean { 
		return (this.m_nType & (D.MOD_TYPE_AMF0 | D.MOD_TYPE_DIGI | D.MOD_TYPE_MED | D.MOD_TYPE_MOD | D.MOD_TYPE_MTM | D.MOD_TYPE_OKT | D.MOD_TYPE_SFX | D.MOD_TYPE_STP | D.MOD_TYPE_XM)) !== 0;
	}
	PeriodsAreFrequencies(): boolean { return this.m_playBehaviour[D.kPeriodsAreHertz] !== 0 && !this.UseFinetuneAndTranspose(); }
	UseCombinedPortamentoCommands(): boolean { 
		return !(this.m_nType & (D.MOD_TYPE_MOD | D.MOD_TYPE_XM | D.MOD_TYPE_MT2 | D.MOD_TYPE_MED | D.MOD_TYPE_AMF0 | D.MOD_TYPE_DIGI | D.MOD_TYPE_STP | D.MOD_TYPE_DTM));
	}
	/** Range of the global volume in this format's patterns. */
	GlobalVolumeRange(): number {
		return this.m_nType & (D.MOD_TYPE_IT | D.MOD_TYPE_MPT | D.MOD_TYPE_IMF | D.MOD_TYPE_J2B | D.MOD_TYPE_MID | D.MOD_TYPE_AMS | D.MOD_TYPE_DBM | D.MOD_TYPE_PTM | D.MOD_TYPE_MDL | D.MOD_TYPE_DTM) ? 128 : 64;
	}
	SupportsOPL(): boolean { return (this.m_nType & (D.MOD_TYPE_S3M | D.MOD_TYPE_MPT)) !== 0; }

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

	/** Silences the emulated Amiga sound chip of all channels. A change of only the mixing frequency is noticed by the mixer itself. */
	InitAmigaResampler(): void {
		for(const chn of this.m_PlayState.Chn) chn.paulaState.init(this.m_nMixingFreq);
	}

	/** Creates all known plugins in the state that is stored in the module. */
	protected createPlugins(): void {
		const plugins = this.m_MixPlugins.map((slot, i) => (slot?.isValid() ? createPlugin(this, slot, i) : null));
		this.m_plugins = plugins.some(plugin => plugin !== null) ? plugins : [];
	}

	/** The tempo in beats per minute; different from the tempo setting in most tempo modes. */
	GetCurrentBPM(): number {
		const s = this.m_PlayState;
		if(this.m_nTempoMode === D.TempoMode.Modern) return s.m_nMusicTempo / D.TEMPO_FRACT;
		const ticksPerBeat = s.m_nMusicSpeed * (s.m_nCurrentRowsPerBeat || 4);
		return (this.m_nMixingFreq / (s.m_nSamplesPerTick * ticksPerBeat)) * 60;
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
			const pattern = this.Patterns[state.m_nPattern];
			const swing = pattern?.tempoSwing.length ? pattern.tempoSwing : this.m_tempoSwing;
			if(swing.length) accurate = (accurate * swing[state.m_nRow % swing.length]) / 16777216;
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
			if(chn.nMixPlugin > D.MAX_MIXPLUGINS) chn.nMixPlugin = 0;
		}
		for(let i = 0; i <= this.m_nSamples; i++) {
			const smp = this.Samples[i];
			smp.nLength = Math.min(smp.nLength, D.MAX_SAMPLE_LENGTH);
			smp.sanitizeLoops();
			if(smp.HasSampleData()) {
				smp.precomputeLoops(this.m_playBehaviour[D.kITPingPongMode] !== 0);
			} else if(!(smp.uFlags & D.SMP_KEEPONDISK)) {
				smp.nLength = smp.nLoopStart = smp.nLoopEnd = smp.nSustainStart = smp.nSustainEnd = 0;
				smp.uFlags &= ~(D.CHN_LOOP | D.CHN_PINGPONGLOOP | D.CHN_SUSTAINLOOP | D.CHN_PINGPONGSUSTAIN);
			}
			smp.nGlobalVol = Math.min(smp.nGlobalVol, 64);
			if(smp.uFlags & D.CHN_ADLIB) this.m_opl ??= new OPL(this.m_nMixingFreq);
		}
		let maxInstr = 0;
		for(let i = 1; i <= this.m_nInstruments; i++) {
			const ins = this.Instruments[i];
			if(!ins) continue;
			maxInstr = i;
			ins.sanitize(this.m_nType);
		}
		this.m_nInstruments = maxInstr;
		if(!this.m_nDefaultRowsPerBeat && this.m_nTempoMode === D.TempoMode.Modern) this.m_nDefaultRowsPerBeat = 1;
		this.m_nDefaultRowsPerMeasure = Math.min(Math.max(this.m_nDefaultRowsPerMeasure, this.m_nDefaultRowsPerBeat), D.MAX_ROWS_PER_MEASURE);
		this.m_nDefaultRowsPerBeat = Math.min(this.m_nDefaultRowsPerBeat, D.MAX_ROWS_PER_BEAT);
		if(this.m_tempoSwing.length) this.m_tempoSwing = resizeTempoSwing(this.m_tempoSwing, this.m_nDefaultRowsPerBeat);
		this.m_nDefaultGlobalVolume = clamp(this.m_nDefaultGlobalVolume, 0, D.MAX_GLOBAL_VOLUME);
		this.m_nSamplePreAmp = Math.min(this.m_nSamplePreAmp, D.MAX_PREAMP);
		this.m_nVSTiVolume = Math.min(this.m_nVSTiVolume, D.MAX_PREAMP);
		if(this.UseFinetuneAndTranspose()) this.m_playBehaviour[D.kPeriodsAreHertz] = 0;
		for(const order of this.Sequences) {
			order.shrink();
			if(order.restartPos >= order.length) order.restartPos = 0;
		}
		this.m_MixPlugins.forEach((plug, i) => plug?.sanitize(i));
		const initialNote = this.m_playBehaviour[D.kITInitialNoteMemory];
		if(this.m_dwLastSavedWithVersion) upgrade();
		this.keepsInitialNote = initialNote !== 0 && !this.m_playBehaviour[D.kITInitialNoteMemory];
		this.SetMixLevels(this.m_nMixLevels);
		this.createPlugins();
		this.ResetPlayPos();
	}

	/** Rewinds to the start of the song. */
	ResetPlayPos(): void {
		const s = this.m_PlayState;
		s.Chn.forEach((chn, i) => {
			chn.Reset(ResetFlags.SetPosFull, this, i, D.CHN_SYNCMUTE);
			if(this.keepsInitialNote) chn.nNote = chn.nNewNote = D.NOTE_MIN;
		});
		this.m_visitedRows.initialize();
		s.m_flags &= ~(D.SONG_FADINGSONG | D.SONG_ENDREACHED);
		s.m_nGlobalVolume = this.m_nDefaultGlobalVolume;
		s.m_nMusicSpeed = this.Order.defaultSpeed;
		s.m_nMusicTempo = this.Order.defaultTempo;
		s.m_nCurrentRowsPerBeat = this.m_nDefaultRowsPerBeat;
		s.m_nCurrentRowsPerMeasure = this.m_nDefaultRowsPerMeasure;
		s.ResetGlobalVolumeRamping();
		s.m_nNextOrder = s.m_nNextRow = 0;
		s.m_nTickCount = D.TICKS_ROW_FINISHED;
		s.m_nBufferCount = 0;
		s.m_dBufferDiff = 0;
		s.m_nPatternDelay = s.m_nFrameDelay = 0;
		s.m_nextPatStartRow = 0;
		s.m_lTotalSampleCount = 0;
		s.m_lastMovedChannel = D.CHANNELINDEX_INVALID;
		s.m_globalScriptState.Initialize(this);
	}

	/** Jumps to the start of an order item, without calculating the playback state at that position. */
	SetCurrentOrder(ord: number): void {
		while(ord < this.Order.length && !this.isPattern(this.Order.at(ord))) ord++;
		if(ord >= this.Order.length) return;
		const s = this.m_PlayState;
		for(const chn of s.Chn) {
			chn.nPeriod = 0;
			chn.nNote = D.NOTE_NONE;
			chn.nPortamentoDest = 0;
			chn.nCommand = 0;
			chn.nPatternLoopCount = 0;
			chn.nPatternLoop = 0;
			chn.nVibratoPos = chn.nTremoloPos = chn.nPanbrelloPos = 0;
			// IT compatibility 15. Retrigger
			if(this.m_playBehaviour[D.kITRetrigger]) {
				chn.nRetrigCount = 0;
				chn.nRetrigParam = 1;
			}
			chn.nTremorCount = 0;
		}
		if(!ord) {
			this.ResetPlayPos();
			return;
		}
		s.m_nNextOrder = ord;
		s.m_nRow = s.m_nNextRow = 0;
		s.m_nPattern = 0;
		s.m_nTickCount = D.TICKS_ROW_FINISHED;
		s.m_nBufferCount = 0;
		s.m_dBufferDiff = 0;
		s.m_nPatternDelay = s.m_nFrameDelay = 0;
		s.m_nextPatStartRow = 0;
		s.m_globalScriptState.Initialize(this);
		s.m_flags &= ~(D.SONG_FADINGSONG | D.SONG_ENDREACHED);
	}

	/** Upper tempo limit for tempo commands, in BPM. */
	protected maxTempo(): number {
		if(this.m_playBehaviour[D.kTempoClamp]) return 255;
		return this.m_nType & (D.MOD_TYPE_XM | D.MOD_TYPE_IT | D.MOD_TYPE_MPT) ? this.specs.tempoMax : MPTM_TEMPO_MAX;
	}
}
