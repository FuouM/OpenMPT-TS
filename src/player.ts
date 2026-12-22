// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Sndmix.cpp: row and tick processing, envelopes, modulation and rendering.

import { type ModChannel, PlayState } from './channel.ts';
import * as D from './defs.ts';
import { EffectsEngine, XM2MODFineTune } from './effects.ts';
import type { ModCommand } from './modcommand.ts';
import { applyStereoSeparation, fillOffset, mixChannel } from './mixer.ts';
import { RowVisitor } from './rowvisitor.ts';
import * as T from './tables.ts';
import { clamp, idiv, muldiv, muldivr, saturateRoundUint32, toInt8 } from './util.ts';

const PRE_AMP_TABLE = [0x60, 0x60, 0x60, 0x70, 0x80, 0x88, 0x90, 0x98, 0xA0, 0xA4, 0xA8, 0xAC, 0xB0, 0xB4, 0xB8, 0xBC];
/** Default pre-amplification of the mixer. */
const MIXER_PRE_AMP = 128;
const VOLUME_RAMP_UP_MICROSECONDS = 363;
const VOLUME_RAMP_DOWN_MICROSECONDS = 952;
const FADE_SONG_MILLISECONDS = 100;
const INT32_MAX = 0x7FFFFFFF;
const RAMP_ONE = 1 << D.VOLUMERAMPPRECISION;

export class Player extends EffectsEngine {
	/** Interpolation used by samples that do not request a specific one. */
	srcMode: number = D.SRCMODE_SINC8LP;
	/** 0 = mono, 128 = unchanged, 256 = doubled difference between left and right. */
	stereoSeparation = 128;
	private m_nMixChannels = 0;
	private readonly mixBuffer = new Int32Array(D.MIXBUFFERSIZE * 2);

	private firstTick(): boolean { return (this.m_PlayState.m_flags & D.SONG_FIRSTTICK) !== 0; }
	private rampSamples(up: boolean): number {
		return muldivr(up ? VOLUME_RAMP_UP_MICROSECONDS : VOLUME_RAMP_DOWN_MICROSECONDS, this.m_nMixingFreq, 1000000);
	}

	// ---------------------------------------------------------------- Rendering

	/** Renders up to `count` frames of interleaved stereo. Returns less than that only if the song has ended. */
	render(out: Float32Array, count: number): number {
		const state = this.m_PlayState;
		let rendered = 0;
		while(rendered < count) {
			if(!this.prepareTick()) break;
			const chunk = Math.min(D.MIXBUFFERSIZE, state.m_nBufferCount, count - rendered);
			this.createStereoMix(chunk, true);
			if(this.m_PlayConfig.globalVolumeAppliesToMaster) this.ProcessGlobalVolume(chunk);
			if(this.stereoSeparation !== 128) applyStereoSeparation(this.mixBuffer, chunk, this.stereoSeparation);
			for(let i = 0, o = rendered * 2; i < chunk * 2; i++, o++) out[o] = Math.fround(this.mixBuffer[i]) / D.MIXING_SCALEF;
			rendered += chunk;
			state.m_nBufferCount -= chunk;
			state.m_lTotalSampleCount += chunk;
		}
		return rendered;
	}

	/** Clears all playback state, including the sound of the current notes, and returns to the start of the song. */
	resetPlayback(): void {
		this.restoreSamples();
		this.m_PlayState = new PlayState();
		this.m_nMixChannels = 0;
		this.m_dryLOfsVol = this.m_dryROfsVol = 0;
		this.ResetPlayPos();
	}

	/**
	 * Processes ticks without producing sound as long as they end before the given frame. Returns the new position.
	 * The last ticks are really mixed so that filters and volume ramps have settled.
	 */
	skipTo(targetFrame: number): number {
		const state = this.m_PlayState;
		const settleFrame = targetFrame - this.m_nMixingFreq / 4;
		while(this.prepareTick() && state.m_lTotalSampleCount + state.m_nBufferCount <= targetFrame) {
			const doMix = state.m_lTotalSampleCount + state.m_nBufferCount > settleFrame;
			while(state.m_nBufferCount > 0) {
				const chunk = Math.min(D.MIXBUFFERSIZE, state.m_nBufferCount);
				this.createStereoMix(chunk, doMix);
				if(this.m_PlayConfig.globalVolumeAppliesToMaster) this.ProcessGlobalVolume(chunk);
				state.m_nBufferCount -= chunk;
				state.m_lTotalSampleCount += chunk;
			}
		}
		return state.m_lTotalSampleCount;
	}

	/** Makes sure that there is something left to render. */
	private prepareTick(): boolean {
		const state = this.m_PlayState;
		if(state.m_flags & D.SONG_ENDREACHED) return false;
		if(state.m_nBufferCount > 0) return true;
		if((state.m_flags & D.SONG_FADINGSONG)) {
			state.m_flags |= D.SONG_ENDREACHED;
		} else if(!this.ReadNote()) {
			state.m_flags |= this.FadeSong(FADE_SONG_MILLISECONDS) ? D.SONG_FADINGSONG : D.SONG_ENDREACHED;
		}
		if(state.m_flags & D.SONG_ENDREACHED) {
			state.m_nTickCount = state.TicksOnRow();
			return false;
		}
		return true;
	}

	private createStereoMix(count: number, doMix: boolean): void {
		[this.m_dryROfsVol, this.m_dryLOfsVol] = fillOffset(this.mixBuffer, count, this.m_dryROfsVol, this.m_dryLOfsVol);
		const state = this.m_PlayState;
		for(let i = 0; i < this.m_nMixChannels; i++) {
			const ofs = mixChannel(this, state.Chn[state.ChnMix[i]], this.mixBuffer, count, doMix);
			if(ofs) {
				this.m_dryROfsVol = (this.m_dryROfsVol + ofs[0]) | 0;
				this.m_dryLOfsVol = (this.m_dryLOfsVol + ofs[1]) | 0;
			}
		}
	}

	private FadeSong(msec: number): boolean {
		const state = this.m_PlayState;
		const samples = Math.min(muldiv(msec, this.m_nMixingFreq, 1000), 0x100000);
		if(samples <= 0) return false;
		state.m_nBufferCount = samples;
		for(let i = 0; i < this.m_nMixChannels; i++) {
			const chn = state.Chn[state.ChnMix[i]];
			chn.newRightVol = chn.newLeftVol = 0;
			chn.leftRamp = idiv(-chn.leftVol * RAMP_ONE, samples);
			chn.rightRamp = idiv(-chn.rightVol * RAMP_ONE, samples);
			chn.rampLeftVol = chn.leftVol * RAMP_ONE;
			chn.rampRightVol = chn.rightVol * RAMP_ONE;
			chn.nRampLength = samples;
			chn.dwFlags |= D.CHN_VOLUMERAMP;
		}
		return true;
	}

	private ProcessGlobalVolume(count: number): void {
		const s = this.m_PlayState, buf = this.mixBuffer;
		if(s.m_lTotalSampleCount === 0) {
			s.m_nGlobalVolumeDestination = s.m_nGlobalVolume;
			s.m_nSamplesToGlobalVolRampDest = 0;
			s.m_nGlobalVolumeRampAmount = 0;
		} else if(s.m_nGlobalVolumeDestination !== s.m_nGlobalVolume) {
			const rampUp = s.m_nGlobalVolume > s.m_nGlobalVolumeDestination;
			s.m_nGlobalVolumeDestination = s.m_nGlobalVolume;
			s.m_nSamplesToGlobalVolRampDest = s.m_nGlobalVolumeRampAmount = this.rampSamples(rampUp);
		}
		let step = 0;
		if(s.m_nSamplesToGlobalVolRampDest > 0) {
			const delta = (s.m_nGlobalVolumeDestination << D.VOLUMERAMPPRECISION) - s.m_lHighResRampingGlobalVolume;
			step = idiv(delta, s.m_nSamplesToGlobalVolRampDest);
			if(this.m_nMixLevels === D.MixLevels.v1_17RC2) {
				const maxStep = Math.max(50, idiv(10000, s.m_nGlobalVolumeRampAmount + 1));
				while(Math.abs(step) > maxStep) {
					s.m_nSamplesToGlobalVolRampDest += s.m_nGlobalVolumeRampAmount;
					step = idiv(delta, s.m_nSamplesToGlobalVolRampDest);
				}
			}
		}
		// The products stay below 2^53, so truncating the quotient is exact.
		let i = 0;
		for(; i < count && s.m_nSamplesToGlobalVolRampDest > 0; i++) {
			s.m_lHighResRampingGlobalVolume += step;
			buf[i * 2] = (buf[i * 2] * s.m_lHighResRampingGlobalVolume) / (D.MAX_GLOBAL_VOLUME * RAMP_ONE);
			buf[i * 2 + 1] = (buf[i * 2 + 1] * s.m_lHighResRampingGlobalVolume) / (D.MAX_GLOBAL_VOLUME * RAMP_ONE);
			s.m_nSamplesToGlobalVolRampDest--;
		}
		if(i < count) {
			s.m_lHighResRampingGlobalVolume = s.m_nGlobalVolume << D.VOLUMERAMPPRECISION;
			if(s.m_nGlobalVolume !== D.MAX_GLOBAL_VOLUME) {
				for(let j = i * 2; j < count * 2; j++) buf[j] = (buf[j] * s.m_nGlobalVolume) / D.MAX_GLOBAL_VOLUME;
			}
		}
	}

	/**
	 * Runs `callback` with a fresh play state on the unmodified module, e.g. to measure its duration,
	 * and restores the current playback state afterwards.
	 */
	withFreshState<R>(callback: () => R): R {
		const saved = {
			state: this.m_PlayState, visited: this.m_visitedRows, repeat: this.m_nRepeatCount, mixChannels: this.m_nMixChannels,
			dryL: this.m_dryLOfsVol, dryR: this.m_dryROfsVol, dryRun: this.m_dryRun,
		};
		this.m_PlayState = new PlayState();
		this.m_visitedRows = new RowVisitor(this);
		this.m_nRepeatCount = 0;
		this.m_dryRun = true;
		try {
			this.ResetPlayPos();
			return callback();
		} finally {
			this.m_PlayState = saved.state;
			this.m_visitedRows = saved.visited;
			this.m_nRepeatCount = saved.repeat;
			this.m_nMixChannels = saved.mixChannels;
			this.m_dryLOfsVol = saved.dryL;
			this.m_dryROfsVol = saved.dryR;
			this.m_dryRun = saved.dryRun;
		}
	}

	/** Processes the next tick without looking at the samples. Returns its length in frames, or 0 at the song end. */
	protected processTickOnly(): number {
		if(!this.ProcessRow() || this.m_PlayState.m_nMusicTempo === 0) return 0;
		const frames = this.GetTickDuration(this.m_PlayState);
		this.m_PlayState.m_lTotalSampleCount += frames;
		return frames;
	}

	// ---------------------------------------------------------------- Rows

	private ProcessRow(): boolean {
		const s = this.m_PlayState, order = this.Order;
		while(++s.m_nTickCount >= s.TicksOnRow()) {
			const ignoreRow = this.NextRow((s.m_flags & D.SONG_BREAKTOROW) !== 0);
			const songEnd = order.length;
			const patternAt = (ord: number): number => {
				const pat = ord < order.length ? order.at(ord) : D.PATTERNINDEX_INVALID;
				return pat < this.Patterns.length && !this.isPattern(pat) ? D.PATTERNINDEX_SKIP : pat;
			};
			s.m_nPattern = patternAt(s.m_nCurrentOrder);
			while(s.m_nPattern >= this.Patterns.length) {
				if(s.m_nPattern === D.PATTERNINDEX_INVALID || s.m_nCurrentOrder >= songEnd) {
					// End of song: find the restart position
					let restart = order.restartPos;
					if(restart === 0 && s.m_nCurrentOrder <= songEnd && s.m_nCurrentOrder > 0) {
						// Subtune detection: restart after the previous separator
						for(let ord = s.m_nCurrentOrder - 1; ord > 0; ord--) {
							if(order.at(ord) === D.PATTERNINDEX_INVALID) {
								restart = ord + 1;
								break;
							}
						}
					}
					s.m_nCurrentOrder = restart;
					s.m_flags &= ~D.SONG_BREAKTOROW;
					while(s.m_nCurrentOrder < order.length && order.at(s.m_nCurrentOrder) === D.PATTERNINDEX_SKIP) s.m_nCurrentOrder++;
					if(s.m_nCurrentOrder >= order.length || !this.isPattern(order.at(s.m_nCurrentOrder))) {
						this.m_visitedRows.initialize();
						return false;
					}
				} else {
					s.m_nCurrentOrder++;
				}
				s.m_nPattern = patternAt(s.m_nCurrentOrder);
			}
			s.m_nNextOrder = s.m_nCurrentOrder;

			const pattern = this.Patterns[s.m_nPattern];
			if(!pattern) return false;
			if(s.m_nRow >= pattern.numRows) s.m_nRow = 0;

			if(this.m_visitedRows.visit(s.m_nCurrentOrder, s.m_nRow, s.Chn, ignoreRow)) {
				this.m_visitedRows.initialize();
				if(!this.m_nRepeatCount) return false;
				if(this.m_nRepeatCount > 0) this.m_nRepeatCount--;
				// Forget all but the current row
				this.m_visitedRows.visit(s.m_nCurrentOrder, s.m_nRow, s.Chn, ignoreRow);
			}

			this.SetupNextRow(pattern.numRows);
			for(let i = 0; i < this.GetNumChannels(); i++) this.startRow(s.Chn[i], pattern.get(s.m_nRow, i));

			s.m_nCurrentRowsPerBeat = pattern.rowsPerBeat || this.m_nDefaultRowsPerBeat;
			s.m_nCurrentRowsPerMeasure = pattern.rowsPerMeasure || this.m_nDefaultRowsPerMeasure;
			if(!ignoreRow) break;
			s.m_nTickCount = s.m_nMusicSpeed;
		}
		if(!s.m_nMusicSpeed) s.m_nMusicSpeed = 1;
		if(s.m_nTickCount) {
			s.m_flags &= ~D.SONG_FIRSTTICK;
			if(this.m_nType !== D.MOD_TYPE_XM && (this.m_nType !== D.MOD_TYPE_MOD || (this.m_SongFlags & D.SONG_PT_MODE))
				&& s.m_nTickCount < s.TicksOnRow() && s.m_nTickCount % (s.m_nMusicSpeed + s.m_nFrameDelay) === 0) {
				// Repeated rows of a pattern delay
				s.m_flags |= D.SONG_FIRSTTICK;
			}
		} else {
			s.m_flags |= D.SONG_FIRSTTICK;
			s.m_flags &= ~D.SONG_BREAKTOROW;
		}
		return this.ProcessEffects();
	}

	private startRow(chn: ModChannel, m: ModCommand): void {
		const last = chn.rowCommand;
		if(this.behaviour(D.KST3PortaAfterArpeggio) && chn.nCommand === D.CMD_ARPEGGIO
			&& (m.command === D.CMD_PORTAMENTOUP || m.command === D.CMD_PORTAMENTODOWN)) {
			// In ST3, a portamento immediately following an arpeggio continues where the arpeggio left off.
			chn.nPeriod = this.GetPeriodFromNote(chn.nArpeggioLastNote, chn.nFineTune, chn.nC5Speed);
		}
		if(this.behaviour(D.kMODOutOfRangeNoteDelay) && !m.isNote() && last.isNote()
			&& last.command === D.CMD_MODCMDEX && (last.param & 0xF0) === 0xD0 && (last.param & 0x0F) >= this.m_PlayState.m_nMusicSpeed) {
			// In ProTracker, a note triggered by an out-of-range note delay can be heard on the next row.
			chn.nPeriod = this.GetPeriodFromNote(last.note, chn.nFineTune, 0);
		}
		if(this.behaviour(D.kST3TonePortaWithAdlibNote) && !m.isNote() && (chn.dwFlags & D.CHN_ADLIB) && chn.nPortamentoDest
			&& last.isNote() && last.isTonePortamento()) {
			chn.nPeriod = chn.nPortamentoDest;
		}
		if(this.behaviour(D.kMODTempoOnSecondTick) && !this.behaviour(D.kMODVBlankTiming) && this.m_PlayState.m_nMusicSpeed === 1 && last.command === D.CMD_TEMPO) {
			// ProTracker sets the tempo after the first tick.
			this.m_PlayState.m_nMusicTempo = Math.max(1, last.param) * D.TEMPO_FRACT;
		}
		chn.rightVol = chn.newRightVol;
		chn.leftVol = chn.newLeftVol;
		chn.dwFlags &= ~(D.CHN_VIBRATO | D.CHN_TREMOLO);
		if(!this.behaviour(D.kITVibratoTremoloPanbrello)) chn.nPanbrelloOffset = 0;
		chn.nCommand = D.CMD_NONE;
		chn.rowCommand.assign(m);
	}

	/** Returns whether the row is only processed for its effects on the loop state. */
	private NextRow(breakRow: boolean): boolean {
		const s = this.m_PlayState;
		// When having an "EEx" effect on the same row as a "Dxx" jump, the target row is not played in ProTracker.
		const ignoreRow = s.m_nPatternDelay > 1 && breakRow && this.m_nType === D.MOD_TYPE_MOD;
		if((s.m_nNextRow === 0 || breakRow) && this.m_nType === D.MOD_TYPE_S3M) {
			for(let i = 0; i < this.GetNumChannels(); i++) s.Chn[i].nPatternLoop = 0;
		}
		s.m_nPatternDelay = 0;
		s.m_nFrameDelay = 0;
		s.m_nTickCount = 0;
		s.m_nRow = s.m_nNextRow;
		s.m_nCurrentOrder = s.m_nNextOrder;
		return ignoreRow;
	}

	private SetupNextRow(numRows: number): void {
		const s = this.m_PlayState;
		s.m_nNextRow = s.m_nRow + 1;
		if(s.m_nNextRow < numRows) return;
		s.m_nNextOrder = s.m_nCurrentOrder + 1;
		s.m_nNextRow = 0;
		if(this.behaviour(D.kFT2LoopE60Restart)) {
			// FT2 starts the next pattern on the row of the last E60 command
			s.m_nNextRow = s.m_nextPatStartRow;
			s.m_nextPatStartRow = 0;
		}
	}

	// ---------------------------------------------------------------- Modulation

	private GetVibratoDelta(type: number, position: number): number {
		if(this.behaviour(D.kITVibratoTremoloPanbrello)) {
			position &= 0xFF;
			switch(type & 0x03) {
			case 1: return 64 - ((position + 1) >> 1);
			case 2: return position < 128 ? 64 : 0;
			case 3: return this.random(7) - 0x40;
			default: return T.ITSinusTable[position];
			}
		}
		position &= 0x3F;
		switch(type & 0x03) {
		case 1: return (position < 32 ? 0 : 255) - position * 4;
		case 2: return position < 32 ? 127 : -127;
		case 3: return T.ModRandomTable[position];
		default: return T.ModSinusTable[position];
		}
	}

	private ProcessPanningSwing(chn: ModChannel): void {
		if(this.behaviour(D.kITSwingBehaviour) || this.behaviour(D.kMPTOldSwingBehaviour)) {
			chn.nRealPan = clamp(chn.nPan + chn.nPanSwing, 0, 256);
		} else {
			chn.nRealPan = chn.nPan = clamp(chn.nPan + chn.nPanSwing, 0, 256);
			chn.nPanSwing = 0;
		}
	}

	private ProcessTremolo(chn: ModChannel, vol: number): number {
		const firstTick = this.firstTick();
		if(!(chn.dwFlags & D.CHN_TREMOLO) || ((this.m_SongFlags & D.SONG_PT_MODE) && firstTick)) return vol;
		const it = this.behaviour(D.kITVibratoTremoloPanbrello);
		if(vol > 0 || it) {
			const attenuation = this.UseFinetuneAndTranspose() || it ? 5 : 6;
			let delta = this.GetVibratoDelta(chn.nTremoloType, chn.nTremoloPos);
			if((chn.nTremoloType & 0x03) === 1 && this.behaviour(D.kFT2MODTremoloRampWaveform)) {
				// FT2 and ProTracker compatibility: tremolo ramp down / triangle implementation is weird and affected by the vibrato position.
				let ramp = (chn.nTremoloPos * 4) & 0x7F;
				let vibPos = chn.nVibratoPos;
				if(!firstTick && (chn.dwFlags & D.CHN_VIBRATO)) vibPos += chn.nVibratoSpeed;
				if((vibPos & 0x3F) >= 32) ramp ^= 0x7F;
				delta = (chn.nTremoloPos & 0x3F) >= 32 ? -ramp : ramp;
			}
			vol += idiv(delta * chn.nTremoloDepth, 1 << attenuation);
		}
		if(!firstTick || (this.m_nType === D.MOD_TYPE_IT && !(this.m_SongFlags & D.SONG_ITOLDEFFECTS))) {
			// IT compatibility: IT has different tremolo tables
			chn.nTremoloPos += it ? 4 * chn.nTremoloSpeed : chn.nTremoloSpeed;
		}
		return vol;
	}

	private ProcessTremor(chn: ModChannel, vol: number): number {
		const firstTick = this.firstTick();
		if(this.behaviour(D.kFT2Tremor)) {
			// FT2 compatibility: weird XM tremor. The high bit is set while tremor has been active before.
			if(chn.nTremorCount & 0x80) {
				if(!firstTick && chn.nCommand === D.CMD_TREMOR) {
					chn.nTremorCount &= ~0x20;
					if(chn.nTremorCount === 0x80) chn.nTremorCount = (chn.nTremorParam >> 4) | 0xC0;
					else if(chn.nTremorCount === 0xC0) chn.nTremorCount = (chn.nTremorParam & 0x0F) | 0x80;
					else chn.nTremorCount--;
					chn.dwFlags |= D.CHN_FASTVOLRAMP;
				}
				if((chn.nTremorCount & 0xE0) === 0x80) vol = 0;
			}
		} else if(chn.nCommand === D.CMD_TREMOR) {
			if(this.behaviour(D.kITTremor)) {
				if((chn.nTremorCount & 0x80) && chn.nLength) {
					if(chn.nTremorCount === 0x80) chn.nTremorCount = (chn.nTremorParam >> 4) | 0xC0;
					else if(chn.nTremorCount === 0xC0) chn.nTremorCount = (chn.nTremorParam & 0x0F) | 0x80;
					else chn.nTremorCount--;
				}
				if((chn.nTremorCount & 0xC0) === 0x80) vol = 0;
			} else {
				let ontime = chn.nTremorParam >> 4;
				let n = ontime + (chn.nTremorParam & 0x0F);
				if(this.m_nType !== D.MOD_TYPE_IT || (this.m_SongFlags & D.SONG_ITOLDEFFECTS)) {
					n += 2;
					ontime++;
				}
				let count = chn.nTremorCount;
				if(this.m_nType !== D.MOD_TYPE_XM) {
					if(count >= n) count = 0;
					if(count >= ontime) vol = 0;
					chn.nTremorCount = count + 1;
				} else {
					if(!firstTick) chn.nTremorCount = count + 1;
					else if(count > 0) count--;
					if(count % n >= ontime) vol = 0;
				}
			}
			chn.dwFlags |= D.CHN_FASTVOLRAMP;
		}
		return vol;
	}

	private IsEnvelopeProcessed(chn: ModChannel, env: number): boolean {
		if(!chn.pModInstrument) return false;
		const insEnv = chn.pModInstrument.GetEnvelope(env);
		const playIfPaused = this.behaviour(D.kITEnvelopePositionHandling) || this.behaviour(D.kFT2PanSustainRelease);
		return ((chn.GetEnvelope(env).flags & D.ENV_ENABLED) !== 0 || ((insEnv.dwFlags & D.ENV_ENABLED) !== 0 && playIfPaused)) && !insEnv.empty();
	}

	/** Position in an envelope. With IT's position handling, position 0 means that it has not started yet (-1 here). */
	private envelopePosition(position: number): number {
		return this.behaviour(D.kITEnvelopePositionHandling) ? position - 1 : position;
	}

	private ProcessVolumeEnvelope(chn: ModChannel, vol: number): number {
		if(!this.IsEnvelopeProcessed(chn, D.ENV_VOLUME)) return vol;
		const pos = this.envelopePosition(chn.VolEnv.nEnvPosition);
		if(pos < 0) return vol;
		const env = chn.pModInstrument!.VolEnv;
		let val = env.GetValueFromPosition(pos, 256);
		if(env.nReleaseNode !== D.ENV_RELEASE_NODE_UNSET && chn.VolEnv.nEnvValueAtReleaseJump !== D.NOT_YET_RELEASED) {
			const atJump = chn.VolEnv.nEnvValueAtReleaseJump;
			const node = env.nodes[env.nReleaseNode];
			const atNode = node.value * 4;
			if(pos === node.tick) val = atNode;
			if(this.behaviour(D.kLegacyReleaseNode)) val = atJump + (val - atNode) * 2;
			else val = atNode > 0 ? idiv(atJump * val, atNode) : 0;
		}
		return idiv(vol * clamp(val, 0, 512), 256);
	}

	private ProcessPanningEnvelope(chn: ModChannel): void {
		if(!this.IsEnvelopeProcessed(chn, D.ENV_PANNING)) return;
		const pos = this.envelopePosition(chn.PanEnv.nEnvPosition);
		if(pos < 0) return;
		const val = chn.pModInstrument!.PanEnv.GetValueFromPosition(pos, 64) - 32;
		const pan = chn.nRealPan;
		chn.nRealPan = clamp(pan + idiv(val * (pan >= 128 ? 256 - pan : pan), 32), 0, 256);
	}

	/** Returns the new period. */
	private ProcessPitchFilterEnvelope(chn: ModChannel, period: number): number {
		if(!this.IsEnvelopeProcessed(chn, D.ENV_PITCH)) return period;
		const filter = (chn.PitchEnv.flags & D.ENV_FILTER) !== 0;
		const pos = this.envelopePosition(chn.PitchEnv.nEnvPosition);
		if(pos < 0) {
			if(this.behaviour(D.kITStoppedFilterEnvAtStart) && filter) this.SetupChannelFilter(chn, !(chn.dwFlags & D.CHN_FILTER), 0);
			return period;
		}
		const val = chn.pModInstrument!.PitchEnv.GetValueFromPosition(pos, 512) - 256;
		if(filter) {
			this.SetupChannelFilter(chn, !(chn.dwFlags & D.CHN_FILTER), val);
			return period;
		}
		const up = val >= 0 === this.PeriodsAreFrequencies();
		return muldiv(period, (up ? T.LinearSlideUpTable : T.LinearSlideDownTable)[Math.min(Math.abs(val), 255)], 65536);
	}

	private IncrementEnvelopePosition(chn: ModChannel, envType: number): void {
		const chnEnv = chn.GetEnvelope(envType);
		if(!chn.pModInstrument || !(chnEnv.flags & D.ENV_ENABLED)) return;
		const env = chn.pModInstrument.GetEnvelope(envType);
		if(env.empty()) return;
		const nodes = env.nodes, last = nodes[nodes.length - 1];
		const itStyle = this.behaviour(D.kITEnvelopePositionHandling);
		let position = chnEnv.nEnvPosition + (itStyle ? 0 : 1);
		let endReached = false;

		if(!itStyle) {
			// FT2-style envelope processing
			if(env.dwFlags & D.ENV_LOOP) {
				let end = nodes[env.nLoopEnd].tick;
				if(this.m_nType !== D.MOD_TYPE_XM) end++;
				// FT2 compatibility: if the sustain point is at the loop end and the sustain loop has been released, don't loop anymore.
				const escapeLoop = env.nLoopEnd === env.nSustainEnd && (env.dwFlags & D.ENV_SUSTAIN) && (chn.dwFlags & D.CHN_KEYOFF) && this.behaviour(D.kFT2EnvelopeEscape);
				if(position === end && !escapeLoop) position = nodes[env.nLoopStart].tick;
			}
			if((env.dwFlags & D.ENV_SUSTAIN) && !(chn.dwFlags & D.CHN_KEYOFF)) {
				if(position === nodes[env.nSustainEnd].tick + 1) {
					position = nodes[env.nSustainStart].tick;
					// FT2 compatibility: if the panning envelope reaches its sustain point before key-off, it stops there forever.
					if(this.behaviour(D.kFT2PanSustainRelease) && envType === D.ENV_PANNING) chnEnv.flags &= ~D.ENV_ENABLED;
				}
			} else if(position > last.tick) {
				position = last.tick;
				endReached = true;
			}
		} else {
			// IT envelope processing. Uses the key-off state of the previous tick.
			let start: number, end: number;
			if((env.dwFlags & D.ENV_SUSTAIN) && !(chn.dwOldFlags & D.CHN_KEYOFF)
				&& (chnEnv.nEnvValueAtReleaseJump === D.NOT_YET_RELEASED || this.behaviour(D.kReleaseNodePastSustainBug))) {
				start = nodes[env.nSustainStart].tick;
				end = nodes[env.nSustainEnd].tick + 1;
			} else if(env.dwFlags & D.ENV_LOOP) {
				start = nodes[env.nLoopStart].tick;
				end = nodes[env.nLoopEnd].tick + 1;
			} else {
				start = end = last.tick;
				if(position > end) endReached = true;
			}
			if(position >= end) position = start;
		}

		if(envType === D.ENV_VOLUME && endReached) {
			const isIT = this.m_nType === D.MOD_TYPE_IT;
			if(isIT || (chn.dwFlags & D.CHN_KEYOFF)) chn.dwFlags |= D.CHN_NOTEFADE;
			if(last.value === 0 && (chn.nMasterChn > 0 || isIT)) {
				// Stop channel if the last envelope node is silent anyway.
				chn.dwFlags |= D.CHN_NOTEFADE;
				chn.nFadeOutVol = 0;
				chn.nRealVolume = 0;
				chn.nCalcVolume = 0;
			}
		}
		chnEnv.nEnvPosition = position + (itStyle ? 1 : 0);
	}

	private IncrementEnvelopePositions(chn: ModChannel): void {
		this.IncrementEnvelopePosition(chn, D.ENV_VOLUME);
		this.IncrementEnvelopePosition(chn, D.ENV_PANNING);
		this.IncrementEnvelopePosition(chn, D.ENV_PITCH);
	}

	private ProcessInstrumentFade(chn: ModChannel, vol: number): number {
		if(!(chn.dwFlags & D.CHN_NOTEFADE) || !chn.pModInstrument) return vol;
		const fadeout = chn.pModInstrument.nFadeOut;
		if(fadeout) {
			chn.nFadeOutVol = Math.max(0, chn.nFadeOutVol - fadeout * 2);
			return idiv(vol * chn.nFadeOutVol, 65536);
		}
		return chn.nFadeOutVol ? vol : 0;
	}

	private ProcessPanbrello(chn: ModChannel): void {
		let delta = chn.nPanbrelloOffset;
		if(chn.rowCommand.command === D.CMD_PANBRELLO) {
			const pos = this.behaviour(D.kITVibratoTremoloPanbrello) ? chn.nPanbrelloPos : (chn.nPanbrelloPos + 0x10) >> 2;
			delta = this.GetVibratoDelta(chn.nPanbrelloType, pos);
			// IT compatibility: sample-and-hold style random panbrello (tremolo and vibrato don't use this mechanism in IT)
			if(this.behaviour(D.kITSampleAndHoldPanbrello) && chn.nPanbrelloType === 3) {
				if(chn.nPanbrelloPos === 0 || chn.nPanbrelloPos >= chn.nPanbrelloSpeed) {
					chn.nPanbrelloPos = 0;
					chn.nPanbrelloRandomMemory = delta;
				}
				chn.nPanbrelloPos++;
				delta = chn.nPanbrelloRandomMemory;
			} else {
				chn.nPanbrelloPos += chn.nPanbrelloSpeed;
			}
			// IT compatibility: panbrello effect is active until next note or panning command.
			if(this.behaviour(D.kITPanbrelloHold)) chn.nPanbrelloOffset = toInt8(delta);
		}
		if(delta) chn.nRealPan = clamp(idiv(delta * chn.nPanbrelloDepth + 2, 8) + chn.nRealPan, 0, 256);
	}

	private ProcessArpeggio(chn: ModChannel, period: number): number {
		const s = this.m_PlayState;
		if(chn.nCommand === D.CMD_ARPEGGIO) {
			if(this.behaviour(D.kITArpeggio)) {
				// IT playback compatibility
				const tick = s.m_nTickCount % (s.m_nMusicSpeed + s.m_nFrameDelay);
				if(chn.nArpeggio !== 0) {
					const step = tick % 3;
					const ratio = step === 1 ? T.LinearSlideUpTable[(chn.nArpeggio >> 4) * 16] : step === 2 ? T.LinearSlideUpTable[(chn.nArpeggio & 0x0F) * 16] : 65536;
					return this.PeriodsAreFrequencies() ? muldivr(period, ratio, 65536) : muldivr(period, 65536, ratio);
				}
			} else if(this.behaviour(D.kFT2Arpeggio)) {
				// FastTracker 2: swedish tracker logic (TM) arpeggio
				if(!this.firstTick()) {
					let pos = s.m_nMusicSpeed - (s.m_nTickCount % s.m_nMusicSpeed);
					// The fact that arpeggio behaves differently at 16 ticks/row or more is that the arpeggio offset table only has 16 entries in FT2.
					pos = pos > 16 ? 2 : pos === 16 ? 0 : pos % 3;
					if(pos !== 0) {
						const note = this.GetNoteFromPeriod(period, chn.nFineTune, chn.nC5Speed) + (pos === 1 ? chn.nArpeggio >> 4 : chn.nArpeggio & 0x0F);
						period = this.GetPeriodFromNote(note, chn.nFineTune, chn.nC5Speed);
						// FT2 compatibility: FT2 has a different note limit for arpeggio.
						if(note >= 108 + D.NOTE_MIN) period = Math.max(period, this.GetPeriodFromNote(108 + D.NOTE_MIN, 0, chn.nC5Speed));
					}
				}
			} else {
				// Other trackers
				const step = s.m_nTickCount % 3;
				let note = this.m_nType !== D.MOD_TYPE_MOD ? chn.nNote : this.GetNoteFromPeriod(period, chn.nFineTune, chn.nC5Speed);
				if(step === 1) note += chn.nArpeggio >> 4;
				else if(step === 2) note += chn.nArpeggio & 0x0F;
				if(note !== chn.nNote || this.behaviour(D.KST3PortaAfterArpeggio)) {
					if(this.m_SongFlags & D.SONG_PT_MODE) {
						// Weird arpeggio wrap-around in ProTracker
						if(note === D.NOTE_MIDDLEC + 24) return 65536;
						if(note > D.NOTE_MIDDLEC + 24) note -= 37;
					}
					period = this.GetPeriodFromNote(note, chn.nFineTune, chn.nC5Speed);
					// The arpeggio note offset remains effective after the end of the current row in ScreamTracker 3.
					if(this.behaviour(D.KST3PortaAfterArpeggio)) chn.nArpeggioLastNote = note;
				}
			}
		} else if(chn.rowCommand.command === D.CMD_HMN_MEGA_ARP) {
			const note = this.GetNoteFromPeriod(period, chn.nFineTune, chn.nC5Speed) + T.HisMastersNoiseMegaArp[chn.rowCommand.param & 0x0F][chn.nArpeggio & 0x0F];
			chn.nArpeggio++;
			period = this.GetPeriodFromNote(note & 0xFF, chn.nFineTune, chn.nC5Speed);
		}
		return period;
	}

	private ProcessVibrato(chn: ModChannel, period: number): number {
		if(!(chn.dwFlags & D.CHN_VIBRATO)) return period;
		const firstTick = this.firstTick(), isIT = this.m_nType === D.MOD_TYPE_IT;
		const itTables = this.behaviour(D.kITVibratoTremoloPanbrello), oldEffects = (this.m_SongFlags & D.SONG_ITOLDEFFECTS) !== 0;
		const advance = !firstTick || (isIT && !oldEffects);
		// IT compatibility: IT has different vibrato tables
		if(advance && itTables) chn.nVibratoPos += 4 * chn.nVibratoSpeed;
		let delta = this.GetVibratoDelta(chn.nVibratoType, chn.nVibratoPos);
		if((this.m_SongFlags & D.SONG_PT_MODE) && firstTick) {
			// ProTracker doesn't apply vibrato on the first tick.
			return period;
		} else if(this.UseFinetuneAndTranspose() && (chn.nVibratoType & 0x03) === 1) {
			// FT2 compatibility: vibrato ramp down table is upside down.
			delta = -delta;
		}
		let depth: number;
		if(itTables) {
			// Old IT vibrato is twice as deep, and in the opposite direction.
			depth = oldEffects ? 5 : 6;
			if(!oldEffects) delta = -delta;
		} else {
			depth = this.m_SongFlags & D.SONG_S3MOLDVIBRATO ? 5 : isIT && !oldEffects ? 7 : 6;
			// ST3 compatibility: do not distinguish between vibrato types in effect memory.
			if(this.behaviour(D.kST3VibratoMemory) && chn.rowCommand.command === D.CMD_FINEVIBRATO) depth += 2;
		}
		period = this.DoFreqSlide(chn, period, idiv(-delta * chn.nVibratoDepth, 1 << depth));
		if(advance && !itTables) chn.nVibratoPos += chn.nVibratoSpeed;
		return period;
	}

	/** Returns the new period and its fractional part. */
	private ProcessSampleAutoVibrato(chn: ModChannel, period: number): [period: number, frac: number] {
		const smp = chn.pModSample;
		if(!smp || !smp.nVibDepth) return [period, 0];
		const useFreq = this.PeriodsAreFrequencies();
		const upTable = useFreq ? T.LinearSlideUpTable : T.LinearSlideDownTable;
		const downTable = useFreq ? T.LinearSlideDownTable : T.LinearSlideUpTable;

		if(this.behaviour(D.kITVibratoTremoloPanbrello)) {
			// IT compatibility: autovibrato is so much different in IT that it is implemented separately.
			if(!smp.nVibRate) return [period, 0];
			const pos = chn.nAutoVibPos & 0xFF;
			const depth = Math.min(chn.nAutoVibDepth + smp.nVibSweep, smp.nVibDepth * 256);
			chn.nAutoVibDepth = depth;
			chn.nAutoVibPos += smp.nVibRate;
			let delta: number;
			switch(smp.nVibType) {
			case D.VIB_RANDOM: delta = this.random(7) - 0x40; break;
			case D.VIB_RAMP_DOWN: delta = 64 - ((pos + 1) >> 1); break;
			case D.VIB_RAMP_UP: delta = ((pos + 1) >> 1) - 64; break;
			case D.VIB_SQUARE: delta = pos < 128 ? 64 : 0; break;
			default: delta = T.ITSinusTable[pos];
			}
			delta = idiv(delta * idiv(depth, 256), 64);
			const l = Math.abs(delta);
			const up = delta >= 0;
			period = Math.min(period, INT32_MAX >> 8) * 256;
			delta = muldiv(period, (up ? upTable : downTable)[l >> 2], 0x10000) - period;
			if(l & 0x03) {
				delta += muldiv(period, (up === useFreq ? T.FineLinearSlideUpTable : T.FineLinearSlideDownTable)[l & 0x03], 0x10000) - period;
			}
			return INT32_MAX - period >= delta ? [idiv(period + delta, 256), delta & 0xFF] : [INT32_MAX >> 8, 0];
		}

		// MPT's autovibrato code
		let depth = chn.nAutoVibDepth;
		const fullDepth = smp.nVibDepth * 256;
		const isIT = this.m_nType === D.MOD_TYPE_IT;
		if(isIT) {
			depth = Math.min(depth + smp.nVibSweep * 2, fullDepth);
			chn.nAutoVibDepth = depth;
		} else if(smp.nVibSweep === 0) {
			depth = fullDepth;
		} else {
			const keyOff = (chn.dwFlags & D.CHN_KEYOFF) !== 0;
			if(!keyOff && depth <= fullDepth) {
				depth += idiv(fullDepth, smp.nVibSweep);
				chn.nAutoVibDepth = depth;
			}
			if(depth > fullDepth) depth = fullDepth;
			// FT2 compatibility: key-off before auto-vibrato sweep-in is complete resets auto-vibrato depth
			else if(keyOff && this.behaviour(D.kFT2AutoVibratoAbortSweep)) depth = idiv(fullDepth, smp.nVibSweep);
		}
		chn.nAutoVibPos += smp.nVibRate;
		let delta: number;
		switch(smp.nVibType) {
		case D.VIB_RANDOM:
			delta = T.ModRandomTable[chn.nAutoVibPos & 0x3F];
			chn.nAutoVibPos++;
			break;
		case D.VIB_RAMP_DOWN: delta = ((0x40 - (chn.nAutoVibPos >> 1)) & 0x7F) - 0x40; break;
		case D.VIB_RAMP_UP: delta = ((0x40 + (chn.nAutoVibPos >> 1)) & 0x7F) - 0x40; break;
		case D.VIB_SQUARE: delta = chn.nAutoVibPos & 128 ? 64 : -64; break;
		default: delta = -T.ITSinusTable[chn.nAutoVibPos & 0xFF];
		}
		let n = idiv(delta * depth, 256);
		if(this.m_nType === D.MOD_TYPE_XM) return [period + idiv(n, 64), 0];
		const table = n < 0 ? downTable : upTable;
		n = Math.abs(n);
		const n1 = n >> 8;
		n >>= 2;
		const df1 = table[n1], df2 = table[n1 + 1] ?? 0;
		period = muldiv(period, df1 + idiv((df2 - df1) * (n & 0x3F), 64), 256);
		return [idiv(period, 256), period & 0xFF];
	}

	private ProcessRamping(chn: ModChannel): void {
		chn.leftRamp = chn.rightRamp = 0;
		chn.newLeftVol = Math.min(chn.newLeftVol, INT32_MAX >> D.VOLUMERAMPPRECISION);
		chn.newRightVol = Math.min(chn.newRightVol, INT32_MAX >> D.VOLUMERAMPPRECISION);
		if((chn.dwFlags & D.CHN_VOLUMERAMP) && (chn.leftVol !== chn.newLeftVol || chn.rightVol !== chn.newRightVol)) {
			const rampUp = chn.newLeftVol > chn.leftVol || chn.newRightVol > chn.rightVol;
			const globalLength = this.behaviour(D.kFT2VolumeRamping) && this.m_nType === D.MOD_TYPE_XM
				? muldivr(5, this.m_nMixingFreq, 1000) // apply FT2-style super-soft volume ramping (5ms), overriding openmpt settings
				: this.rampSamples(rampUp);
			const insLength = chn.pModInstrument && rampUp ? chn.pModInstrument.nVolRampUp : 0;
			let length = (insLength ? Math.trunc((this.m_nMixingFreq * insLength) / 100000) : globalLength) || 1;
			const leftDelta = Math.imul(chn.newLeftVol - chn.leftVol, RAMP_ONE);
			const rightDelta = Math.imul(chn.newRightVol - chn.rightVol, RAMP_ONE);
			if(insLength <= 0 && (chn.leftVol | chn.rightVol) && (chn.newLeftVol | chn.newRightVol) && !(chn.dwFlags & D.CHN_FASTVOLRAMP)) {
				length = clamp(this.m_PlayState.m_nBufferCount, globalLength, 1 << (D.VOLUMERAMPPRECISION - 1));
			}
			chn.leftRamp = idiv(leftDelta, length);
			chn.rightRamp = idiv(rightDelta, length);
			chn.leftVol = chn.newLeftVol - idiv(chn.leftRamp * length, RAMP_ONE);
			chn.rightVol = chn.newRightVol - idiv(chn.rightRamp * length, RAMP_ONE);
			if(chn.leftRamp | chn.rightRamp) {
				chn.nRampLength = length;
			} else {
				chn.dwFlags &= ~D.CHN_VOLUMERAMP;
				chn.leftVol = chn.newLeftVol;
				chn.rightVol = chn.newRightVol;
			}
		} else {
			chn.dwFlags &= ~D.CHN_VOLUMERAMP;
			chn.leftVol = chn.newLeftVol;
			chn.rightVol = chn.newRightVol;
		}
		chn.rampLeftVol = chn.leftVol * RAMP_ONE;
		chn.rampRightVol = chn.rightVol * RAMP_ONE;
		// Dynamically adjust ramp length depending on volume / panning changes
		chn.dwFlags &= ~D.CHN_FASTVOLRAMP;
	}

	private HandleNoteChangeFilter(chn: ModChannel): void {
		if(!chn.triggerNote) return;
		let useFilter = !(this.m_PlayState.m_flags & D.SONG_MPTFILTERMODE);
		const ins = chn.pModInstrument;
		if(ins) {
			if(ins.IsResonanceEnabled()) {
				chn.nResonance = ins.GetResonance();
				useFilter = true;
			}
			if(ins.IsCutoffEnabled()) {
				chn.nCutOff = ins.GetCutoff();
				useFilter = true;
			}
			if(useFilter && ins.filterMode !== D.FilterMode.Unchanged) chn.nFilterMode = ins.filterMode;
		} else {
			chn.nVolSwing = chn.nPanSwing = 0;
			chn.nCutSwing = chn.nResSwing = 0;
		}
		if((chn.nCutOff < 0x7F || this.behaviour(D.kITFilterBehaviour)) && useFilter) this.SetupChannelFilter(chn, true);
	}

	private GetChannelIncrement(chn: ModChannel, period: number, periodFrac: number): bigint {
		let freq = this.GetFreqFromPeriod(period, chn.nC5Speed, periodFrac);
		const ins = chn.pModInstrument;
		const finetune = ins ? chn.microTuning * ins.midiPWD : chn.microTuning;
		if(finetune) freq = saturateRoundUint32(freq * Math.pow(2, finetune / (12 * 256 * 128)));
		if(ins && ins.pitchToTempoLock) freq = muldivr(freq, this.m_PlayState.m_nMusicTempo, ins.pitchToTempoLock);
		return (BigInt(Math.min(freq, INT32_MAX)) << 32n) / BigInt(this.m_nMixingFreq << D.FREQ_FRACBITS);
	}

	// ---------------------------------------------------------------- Ticks

	/** Processes one tick: advances the song and computes volume, panning and pitch of all channels. */
	private ReadNote(): boolean {
		const s = this.m_PlayState;
		if(!this.ProcessRow() || s.m_nMusicTempo === 0) return false;
		s.m_nSamplesPerTick = this.GetTickDuration(s);
		s.m_nBufferCount = s.m_nSamplesPerTick;

		let masterVol = this.m_nSamplePreAmp;
		if(this.m_PlayConfig.useGlobalPreAmp) {
			const attenuation = PRE_AMP_TABLE[clamp(this.GetNumChannels(), 1, 31) >> 1];
			masterVol = Math.trunc((Math.trunc((MIXER_PRE_AMP * masterVol) / 64) * 128) / attenuation);
		}

		this.m_nMixChannels = 0;
		for(let nChn = 0; nChn < s.Chn.length; nChn++) {
			const chn = s.Chn[nChn];
			const isPatternChannel = nChn < this.GetNumChannels();
			if(chn.nMasterChn && isPatternChannel && chn.nnaChannelAge < 0xFFFF) chn.nnaChannelAge++;
			if((chn.dwFlags & D.CHN_MUTE) || (!isPatternChannel && !chn.nLength)) {
				if(isPatternChannel) this.ProcessMacroOnChannel(nChn);
				chn.nLeftVU = chn.nRightVU = 0;
				continue;
			}
			chn.increment = 0n;
			chn.nRealVolume = 0;
			chn.nCalcVolume = 0;
			chn.nRampLength = 0;
			this.processChannel(chn, nChn, isPatternChannel);
			this.updateChannelVolume(chn, nChn, isPatternChannel, masterVol);
			chn.dwOldFlags = chn.dwFlags;
			chn.triggerNote = false;
		}
		return true;
	}

	/** Computes volume, panning and playback speed from all kinds of modulation. */
	private processChannel(chn: ModChannel, nChn: number, isPatternChannel: boolean): void {
		const s = this.m_PlayState;
		const ins = chn.pModInstrument;
		const samplePlaying = chn.nPeriod !== 0 && chn.nLength !== 0;
		let period = 0;

		if(samplePlaying || (isPatternChannel && ins?.nMixPlug)) {
			let vol = chn.nVolume, insVol = chn.nInsVol;
			if(this.behaviour(D.kITSwingBehaviour)) {
				insVol = clamp(insVol + chn.nVolSwing, 0, 64);
			} else if(this.behaviour(D.kMPTOldSwingBehaviour)) {
				vol = clamp(vol + chn.nVolSwing, 0, 256);
			} else {
				vol = chn.nVolume = clamp(chn.nVolume + chn.nVolSwing, 0, 256);
				chn.nVolSwing = 0;
			}
			this.ProcessPanningSwing(chn);
			vol = this.ProcessTremolo(chn, vol);
			vol = this.ProcessTremor(chn, vol);
			// Clip volume and multiply (extend to 14 bits)
			vol = clamp(vol, 0, 256) << 6;

			if(ins) {
				if(this.behaviour(D.kITEnvelopePositionHandling)) this.IncrementEnvelopePositions(chn);
				vol = this.ProcessVolumeEnvelope(chn, vol);
				vol = this.ProcessInstrumentFade(chn, vol);
				this.ProcessPanningEnvelope(chn);
				if(!this.behaviour(D.kITPitchPanSeparation)) chn.nRealPan = this.ProcessPitchPanSeparation(chn.nRealPan, chn.nNote, ins);
			} else if(chn.dwFlags & D.CHN_NOTEFADE) {
				// No envelope: key off => note cut
				chn.nFadeOutVol = 0;
				vol = 0;
			}
			if(chn.isPaused) vol = 0;

			// vol is 14-bits; insVol is 7-bits
			if(vol && !(chn.dwFlags & D.CHN_SYNCMUTE)) {
				const globalVol = this.m_PlayConfig.globalVolumeAppliesToMaster ? D.MAX_GLOBAL_VOLUME : s.m_nGlobalVolume;
				chn.nRealVolume = muldiv(vol * globalVol, chn.nGlobalVol * insVol, 1 << 20);
			}
			chn.nCalcVolume = vol;

			if(chn.nPeriod < this.m_nMinPeriod && this.m_nType !== D.MOD_TYPE_S3M && !this.PeriodsAreFrequencies()) {
				chn.nPeriod = this.m_nMinPeriod;
			} else if(chn.nPeriod >= this.m_nMaxPeriod && this.behaviour(D.kApplyUpperPeriodLimit) && !this.PeriodsAreFrequencies()) {
				// ...but on the other hand, ST3's SoundBlaster driver clamps the maximum C5Speed to 65535.
				chn.nPeriod = this.m_nMaxPeriod;
			}
			period = chn.nPeriod;
			// When glissando mode is set to semitones, clamp to the next halftone.
			if((chn.dwFlags & D.CHN_GLISSANDO) && (chn.dwFlags & D.CHN_PORTAMENTO)
				&& (!(this.m_SongFlags & D.SONG_PT_MODE) || (chn.rowCommand.isTonePortamento() && !this.firstTick()))) {
				if(period !== chn.cachedPeriod) {
					chn.cachedPeriod = period;
					chn.glissandoPeriod = this.GetPeriodFromNote(this.GetNoteFromPeriod(period, chn.nFineTune, chn.nC5Speed), chn.nFineTune, chn.nC5Speed);
				}
				period = chn.glissandoPeriod;
			}
			period = this.ProcessArpeggio(chn, period);

			// Preserve Amiga freq limits. In ST3, the frequency is always clamped to periods 113 to 856, while in ProTracker the limit depends on the finetune value.
			if((this.m_SongFlags & (D.SONG_AMIGALIMITS | D.SONG_PT_MODE)) && period !== INT32_MAX) {
				let low = 113 * 4, high = 856 * 4;
				if(this.m_nType !== D.MOD_TYPE_S3M) {
					const table = XM2MODFineTune(chn.nFineTune) * 12;
					low = Math.max(T.ProTrackerTunedPeriods[table + 11] >> 1, 113 * 4);
					high = T.ProTrackerTunedPeriods[table] * 2;
				}
				period = clamp(period, low, high);
				chn.nPeriod = clamp(chn.nPeriod, low, high);
			}
			this.ProcessPanbrello(chn);
		}

		// IT compatibility: ensure that there is no pan swing, panbrello, panning envelopes, etc. applied on surround channels.
		if((chn.dwFlags & D.CHN_SURROUND) && !(s.m_flags & D.SONG_SURROUNDPAN) && this.behaviour(D.kITNoSurroundPan)) chn.nRealPan = 128;

		// Setup initial filter for new note, then process Zxx effects
		this.HandleNoteChangeFilter(chn);
		this.ProcessMacroOnChannel(nChn);
		if(samplePlaying) period = this.ProcessPitchFilterEnvelope(chn, period);

		// Advance vibrato and apply it twice if both columns contain vibrato commands
		const cmd = chn.rowCommand.command;
		if(chn.rowCommand.volcmd === D.VOLCMD_VIBRATODEPTH && (cmd === D.CMD_VIBRATO || cmd === D.CMD_VIBRATOVOL || cmd === D.CMD_FINEVIBRATO)) {
			if(this.m_nType === D.MOD_TYPE_XM) {
				// XM Compatibility: vibrato should be advanced twice (but not added up) if both volume-column and effect column vibrato is present.
				if(!this.firstTick()) chn.nVibratoPos += chn.nVibratoSpeed;
			} else if(this.m_nType === D.MOD_TYPE_IT) {
				// IT Compatibility: vibrato should be applied twice.
				this.Vibrato(chn, chn.rowCommand.vol);
				period = this.ProcessVibrato(chn, period);
			}
		}
		// Plugins may also receive vibrato
		period = this.ProcessVibrato(chn, period);

		if(samplePlaying) {
			let frac: number;
			[period, frac] = this.ProcessSampleAutoVibrato(chn, period);
			if(period <= this.m_nMinPeriod) {
				// ST3 simply stops playback if frequency is too high.
				if(this.behaviour(D.kST3LimitPeriod)) chn.nLength = 0;
				period = this.m_nMinPeriod;
			}
			chn.increment = this.GetChannelIncrement(chn, period, frac) || 1n;
		}

		// Increment envelope positions
		if(ins && !this.behaviour(D.kITEnvelopePositionHandling)) this.IncrementEnvelopePositions(chn);

		// Volume ramping
		if((chn.dwFlags & D.CHN_NOTEFADE) && !(chn.nFadeOutVol | chn.leftVol | chn.rightVol) && !this.behaviour(D.kFT2ProcessSilentChannels)) {
			chn.nLength = 0;
			chn.nROfs = chn.nLOfs = 0;
		}
		chn.setFlag(D.CHN_VOLUMERAMP, (chn.nRealVolume | chn.rightVol | chn.leftVol) !== 0 && !(chn.dwFlags & D.CHN_ADLIB));
	}

	/** Prepares the mixer parameters of a channel. */
	private updateChannelVolume(chn: ModChannel, nChn: number, isPatternChannel: boolean, masterVol: number): void {
		const s = this.m_PlayState;
		const decayVU = (v: number): number => (v > 4 ? v - 4 : 0);
		chn.nLeftVU = decayVU(chn.nLeftVU);
		chn.nRightVU = decayVU(chn.nRightVU);
		chn.newLeftVol = chn.newRightVol = 0;
		chn.pCurrentSample = chn.pModSample !== null && chn.pModSample.HasSampleData() && chn.nLength !== 0 && chn.IsSamplePlaying();
		if(!chn.pCurrentSample) {
			chn.rightVol = chn.leftVol = 0;
			chn.nLength = 0;
			// Put the channel back into the mixer for end-of-sample pop reduction
			if(chn.nLOfs || chn.nROfs) s.ChnMix[this.m_nMixChannels++] = nChn;
			return;
		}
		const peakVU = (vu: number, pan: number): number => Math.max(vu, Math.min(idiv(chn.nRealVolume * pan, 1 << 14), 127) >> 1);
		chn.nLeftVU = peakVU(chn.nLeftVU, 256 - chn.nRealPan);
		chn.nRightVU = peakVU(chn.nRightVU, chn.nRealPan);

		const config = this.m_PlayConfig;
		const pan = clamp(chn.nRealPan, 0, 256);
		let vol = idiv(chn.nRealVolume * masterVol, 128);
		// Extra attenuation required here if we're bypassing pre-amp.
		if(!config.useGlobalPreAmp) vol = idiv(vol, 2);
		let left: number, right: number;
		if(config.panningMode === D.PanningMode.SoftPanning) {
			left = Math.trunc((vol * Math.min(128, 256 - pan)) / 256);
			right = Math.trunc((vol * Math.min(128, pan)) / 256);
		} else if(config.panningMode === D.PanningMode.FT2Panning) {
			// FT2 uses square root panning. There is a 257-entry LUT for this, but FT2's internal panning ranges from 0 to 255 only.
			const p = Math.min(pan, 255);
			left = Math.trunc((vol * (p > 0 ? T.XMPanningTable[256 - p] : 65536)) / 65536);
			right = Math.trunc((vol * T.XMPanningTable[p]) / 65536);
		} else {
			left = Math.trunc((vol * (256 - pan)) / 256);
			right = Math.trunc((vol * pan) / 256);
		}

		// Interpolation type
		const isKnown = (mode: number): boolean => mode >= 0 && mode < D.SRCMODE_DEFAULT;
		if(chn.pModInstrument && isKnown(chn.pModInstrument.resampling)) chn.resamplingMode = chn.pModInstrument.resampling;
		else chn.resamplingMode = isKnown(this.m_nResampling) ? this.m_nResampling : this.srcMode;
		if(chn.increment === 0x100000000n && !((chn.dwFlags & D.CHN_VIBRATO) || chn.nAutoVibDepth)) {
			// Exact sample rate match, do not interpolate at all
			chn.resamplingMode = D.SRCMODE_NEAREST;
		}

		chn.newLeftVol = idiv(left, 1 << config.extraSampleAttenuation);
		chn.newRightVol = idiv(right, 1 << config.extraSampleAttenuation);
		// Dolby Pro-Logic Surround
		if(chn.dwFlags & D.CHN_SURROUND) chn.newRightVol = -chn.newRightVol;
		// Checking ping-pong loops
		if(chn.dwFlags & D.CHN_PINGPONGFLAG) chn.increment = -chn.increment;

		this.ProcessRamping(chn);
		if(!(chn.dwFlags & D.CHN_ADLIB)) s.ChnMix[this.m_nMixChannels++] = nChn;
		// Stop unused background channels
		if(!isPatternChannel && !(chn.nVolume && chn.nGlobalVol && chn.nInsVol)) chn.nLength = 0;
	}

	private ProcessMacroOnChannel(nChn: number): void {
		if(nChn >= this.GetNumChannels()) return;
		const chn = this.m_PlayState.Chn[nChn];
		const { command, param } = chn.rowCommand;
		if((command === D.CMD_MIDI && this.firstTick()) || command === D.CMD_SMOOTHMIDI) {
			const macro = param < 0x80 ? this.m_MidiCfg.SFx[chn.nActiveMacro] : this.m_MidiCfg.Zxx[param & 0x7F];
			this.ProcessMIDIMacro(nChn, command === D.CMD_SMOOTHMIDI, macro ?? '', param);
		}
	}
}
