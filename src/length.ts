// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of CSoundFile::GetLength in soundlib/Snd_fx.cpp: song length calculation and seeking.

import { AutoSlide, type ModChannel, PlayState, ResetFlags } from './channel.ts';
import * as D from './defs.ts';
import { isNote, isPcNote, ModCommand } from './modcommand.ts';
import type { Player } from './player.ts';
import type { MixPlugin } from './plugins/plugin.ts';
import { RowVisitor } from './rowvisitor.ts';
import type { ModSequence } from './sequence.ts';
import { clamp, muldiv } from './util.ts';

/** What happens to the playback state of the module. */
export const AdjustMode = {
	/** Nothing is changed. */
	None: 0x00,
	/** Speed, tempo, effect memory etc. are taken over if the target was reached, and reset to their defaults otherwise. */
	Adjust: 0x01,
	/** Like Adjust, but nothing is reset if the target was not reached. The visited rows are always taken over. */
	OnSuccess: 0x03,
	/** Like Adjust, but also emulates sample playback so that notes from previous patterns continue to sound at the target position. */
	SamplePositions: 0x07,
} as const;

export interface LengthTarget {
	mode: 'none' | 'allSubsongs' | 'position' | 'seconds';
	order?: number;
	row?: number;
	seconds?: number;
	/** Order list; default: the current one */
	sequence?: number;
	/** Where the calculation starts */
	startOrder?: number;
	startRow?: number;
}

export interface LengthResult {
	/** Total time in seconds */
	duration: number;
	/** True if the specified position or time has been reached while going through the module */
	targetReached: boolean;
	/** First row of the parsed subsong */
	startOrder: number;
	startRow: number;
	/** Last row played before the module loops (undefined if a target is specified) */
	endOrder: number;
	endRow: number;
	/** First row to play after the module loops, or the target if one was specified and found */
	restartOrder: number;
	restartRow: number;
}

/** Marks channels whose sample position does not matter because a new note starts right at the target. */
const IGNORE_CHANNEL = 0xFFFFFFFF;
const DEFAULT_COMPLEXITY = 32768;
const XM_STOP_SONG_SPEED = 0xFFFF;
const GLOBALVOL_7BIT_FORMATS = D.MOD_TYPE_IT | D.MOD_TYPE_MPT | D.MOD_TYPE_IMF | D.MOD_TYPE_J2B | D.MOD_TYPE_MID | D.MOD_TYPE_AMS
	| D.MOD_TYPE_DBM | D.MOD_TYPE_PTM | D.MOD_TYPE_MDL | D.MOD_TYPE_DTM;
const ITMPT = D.MOD_TYPE_IT | D.MOD_TYPE_MPT;
const XMMT2 = D.MOD_TYPE_XM | D.MOD_TYPE_MT2;
const PITCH_SLIDES = (1 << AutoSlide.TonePortamento) | (1 << AutoSlide.PortamentoUp) | (1 << AutoSlide.PortamentoDown)
	| (1 << AutoSlide.FinePortamentoUp) | (1 << AutoSlide.FinePortamentoDown) | (1 << AutoSlide.PortamentoFC);

const isEmpty = (m: ModCommand): boolean => !m.note && !m.instr && !m.volcmd && !m.command;
const isExtended = (command: number): boolean => command === D.CMD_MODCMDEX || command === D.CMD_S3MCMDEX;

interface PluginChanges {
	/** By slot and parameter */
	readonly parameters: Map<number, Map<number, number>>;
	readonly dryRatios: Map<number, number>;
}

/** Stands in for a plugin and only remembers the parameter changes, so that they can be applied when the target is reached. */
function recordChanges(changes: PluginChanges, index: number): MixPlugin {
	return {
		setParameter(param: number, value: number): void {
			let values = changes.parameters.get(index);
			if(!values) changes.parameters.set(index, values = new Map());
			values.set(param, value);
		},
		setDryRatio(ratio: number): void { changes.dryRatios.set(index, ratio); },
	} as Partial<MixPlugin> as MixPlugin;
}

interface ChannelMemory {
	/** When syncing samples, this many ticks still need to be rendered. */
	ticksToRender: number;
	/** When syncing samples, the note frequency has changed. */
	incChanged: boolean;
	vol: number;
}

class LengthMemory {
	private readonly snd: Player;
	private readonly sequence: ModSequence;
	readonly state: PlayState;
	readonly changes: PluginChanges = { parameters: new Map(), dryRatios: new Map() };
	chnSettings: ChannelMemory[] = [];
	elapsedTime = 0;

	constructor(snd: Player, sequence: ModSequence, state: PlayState) {
		this.snd = snd;
		this.sequence = sequence;
		this.state = state;
		this.reset();
	}

	reset(): void {
		const { snd, state, sequence } = this;
		this.changes.parameters.clear();
		this.changes.dryRatios.clear();
		this.elapsedTime = 0;
		state.m_lTotalSampleCount = 0;
		state.m_nMusicSpeed = sequence.defaultSpeed;
		state.m_nMusicTempo = sequence.defaultTempo;
		state.m_nGlobalVolume = snd.m_nDefaultGlobalVolume;
		state.m_lastMovedChannel = D.CHANNELINDEX_INVALID;
		state.m_globalScriptState.Initialize(snd);
		this.chnSettings = [];
		for(let i = 0; i < snd.GetNumChannels(); i++) {
			this.chnSettings.push({ ticksToRender: 0, incChanged: false, vol: 0xFF });
			const chn = state.Chn[i];
			chn.Reset(ResetFlags.Total, snd, i, D.CHN_SYNCMUTE);
			chn.nOldGlobalVolSlide = 0;
			chn.nOldChnVolSlide = 0;
			chn.nLastNote = D.NOTE_NONE;
		}
	}

	/** Increments the playback position of the sample and envelopes of a channel. Pitch slides are applied from tick `portaStart` on. */
	renderChannel(channel: number, tickDuration: number, portaStart = 0xFFFFFFFF): void {
		const { snd, state } = this, settings = this.chnSettings[channel];
		const chn = state.Chn[channel];
		const numTicks = settings.ticksToRender;
		if(numTicks === IGNORE_CHANNEL || numTicks === 0 || (!chn.IsSamplePlaying() && !settings.incChanged) || !chn.pModSample) return;

		const looped = (chn.dwFlags & D.CHN_LOOP) !== 0;
		if(numTicks > 0x7FFFFFFF) {
			// The note has not started yet, see syncChannel().
			if(!looped) chn.Stop();
			settings.ticksToRender = 0;
			return;
		}
		const loopStart = BigInt(looped ? chn.nLoopStart : 0) << 32n, sampleEnd = BigInt(looped ? chn.nLoopEnd : chn.nLength) << 32n;
		const loopLength = (chn.nLoopEnd - chn.nLoopStart) >>> 0;
		const itEnvMode = snd.m_playBehaviour[D.kITEnvelopePositionHandling] !== 0;
		const updatePitchEnv = (chn.PitchEnv.flags & (D.ENV_ENABLED | D.ENV_FILTER)) === D.ENV_ENABLED;
		const duration = BigInt(tickDuration);
		const incrementPerTick = (): bigint => {
			const inc = BigInt.asIntN(64, chn.increment * duration);
			return chn.dwFlags & D.CHN_PINGPONGFLAG ? -inc : inc;
		};
		let stopNote = false;
		let inc = incrementPerTick();

		for(let i = 0; i < numTicks; i++) {
			let updateInc = (chn.PitchEnv.flags & (D.ENV_ENABLED | D.ENV_FILTER)) === D.ENV_ENABLED;
			if(i >= portaStart) {
				this.processPitchSlides(channel, chn, i - portaStart);
				updateInc = true;
			}

			let period = chn.nPeriod;
			if(itEnvMode) snd['IncrementEnvelopePositions'](chn);
			if(updatePitchEnv) {
				[period] = snd['ProcessPitchFilterEnvelope'](chn, period);
				updateInc = true;
			}
			if(!itEnvMode) snd['IncrementEnvelopePositions'](chn);
			snd['ProcessInstrumentFade'](chn, 0);
			if(chn.dwFlags & D.CHN_ADLIB) continue;

			if(updateInc || settings.incChanged) {
				if(chn.m_CalculateFreq || chn.m_ReCalculateFreqOnFirstTick) {
					if(chn.HasCustomTuning()) {
						snd['vibratoFactor'] = 1;
						snd['arpeggioSteps'] = 0;
						snd['RecalcTuningFreq'](chn);
					}
					if(!chn.m_CalculateFreq) chn.m_ReCalculateFreqOnFirstTick = false;
					else chn.m_CalculateFreq = false;
				}
				chn.increment = snd['GetChannelIncrement'](chn, period, 0)[0];
				settings.incChanged = false;
				inc = incrementPerTick();
			}

			chn.position = BigInt.asIntN(64, chn.position + inc);
			if(chn.position < sampleEnd && !(chn.position < loopStart && inc < 0n)) continue;
			if(!(chn.dwFlags & D.CHN_LOOP) || !loopLength) {
				// Past sample end.
				stopNote = true;
				break;
			}
			// We exceeded the sample loop, go back to loop start.
			if(chn.dwFlags & D.CHN_PINGPONGLOOP) {
				if(chn.position < loopStart) {
					chn.position = (BigInt(chn.nLoopStart * 2) << 32n) - chn.position;
					chn.dwFlags ^= D.CHN_PINGPONGFLAG;
					inc = -inc;
				}
				const posInt = ((chn.posUInt() - chn.nLoopStart) >>> 0) % (loopLength * 2 - (snd.m_playBehaviour[D.kITPingPongMode] ? 1 : 0));
				const forward = posInt < loopLength;
				chn.setPosInt(forward ? chn.nLoopStart + posInt : chn.nLoopEnd - (posInt - loopLength));
				if(forward === ((chn.dwFlags & D.CHN_PINGPONGFLAG) !== 0)) {
					chn.dwFlags ^= D.CHN_PINGPONGFLAG;
					inc = -inc;
				}
			} else {
				const posInt = chn.posUInt();
				if(posInt >= chn.nLoopEnd) chn.setPosInt(chn.nLoopStart + ((posInt - chn.nLoopEnd) % loopLength));
			}
		}
		state.m_nTickCount = 0;

		if(stopNote) {
			chn.Stop();
			chn.nPortamentoDest = 0;
		}
		settings.ticksToRender = 0;
	}

	private processPitchSlides(channel: number, chn: ModChannel, tick: number): void {
		const { snd, state } = this;
		state.m_nTickCount = tick;
		chn.isFirstTick = tick === 0;
		const m = snd.Patterns[state.m_nPattern]!.get(state.m_nRow, channel);
		const { param } = m;
		let { command } = m;
		switch(m.volcmd) {
		case D.VOLCMD_TONEPORTAMENTO: {
			const [porta, clearEffectCommand] = snd.GetVolCmdTonePorta(m, 0);
			snd.TonePortamento(channel, porta);
			if(clearEffectCommand) command = D.CMD_NONE;
			break;
		}
		case D.VOLCMD_PORTAUP:
		case D.VOLCMD_PORTADOWN: {
			const slide = (m.vol << 2) & 0xFF, fineAsRegular = snd.m_playBehaviour[D.kITVolColFinePortamento] !== 0;
			if(snd.m_playBehaviour[D.kITDoublePortamentoSlides]) chn.nOldPortaUp = chn.nOldPortaDown = slide;
			if(m.volcmd === D.VOLCMD_PORTAUP) snd.PortamentoUp(channel, slide, fineAsRegular);
			else snd.PortamentoDown(channel, slide, fineAsRegular);
			break;
		}
		}
		switch(command) {
		case D.CMD_TONEPORTAMENTO: snd.TonePortamento(channel, param); break;
		case D.CMD_TONEPORTAVOL: snd.TonePortamento(channel, 0); break;
		case D.CMD_PORTAMENTOUP:
			if(param || snd.m_nType !== D.MOD_TYPE_MOD) snd.PortamentoUp(channel, param, false);
			break;
		case D.CMD_PORTAMENTODOWN:
			if(param || snd.m_nType !== D.MOD_TYPE_MOD) snd.PortamentoDown(channel, param, false);
			break;
		case D.CMD_MODCMDEX:
			if(!(param & 0x0F) && !(snd.m_nType & XMMT2)) break;
			if((param & 0xF0) === 0x10) snd.FinePortamentoUp(chn, param & 0x0F);
			else if((param & 0xF0) === 0x20) snd.FinePortamentoDown(chn, param & 0x0F);
			break;
		case D.CMD_XFINEPORTAUPDOWN:
			if((param & 0xF0) === 0x10) snd.ExtraFinePortamentoUp(chn, param & 0x0F);
			else if((param & 0xF0) === 0x20) snd.ExtraFinePortamentoDown(chn, param & 0x0F);
			break;
		case D.CMD_NOTESLIDEUP: snd.NoteSlide(chn, param, true, false); break;
		case D.CMD_NOTESLIDEDOWN: snd.NoteSlide(chn, param, false, false); break;
		case D.CMD_NOTESLIDEUPRETRIG: snd.NoteSlide(chn, param, true, true); break;
		case D.CMD_NOTESLIDEDOWNRETRIG: snd.NoteSlide(chn, param, false, true); break;
		}
		// A slide with duration is not restarted by this, but ends immediately on rows with a note.
		snd['ProcessAutoPitchSlides'](channel, 0);
	}

	globalVolSlide(chn: ModChannel, param: number, nonRowTicks: number): void {
		const { snd, state } = this, unit = snd.m_nType & GLOBALVOL_7BIT_FORMATS ? 2 : 4;
		if(snd.m_SongFlags & D.SONG_AUTO_GLOBALVOL) chn.setAutoSlide(AutoSlide.GlobalVolumeSlide, param !== 0);
		if(param) chn.nOldGlobalVolSlide = param;
		else param = chn.nOldGlobalVolSlide;

		const up = param >> 4, down = param & 0x0F;
		let slide: number;
		if(down === 0x0F && up) slide = up * unit;
		else if(up === 0x0F && down) slide = -down * unit;
		else if(up) slide = up * unit * nonRowTicks;
		else slide = -down * unit * nonRowTicks;
		state.m_nGlobalVolume = clamp(state.m_nGlobalVolume + slide, 0, 256);
	}
}

/**
 * Goes through the module without rendering it, to find out its length or to reach a position. There is one result for each
 * subsong that was played on the way; only with mode 'none' it is always a single one.
 */
export function getLength(snd: Player, adjustMode: number, target: LengthTarget): LengthResult[] {
	const adjust = (adjustMode & AdjustMode.Adjust) !== 0;
	const state = new PlayState();
	state.assign(snd.m_PlayState, adjust ? D.MAX_CHANNELS : snd.GetNumChannels());

	// The effect code works with the state of the module
	const { m_PlayState, m_opl, m_plugins, currentSequence } = snd;
	const sequence = snd.Sequences[target.sequence ?? currentSequence] ?? snd.Order;
	const memory = new LengthMemory(snd, sequence, state);
	const visitedRows = new RowVisitor(snd, sequence);
	snd.m_PlayState = state;
	snd.stateBeforeSeek = m_PlayState;
	snd.m_opl = null;
	snd.m_plugins = adjust ? m_plugins.map((plugin, i) => plugin && recordChanges(memory.changes, i)) : [];
	let results: LengthResult[];
	try {
		results = evaluate(snd, adjustMode, target, sequence, memory, visitedRows);
	} finally {
		snd.m_PlayState = m_PlayState;
		snd.stateBeforeSeek = null;
		snd.m_opl = m_opl;
		snd.m_plugins = m_plugins;
	}
	if(!adjust) return results;

	// Store final variables
	if(results[results.length - 1].targetReached || target.mode === 'none') {
		// Target found, or there is no target (i.e. play whole song)...
		snd.m_PlayState = state;
		state.ResetGlobalVolumeRamping();
		state.m_nNextRow = state.m_nRow;
		state.m_nFrameDelay = state.m_nPatternDelay = 0;
		state.m_nTickCount = D.TICKS_ROW_FINISHED;
		state.m_flags |= D.SONG_POSITIONCHANGED;
		m_opl?.Reset();
		for(let i = 0; i < snd.GetNumChannels(); i++) {
			const chn = state.Chn[i], { vol } = memory.chnSettings[i];
			if(vol !== 0xFF && adjustMode !== AdjustMode.SamplePositions) chn.nVolume = Math.min(vol, 64) * 4;
			if(m_opl && !(chn.dwFlags & (D.CHN_MUTE | D.CHN_SYNCMUTE)) && chn.pModSample && (chn.pModSample.uFlags & D.CHN_ADLIB)) {
				m_opl.Patch(i, chn.pModSample.adlib);
				m_opl.NoteCut(i);
			}
			chn.pCurrentSample = false;
		}
		// If there were any plugin commands or MIDI macros updating plugin parameters, update plugin parameters to their latest value.
		const byKey = ([a]: [number, unknown], [b]: [number, unknown]): number => a - b;
		for(const [slot, values] of [...memory.changes.parameters].sort(byKey)) {
			for(const [param, value] of [...values].sort(byKey)) m_plugins[slot]!.setParameter(param, value);
		}
		for(const [slot, ratio] of memory.changes.dryRatios) m_plugins[slot]!.dryRatio = ratio;
	} else if(adjustMode !== AdjustMode.OnSuccess) {
		// Target not found (e.g. when jumping to a hidden subsong), reset global variables...
		m_PlayState.m_nMusicSpeed = sequence.defaultSpeed;
		m_PlayState.m_nMusicTempo = sequence.defaultTempo;
		m_PlayState.m_nGlobalVolume = snd.m_nDefaultGlobalVolume;
	}
	// When adjusting the playback status, we will also want to update the visited rows according to the current position.
	snd.currentSequence = snd.Sequences.indexOf(sequence);
	snd.m_visitedRows.moveVisitedRowsFrom(visitedRows);
	return results;
}

function evaluate(snd: Player, adjustMode: number, target: LengthTarget, order: ModSequence, memory: LengthMemory, visitedRows: RowVisitor): LengthResult[] {
	const { state } = memory, { mode } = target;
	const numChannels = snd.GetNumChannels();
	const isPattern = (pat: number): boolean => snd.isPattern(pat);
	const hasSearchTarget = mode === 'position' || mode === 'seconds';
	const adjust = (adjustMode & AdjustMode.Adjust) !== 0, adjustSamplePos = adjustMode === AdjustMode.SamplePositions;
	const results: LengthResult[] = [];
	let allowedPatternLoopComplexity = DEFAULT_COMPLEXITY;

	// If sequence starts with some non-existent patterns, find a better start
	let { startOrder = 0, startRow = 0 } = target;
	while(startOrder < order.length && !isPattern(order.at(startOrder))) {
		startOrder++;
		startRow = 0;
	}
	const result: LengthResult = {
		duration: 0, targetReached: false, startOrder, startRow, endOrder: D.ORDERINDEX_INVALID, endRow: D.ROWINDEX_INVALID,
		restartOrder: D.ORDERINDEX_INVALID, restartRow: D.ROWINDEX_INVALID,
	};
	state.m_nNextRow = state.m_nRow = startRow;
	state.m_nNextOrder = state.m_nCurrentOrder = startOrder;

	if(adjustSamplePos && mode === 'position') {
		// If we know where to seek, we can directly rule out any channels on which a new note would be triggered right at the start.
		const pattern = snd.Patterns[order.at(target.order!)];
		for(let i = 0; pattern && target.row! < pattern.numRows && i < numChannels; i++) {
			const m = pattern.get(target.row!, i);
			if(m.note === D.NOTE_NOTECUT || m.note === D.NOTE_KEYOFF || (m.note === D.NOTE_FADE && snd.m_nInstruments)
				|| (m.isNote() && m.instr && !m.isTonePortamento())) {
				memory.chnSettings[i].ticksToRender = IGNORE_CHANNEL;
			}
		}
	}

	/** Unless a specific row is searched, continues at a pattern that has not been played yet. Returns false if there is nothing more to do. */
	const nextSubsong = (): boolean => {
		if(mode === 'none') return false;
		const ord = visitedRows.getFirstUnvisitedOrder();
		if(ord === null) {
			state.m_nNextOrder = D.ORDERINDEX_INVALID;
			state.m_nRow = D.ROWINDEX_INVALID;
			return false;
		}
		result.duration = memory.elapsedTime;
		results.push({ ...result });
		state.m_nNextOrder = result.startOrder = ord;
		state.m_nNextRow = state.m_nRow = result.startRow = 0;
		memory.reset();
		return true;
	};

	// If samples are being synced, force them to resync if tick duration changes
	let oldTickDuration = 0;
	let breakToRow = false;

	for(;;) {
		const ignoreRow = snd['NextRow'](breakToRow);

		// Time target reached.
		if(mode === 'seconds' && memory.elapsedTime >= target.seconds!) {
			result.targetReached = true;
			break;
		}

		// Check if pattern is valid
		state.m_nPattern = order.at(state.m_nCurrentOrder);
		state.m_nTickCount = 0;
		if(!isPattern(state.m_nPattern) && state.m_nPattern !== D.PATTERNINDEX_INVALID && mode === 'position' && state.m_nCurrentOrder === target.order) {
			// Early test: Target is inside +++ or non-existing pattern
			result.targetReached = true;
			break;
		}

		while(state.m_nPattern >= snd.Patterns.length) {
			// End of song?
			if(state.m_nPattern === D.PATTERNINDEX_INVALID || state.m_nCurrentOrder >= order.length) {
				if(state.m_nCurrentOrder === order.restartPos) break;
				state.m_nCurrentOrder = order.restartPos;
			} else {
				state.m_nCurrentOrder++;
			}
			state.m_nPattern = order.at(state.m_nCurrentOrder);
			state.m_nNextOrder = state.m_nCurrentOrder;
			if(!isPattern(state.m_nPattern) && visitedRows.visit(state.m_nCurrentOrder, 0, state.Chn, ignoreRow)) {
				if(!hasSearchTarget) {
					result.restartOrder = state.m_nCurrentOrder;
					result.restartRow = 0;
				}
				if(nextSubsong()) {
					state.m_nCurrentOrder = state.m_nNextOrder;
					state.m_nPattern = order.at(state.m_nCurrentOrder);
				}
				break;
			}
		}
		// There is nothing more to play
		if(state.m_nNextOrder === D.ORDERINDEX_INVALID) break;

		// Skip non-existing patterns
		if(!isPattern(state.m_nPattern)) {
			// If there isn't even a tune, we should probably stop here.
			if(state.m_nCurrentOrder === order.restartPos) {
				if(!nextSubsong()) break;
				continue;
			}
			state.m_nNextOrder = state.m_nCurrentOrder + 1;
			continue;
		}
		const pattern = snd.Patterns[state.m_nPattern]!;
		if(state.m_nRow >= pattern.numRows) state.m_nRow = 0;

		// Check whether target was reached.
		if(mode === 'position' && state.m_nCurrentOrder === target.order && state.m_nRow === target.row) {
			result.targetReached = true;
			break;
		}

		// If pattern loops are nested too deeply, they can cause an effectively infinite amount of loop evaluations to be generated.
		// As we don't want the user to wait forever, we bail out if the pattern loops are too complex.
		const tooComplex = mode !== 'seconds' && visitedRows.isTooComplex(allowedPatternLoopComplexity);
		if(tooComplex) {
			memory.elapsedTime = Infinity;
			// Decrease allowed complexity with each subsong, as this seems to be a malicious module
			if(allowedPatternLoopComplexity > 256) allowedPatternLoopComplexity >>= 1;
			visitedRows.resetComplexity();
		}
		if(visitedRows.visit(state.m_nCurrentOrder, state.m_nRow, state.Chn, ignoreRow) || tooComplex) {
			if(!hasSearchTarget) {
				result.restartOrder = state.m_nCurrentOrder;
				result.restartRow = state.m_nRow;
			}
			if(!nextSubsong()) break;
			continue;
		}

		result.endOrder = state.m_nCurrentOrder;
		result.endRow = state.m_nRow;

		// Update next position
		snd['SetupNextRow'](pattern.numRows);
		state.m_nCurrentRowsPerBeat = pattern.rowsPerBeat || snd.m_nDefaultRowsPerBeat;
		state.m_nCurrentRowsPerMeasure = pattern.rowsPerMeasure || snd.m_nDefaultRowsPerMeasure;
		if(ignoreRow) continue;

		readRow(snd, state);
		// This may change speed/tempo/global volume/next row
		state.m_globalScriptState.NextGlobalTick(state, snd);

		const numTicks = state.TicksOnRow();
		state.m_patLoopRow = state.m_breakRow = D.ROWINDEX_INVALID;
		state.m_posJump = D.ORDERINDEX_INVALID;
		for(let i = 0; i < numChannels; i++) processEffects(snd, memory, i, numTicks, adjust, adjustSamplePos);

		if(snd.m_globalScript.length) {
			for(state.m_nTickCount = 1; state.m_nTickCount < numTicks; state.m_nTickCount++) state.m_globalScriptState.NextGlobalTick(state, snd);
		}

		// Interpret F00 effect in XM files as "stop song"
		if(snd.m_nType === D.MOD_TYPE_XM && state.m_nMusicSpeed === XM_STOP_SONG_SPEED) {
			state.m_nNextRow = state.m_nRow;
			state.m_nNextOrder = state.m_nCurrentOrder;
			continue;
		}

		const tickDuration = snd['GetTickDuration'](state);
		const rowDuration = (tickDuration * numTicks) >>> 0;
		memory.elapsedTime += rowDuration / snd.m_nMixingFreq;
		state.m_lTotalSampleCount += rowDuration;
		if(adjustSamplePos) {
			for(let i = 0; i < numChannels; i++) syncChannel(snd, memory, i, numTicks, tickDuration, oldTickDuration);
		}
		oldTickDuration = tickDuration;
		breakToRow = snd.HandleNextRow(state, order, false);
	}

	// Now advance the sample positions for sample seeking on channels that are still playing
	if(adjustSamplePos) for(let i = 0; i < numChannels; i++) memory.renderChannel(i, oldTickDuration);

	if(result.targetReached) {
		result.restartOrder = state.m_nCurrentOrder;
		result.restartRow = state.m_nRow;
	}
	result.duration = memory.elapsedTime;
	results.push(result);
	return results;
}

const currentCell = new ModCommand();

/** Copies the pattern row to the channels and handles the effects that change the number of ticks on this row. */
function readRow(snd: Player, state: PlayState): void {
	const { m_playBehaviour: behaviour, m_nType: type } = snd, pattern = snd.Patterns[state.m_nPattern]!;
	for(let i = 0; i < snd.GetNumChannels(); i++) {
		const chn = state.Chn[i], cell = chn.rowCommand;
		const m = pattern.get(state.m_nRow, i, currentCell);
		chn.isFirstTick = true;
		// Not even effects are processed on muted S3M channels
		if(isEmpty(m) || (behaviour[D.kST3NoMutedChannels] && (snd.ChnSettings[i].dwFlags & D.CHN_MUTE))) {
			cell.clear();
			continue;
		}
		if(isPcNote(m.note)) {
			snd.m_plugins[m.instr - 1]?.setParameter(m.volcmd * 256 + m.vol, Math.fround((m.command * 256 + m.param) / 999));
			cell.clear();
			continue;
		}
		if(m.isNote()) chn.nNewNote = chn.nLastNote = m.note;
		else if(m.note > D.NOTE_MAX && behaviour[D.kITClearOldNoteAfterCut]) chn.nNewNote = D.NOTE_NONE;

		const ins = behaviour[D.kITEmptyNoteMapSlotIgnoreCell] && m.instr > 0 && m.instr <= snd.m_nInstruments ? snd.Instruments[m.instr] : null;
		if(ins && !ins.HasValidMIDIChannel()) {
			const note = cell.note !== D.NOTE_NONE ? m.note : chn.nNewNote;
			if(isNote(note) && ins.Keyboard[note - D.NOTE_MIN] === 0) {
				chn.nNewNote = chn.nLastNote = note;
				chn.nNewIns = m.instr;
				cell.clear();
				continue;
			}
		}

		cell.assign(m);
		const { param } = m;
		switch(m.command) {
		case D.CMD_SPEED:
			snd.SetSpeed(param);
			break;
		case D.CMD_TEMPO:
			// ProTracker MODs with VBlank timing: all Fxx parameters set the tick count. Regular tempo is handled later.
			if(behaviour[D.kMODVBlankTiming] && param !== 0) snd.SetSpeed(param);
			break;
		case D.CMD_S3MCMDEX:
			if(!param && (type & (D.MOD_TYPE_S3M | ITMPT))) cell.param = chn.nOldCmdEx;
			else chn.nOldCmdEx = param;
			if((param & 0xF0) === 0x60) {
				// Fine Pattern Delay
				state.m_nFrameDelay += param & 0x0F;
			} else if((param & 0xF0) === 0xE0 && !state.m_nPatternDelay) {
				// While Impulse Tracker *does* count S60 as a valid row delay (and thus ignores any other row delay commands on the right),
				// Scream Tracker 3 simply ignores such commands.
				if(type !== D.MOD_TYPE_S3M || (param & 0x0F) !== 0) state.m_nPatternDelay = 1 + (param & 0x0F);
			}
			break;
		case D.CMD_MODCMDEX:
			if((param & 0xF0) === 0xE0) state.m_nPatternDelay = 1 + (param & 0x0F);
			break;
		}
	}
}

/** Processes effects as far as they are relevant for the song length and, if `adjust` is set, for the state at the target position. */
function processEffects(snd: Player, memory: LengthMemory, nChn: number, numTicks: number, adjust: boolean, adjustSamplePos: boolean): void {
	const { state } = memory, { m_playBehaviour: behaviour, m_nType: type } = snd;
	const chn = state.Chn[nChn], cell = chn.rowCommand, settings = memory.chnSettings[nChn];
	const cellIsEmpty = isEmpty(cell);
	if(cellIsEmpty && !chn.autoSlide) return;
	const nonRowTicks = numTicks - Math.max(state.m_nPatternDelay, 1);
	let { command, param } = cell;

	if(adjust && !cellIsEmpty) {
		if(cell.instr) {
			chn.swapSampleIndex = chn.nNewIns = cell.instr;
			settings.vol = 0xFF;
		}
		if(cell.isNote()) {
			chn.RestorePanAndFilter();
			if(!adjustSamplePos || settings.ticksToRender === IGNORE_CHANNEL) {
				// Even if we don't intend to render anything on this channel, update instrument cutoff/resonance because it might override a Zxx effect evaluated earlier.
				const ins = chn.nNewIns && chn.nNewIns <= snd.m_nInstruments ? snd.Instruments[chn.nNewIns] : chn.pModInstrument;
				if(ins?.IsCutoffEnabled()) chn.nCutOff = ins.GetCutoff();
				if(ins?.IsResonanceEnabled()) chn.nResonance = ins.GetResonance();
				chn.autoSlide &= 1 << AutoSlide.GlobalVolumeSlide;
			}
		}

		// Update channel panning
		if(cell.isNote() || cell.instr) {
			const ins = chn.nNewIns <= snd.m_nInstruments ? snd.Instruments[chn.nNewIns] : null;
			if(ins && (ins.dwFlags & D.INS_SETPANNING)) chn.SetInstrumentPan(ins.nPan, snd);
			const smp = snd.GetSampleIndex(cell.note, chn.nNewIns);
			if(smp > 0 && (snd.Samples[smp].uFlags & D.CHN_PANNING)) chn.SetInstrumentPan(snd.Samples[smp].nPan, snd);
		}

		switch(cell.volcmd) {
		case D.VOLCMD_VOLUME:
			settings.vol = cell.vol;
			break;
		case D.VOLCMD_VOLSLIDEUP:
		case D.VOLCMD_VOLSLIDEDOWN:
			if(cell.vol !== 0) chn.nOldVolParam = cell.vol;
			break;
		case D.VOLCMD_TONEPORTAMENTO: {
			const [porta, clearEffectCommand] = snd.GetVolCmdTonePorta(cell, 0);
			snd.InitTonePortamento(chn, porta);
			if(clearEffectCommand) command = D.CMD_NONE;
			break;
		}
		}
	}

	switch(command) {
	case D.CMD_POSITIONJUMP:
		snd.PositionJump(state, nChn);
		break;
	case D.CMD_PATTERNBREAK: {
		const row = snd.PatternBreak(state, nChn, param);
		if(row !== D.ROWINDEX_INVALID) state.m_breakRow = row;
		break;
	}
	case D.CMD_TEMPO:
		if(!behaviour[D.kMODVBlankTiming]) {
			let tempo = snd.CalculateXParam(state.m_nPattern, state.m_nRow, nChn).value & 0xFFFF;
			if(type & (D.MOD_TYPE_S3M | ITMPT)) {
				if(tempo) chn.nOldTempo = tempo;
				else tempo = chn.nOldTempo;
			}
			if(tempo >= (type & (D.MOD_TYPE_MDL | D.MOD_TYPE_MED | D.MOD_TYPE_XM | D.MOD_TYPE_MOD) ? 1 : 32)) {
				if(behaviour[D.kMODTempoOnSecondTick]) state.m_flags &= ~D.SONG_FIRSTTICK;
				else state.m_flags |= D.SONG_FIRSTTICK;
				snd.SetTempo(tempo);
			} else {
				// Tempo Slide
				state.m_flags &= ~D.SONG_FIRSTTICK;
				for(let i = 0; i < nonRowTicks; i++) snd.SetTempo(tempo);
			}
		}
		break;
	case D.CMD_S3MCMDEX:
		if((param & 0xF0) === 0xB0) snd.PatternLoop(state, nChn, param & 0x0F);
		break;
	case D.CMD_MODCMDEX:
		if((param & 0xF0) === 0x60) snd.PatternLoop(state, nChn, param & 0x0F);
		break;
	}

	// The following calculations are not interesting if we just want to get the song length...
	// ...unless we're playing a Face The Music module with scripts that may modify the speed or tempo based on some volume or pitch variable
	if(!adjust && !snd.m_globalScript.length) return;

	snd['ResetAutoSlides'](chn);
	const globalVolChannel = state.Chn[behaviour[D.kPerChannelGlobalVolSlide] ? nChn : 0];

	switch(command) {
	case D.CMD_PORTAMENTOUP:
	case D.CMD_PORTAMENTODOWN:
		if(param) {
			// FT2 compatibility: Separate effect memory for all portamento commands
			const both = !behaviour[D.kFT2PortaUpDownMemory];
			if(both || command === D.CMD_PORTAMENTODOWN) chn.nOldPortaDown = param;
			if(both || command === D.CMD_PORTAMENTOUP) chn.nOldPortaUp = param;
		}
		break;
	case D.CMD_TONEPORTAMENTO:
		if(param) chn.portamentoSlide = param;
		break;
	case D.CMD_OFFSET:
		if(param) chn.oldOffset = param << 8;
		break;
	case D.CMD_VOLUMESLIDE:
	case D.CMD_TONEPORTAVOL:
		if(param) chn.nOldVolumeSlide = param;
		break;
	case D.CMD_AUTO_VOLUMESLIDE:
		snd['AutoVolumeSlide'](chn, param);
		break;
	case D.CMD_VOLUMEDOWN_ETX:
		snd['VolumeDownETX'](chn, param);
		break;
	case D.CMD_VOLUME:
		settings.vol = param;
		break;
	case D.CMD_VOLUME8:
		settings.vol = (param + 3) >> 2;
		break;
	case D.CMD_GLOBALVOLUME:
		if(!(type & GLOBALVOL_7BIT_FORMATS) && param < 128) param *= 2;
		// IT compatibility 16. ST3 and IT ignore out-of-range values
		if(param <= 128) state.m_nGlobalVolume = param * 2;
		else if(!(type & (ITMPT | D.MOD_TYPE_S3M))) state.m_nGlobalVolume = 256;
		globalVolChannel.setAutoSlide(AutoSlide.GlobalVolumeSlide, false);
		break;
	case D.CMD_GLOBALVOLSLIDE:
		memory.globalVolSlide(globalVolChannel, param, nonRowTicks);
		break;
	case D.CMD_CHANNELVOLUME:
		if(param <= 64) chn.nGlobalVol = param;
		break;
	case D.CMD_CHANNELVOLSLIDE: {
		if(param) chn.nOldChnVolSlide = param;
		else param = chn.nOldChnVolSlide;
		const up = param >> 4, down = param & 0x0F;
		let slide: number;
		if(down === 0x0F && up) slide = up;
		else if(up === 0x0F && down) slide = -down;
		else slide = (down ? -down : up) * nonRowTicks;
		chn.nGlobalVol = clamp(chn.nGlobalVol + slide, 0, 64);
		break;
	}
	case D.CMD_VOLUMEDOWN_DURATION:
		snd['ChannelVolumeDownWithDuration'](chn, param);
		break;
	case D.CMD_PANNING8:
		snd.Panning(chn, param, 8);
		break;
	case D.CMD_MODCMDEX:
		switch(param & 0xF0) {
		case 0x00: // LED filter
			for(let i = 0; i < snd.GetNumChannels(); i++) state.Chn[i].setFlag(D.CHN_AMIGAFILTER, !(param & 1));
			break;
		case 0x80:
			snd.Panning(chn, param & 0x0F, 4);
			break;
		case 0xF0: // Active macro
			chn.nActiveMacro = param & 0x0F;
			break;
		}
		break;
	case D.CMD_S3MCMDEX:
		switch(param & 0xF0) {
		case 0x80:
			snd.Panning(chn, param & 0x0F, 4);
			break;
		case 0x90: // Extended channel effects. Changing the play direction is handled when syncing the samples.
			if(param < 0x9E) snd.ExtendedChannelEffect(chn, param, state);
			break;
		case 0xA0: // High sample offset
			chn.nOldHiOffset = param & 0x0F;
			break;
		case 0xF0: // Active macro
			chn.nActiveMacro = param & 0x0F;
			break;
		}
		break;
	case D.CMD_XFINEPORTAUPDOWN:
		// ignore high offset in compatible mode
		if((param & 0xF0) === 0xA0 && !behaviour[D.kFT2RestrictXCommand]) chn.nOldHiOffset = param & 0x0F;
		break;
	case D.CMD_VIBRATOVOL:
		if(param) chn.nOldVolumeSlide = param;
		param = 0;
		snd.Vibrato(chn, param);
		break;
	case D.CMD_VIBRATO:
		snd.Vibrato(chn, param);
		break;
	case D.CMD_FINEVIBRATO:
		snd.FineVibrato(chn, param);
		break;
	case D.CMD_TREMOLO:
		snd.Tremolo(chn, param);
		break;
	case D.CMD_PANBRELLO:
		snd.Panbrello(chn, param);
		// Panbrello effect is permanent in compatible mode, so actually apply panbrello for the last tick of this row
		chn.nPanbrelloPos += chn.nPanbrelloSpeed * nonRowTicks;
		snd['ProcessPanbrello'](chn);
		break;
	case D.CMD_MIDI:
	case D.CMD_SMOOTHMIDI:
		snd['ProcessMIDIMacro'](nChn, false, (param < 0x80 ? snd.m_MidiCfg.SFx[chn.nActiveMacro] : snd.m_MidiCfg.Zxx[param & 0x7F]) ?? '', cell.param);
		break;
	}

	switch(cell.volcmd) {
	case D.VOLCMD_PANNING:
		snd.Panning(chn, cell.vol, 6);
		break;
	case D.VOLCMD_VIBRATOSPEED:
		// FT2 does not automatically enable vibrato with the "set vibrato speed" command
		if(behaviour[D.kFT2VolColVibrato]) chn.nVibratoSpeed = cell.vol & 0x0F;
		else snd.Vibrato(chn, (cell.vol << 4) & 0xFF);
		break;
	case D.VOLCMD_VIBRATODEPTH:
		snd.Vibrato(chn, cell.vol);
		break;
	}

	chn.isFirstTick = true;
	if(chn.isAutoSlide(AutoSlide.FineVolumeSlideUp) && command !== D.CMD_AUTO_VOLUMESLIDE) snd.FineVolumeUp(chn, 0, false);
	if(chn.isAutoSlide(AutoSlide.FineVolumeSlideDown) && command !== D.CMD_AUTO_VOLUMESLIDE) snd.FineVolumeDown(chn, 0, false);
	if(chn.isAutoSlide(AutoSlide.VolumeSlideSTK)) {
		for(let i = 0; i < numTicks; i++) {
			chn.isFirstTick = i === 0;
			snd.VolumeSlide(chn, 0);
		}
	}
	if(chn.isAutoSlide(AutoSlide.VolumeDownWithDuration)) {
		chn.volSlideDownRemain -= Math.min(chn.volSlideDownRemain, numTicks - 1);
		snd['ChannelVolumeDownWithDuration'](chn);
	}
	if(chn.isAutoSlide(AutoSlide.GlobalVolumeSlide) && command !== D.CMD_GLOBALVOLSLIDE) memory.globalVolSlide(chn, chn.nOldGlobalVolSlide, nonRowTicks);
	const modulationTicks = ((type & ITMPT) && !(snd.m_SongFlags & D.SONG_ITOLDEFFECTS) ? numTicks : nonRowTicks) * (behaviour[D.kITVibratoTremoloPanbrello] ? 4 : 1);
	if(command === D.CMD_VIBRATO || command === D.CMD_FINEVIBRATO || command === D.CMD_VIBRATOVOL || chn.isAutoSlide(AutoSlide.Vibrato)) {
		chn.nVibratoPos += chn.nVibratoSpeed * modulationTicks;
	}
	if(command === D.CMD_TREMOLO || chn.isAutoSlide(AutoSlide.Tremolo)) chn.nTremoloPos += chn.nTremoloSpeed * modulationTicks;

	if(behaviour[D.kST3EffectMemory] && command !== D.CMD_NONE && param !== 0) snd.UpdateS3MEffectMemory(chn, param);
}

/** Triggers new notes and applies the effects that influence the sample position, pitch or volume. */
function syncChannel(snd: Player, memory: LengthMemory, nChn: number, numTicks: number, tickDuration: number, oldTickDuration: number): void {
	const { state } = memory, { m_playBehaviour: behaviour, m_nType: type } = snd;
	const settings = memory.chnSettings[nChn], chn = state.Chn[nChn], m = chn.rowCommand;
	if(settings.ticksToRender === IGNORE_CHANNEL || (!chn.nPeriod && isEmpty(m))) return;
	/** Catches up with the ticks that have been postponed so far */
	const resync = (): void => memory.renderChannel(nChn, oldTickDuration);

	const paramHi = m.param >> 4, paramLo = m.param & 0x0F;
	const extended = isExtended(m.command);
	let startTick = 0;
	const porta = m.isTonePortamento();

	if(m.instr) chn.prevNoteOffset = 0;
	if(m.isNote()) {
		// If there's a portamento, the current channel increment mustn't be 0 in NoteChange()
		if(porta && settings.incChanged) chn.increment = snd['GetChannelIncrement'](chn, chn.nPeriod, 0)[0];
		const pan = chn.nPan;
		if(chn.nNewIns !== 0) snd.InstrumentChange(state, nChn, chn.nNewIns, porta, true);
		snd.NoteChange(chn, m.note, porta, true, false, D.CHANNELINDEX_INVALID);
		snd['HandleNoteChangeFilter'](chn);
		snd['HandleDigiSamplePlayDirection'](nChn);
		settings.incChanged = true;

		if(extended && paramHi === 0xD && paramLo < numTicks) startTick = paramLo;
		else if(m.command === D.CMD_DELAYCUT && paramHi < numTicks) startTick = paramHi;
		if(state.m_nPatternDelay > 1 && startTick !== 0 && (type & (D.MOD_TYPE_S3M | ITMPT))) {
			startTick += (state.m_nMusicSpeed + state.m_nFrameDelay) * (state.m_nPatternDelay - 1);
		}
		if(!porta) settings.ticksToRender = 0;

		// Panning commands have to be re-applied after a note change with potential pan change.
		if(m.command === D.CMD_PANNING8 || (extended && paramHi === 0x8) || m.volcmd === D.VOLCMD_PANNING) chn.nPan = pan;
	}

	if(m.isNote() || behaviour[D.kApplyOffsetWithoutNote]) {
		if(m.command === D.CMD_OFFSET) {
			if(!porta || !(type & (D.MOD_TYPE_XM | D.MOD_TYPE_DBM))) snd.ProcessSampleOffset(chn, nChn);
		} else if(m.command === D.CMD_OFFSETPERCENTAGE) {
			snd.SampleOffset(chn, muldiv(chn.nLength, m.param, 256));
		} else if(m.command === D.CMD_REVERSEOFFSET && chn.pModSample) {
			resync();
			snd['ReverseSampleOffset'](chn, m.param);
			startTick = state.m_nMusicSpeed - 1;
		} else if(m.volcmd === D.VOLCMD_OFFSET && chn.pModSample && !(chn.pModSample.uFlags & D.CHN_ADLIB) && m.vol <= chn.pModSample.cues.length) {
			if(m.vol !== 0) chn.oldOffset = chn.pModSample.cues[m.vol - 1];
			snd.SampleOffset(chn, chn.oldOffset);
		}
	}

	let stopNote = m.note === D.NOTE_KEYOFF || m.note === D.NOTE_NOTECUT || (m.note === D.NOTE_FADE && snd.m_nInstruments !== 0)
		|| (extended && paramHi === 0xC && paramLo < numTicks)
		|| (m.command === D.CMD_DELAYCUT && paramLo !== 0 && startTick + paramLo < numTicks)
		|| m.command === D.CMD_KEYOFF;

	if(m.command === D.CMD_VOLUME) chn.nVolume = m.param * 4;
	else if(m.command === D.CMD_VOLUME8) chn.nVolume = m.param;
	else if(m.volcmd === D.VOLCMD_VOLUME) chn.nVolume = m.vol * 4;

	// Some effects are too complicated to emulate, so stop the note instead.
	if(chn.pModSample && (m.command === D.CMD_ARPEGGIO || (m.command === D.CMD_MODCMDEX && (paramHi === 0x1 || paramHi === 0x2)))) stopNote = true;

	if(stopNote) {
		chn.Stop();
		settings.ticksToRender = 0;
		return;
	}
	if(oldTickDuration !== tickDuration && oldTickDuration !== 0) resync();

	switch(m.command) {
	case D.CMD_TONEPORTAVOL:
	case D.CMD_VOLUMESLIDE:
	case D.CMD_VIBRATOVOL:
		if(m.param || type !== D.MOD_TYPE_MOD) {
			// ST3 compatibility: Do not run combined slides (Kxy / Lxy) on first tick
			for(let i = behaviour[D.kS3MIgnoreCombinedFineSlides] ? 1 : 0; i < numTicks; i++) {
				chn.isFirstTick = i === 0;
				snd.VolumeSlide(chn, m.param);
			}
		}
		break;
	case D.CMD_MODCMDEX:
		if(paramLo || (type & XMMT2)) {
			chn.isFirstTick = true;
			if(paramHi === 0xA) snd.FineVolumeUp(chn, paramLo, false);
			else if(paramHi === 0xB) snd.FineVolumeDown(chn, paramLo, false);
		}
		break;
	case D.CMD_S3MCMDEX:
		if(m.param === 0x9E || m.param === 0x9F) {
			// Change play direction - other cases already handled above
			resync();
			snd.ExtendedChannelEffect(chn, m.param, state);
		} else if(paramHi === 0x7 && m.param >= 0x73) {
			chn.InstrumentControl(m.param, type);
		}
		break;
	case D.CMD_DIGIREVERSESAMPLE:
		snd['DigiBoosterSampleReverse'](chn, m.param);
		break;
	case D.CMD_FINETUNE:
	case D.CMD_FINETUNE_SMOOTH:
		resync();
		snd['SetFinetune'](chn, nChn, false);
		break;
	case D.CMD_AUTO_PORTAUP:
		chn.setAutoSlide(AutoSlide.PortamentoUp, m.param !== 0);
		chn.nOldPortaUp = m.param;
		break;
	case D.CMD_AUTO_PORTADOWN:
		chn.setAutoSlide(AutoSlide.PortamentoDown, m.param !== 0);
		chn.nOldPortaDown = m.param;
		break;
	case D.CMD_AUTO_PORTAUP_FINE:
		chn.setAutoSlide(AutoSlide.FinePortamentoUp, m.param !== 0);
		chn.nOldFinePortaUpDown = m.param;
		break;
	case D.CMD_AUTO_PORTADOWN_FINE:
		chn.setAutoSlide(AutoSlide.FinePortamentoDown, m.param !== 0);
		chn.nOldFinePortaUpDown = m.param;
		break;
	case D.CMD_AUTO_PORTAMENTO_FC:
		chn.setAutoSlide(AutoSlide.PortamentoFC, m.param !== 0);
		chn.nOldPortaUp = chn.nOldPortaDown = m.param;
		break;
	case D.CMD_TONEPORTA_DURATION:
		if(m.isNote()) snd['TonePortamentoWithDuration'](chn, m.param);
		break;
	}

	chn.isFirstTick = true;
	const hasMemory = behaviour[D.kITVolColMemory] !== 0;
	switch(m.volcmd) {
	case D.VOLCMD_FINEVOLUP:
		snd.FineVolumeUp(chn, m.vol, hasMemory);
		break;
	case D.VOLCMD_FINEVOLDOWN:
		snd.FineVolumeDown(chn, m.vol, hasMemory);
		break;
	case D.VOLCMD_VOLSLIDEUP:
	case D.VOLCMD_VOLSLIDEDOWN: {
		// IT Compatibility: Volume column volume slides have their own memory
		let vol = m.vol;
		if(vol === 0 && hasMemory) {
			vol = chn.nOldVolParam;
			if(vol === 0) break;
		}
		if(m.volcmd === D.VOLCMD_VOLSLIDEUP) vol = (vol << 4) & 0xFF;
		for(let i = 0; i < numTicks; i++) {
			chn.isFirstTick = i === 0;
			// IT Compatibility: Volume column volume slides must not propagate their memory to the regular effect column
			snd.VolumeSlide(chn, vol, behaviour[D.kITVolColNoSlidePropagation] !== 0);
		}
		break;
	}
	case D.VOLCMD_PLAYCONTROL:
		if(m.vol >= 2 && m.vol <= 4) resync();
		chn.PlayControl(m.vol);
		break;
	}
	if(chn.isPaused) return;

	if(m.isAnyPitchSlide() || (chn.autoSlide & PITCH_SLIDES)) {
		// Portamento needs immediate syncing, as the pitch changes on each tick
		const portaTick = settings.ticksToRender + startTick;
		settings.ticksToRender = (settings.ticksToRender + numTicks) >>> 0;
		memory.renderChannel(nChn, tickDuration, portaTick);
	} else {
		// Note delay combined with pattern delay can be longer than the row. The value wraps around, which may turn it into IGNORE_CHANNEL.
		settings.ticksToRender = (settings.ticksToRender + numTicks - startTick) >>> 0;
	}
}
