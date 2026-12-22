// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Snd_fx.cpp and soundlib/Snd_flt.cpp: notes, effects and tick processing.

import { AutoSlide, type ModChannel, type PlayState } from './channel.ts';
import * as D from './defs.ts';
import { Reverb } from './dsp/reverb.ts';
import type { ModInstrument } from './instrument.ts';
import { expandMacro, splitMessages } from './macros.ts';
import { isNote, isNoteOrEmpty, isPcNote, ModCommand } from './modcommand.ts';
import type { MixPlugin } from './plugins/plugin.ts';
import type { ModSample } from './sample.ts';
import type { ModSequence } from './sequence.ts';
import { SoundFileBase } from './soundfile.ts';
import * as T from './tables.ts';
import { clamp, idiv, muldiv, muldivr, roundHalfAway, saturateRoundInt32, toInt16, toInt8 } from './util.ts';

const Pan4bit = 4;
const Pan6bit = 6;
const Pan8bit = 8;
type PanningType = typeof Pan4bit | typeof Pan6bit | typeof Pan8bit;

const f32 = Math.fround;
const INT32_MAX = 0x7FFFFFFF;
/** Period of middle-C at 8363 Hz times 8363 Hz, used for conversions between periods and frequencies. */
const AMIGA_CLOCK = 1712 * 8363;

const ITMPT = D.MOD_TYPE_IT | D.MOD_TYPE_MPT;
const XMMT2 = D.MOD_TYPE_XM | D.MOD_TYPE_MT2;
/** Formats with a global volume range of 0...128 instead of 0...64. */
const GLOBALVOL_7BIT_FORMATS = ITMPT | D.MOD_TYPE_IMF | D.MOD_TYPE_J2B | D.MOD_TYPE_MID | D.MOD_TYPE_AMS | D.MOD_TYPE_DBM
	| D.MOD_TYPE_PTM | D.MOD_TYPE_MDL | D.MOD_TYPE_DTM;

export const MOD2XMFineTune = (v: number): number => toInt8((v & 0xFF) << 4);
export const XM2MODFineTune = (v: number): number => (v & 0xFF) >> 4;

/** Flag for notes sent to plugins */
export const MIDI_NOTE_ARPEGGIO = 0x200;

const ST2TempoFactor = [140, 50, 25, 15, 10, 7, 6, 4, 3, 3, 2, 2, 2, 2, 1, 1];
/** Converts a Scream Tracker 2 tempo to a regular one (in units of 1 / TEMPO_FRACT BPM). */
export function ConvertST2Tempo(tempo: number): number {
	const st2MixingRate = 23863; // Highest possible setting in ST2
	// The divisor underflows at tempos 06...0F, and as the division is unsigned, the result is 0 for all of them.
	const samplesPerTick = idiv(st2MixingRate, (50 - ((ST2TempoFactor[tempo >> 4] * (tempo & 0x0F)) >> 4)) >>> 0) || 65536;
	return Math.floor((st2MixingRate * 5 * D.TEMPO_FRACT + samplesPerTick) / (samplesPerTick * 2));
}

export abstract class EffectsEngine extends SoundFileBase {
	/** Remainders of abruptly stopped channels, which are faded out to avoid clicks. */
	protected m_dryLOfsVol = 0;
	protected m_dryROfsVol = 0;
	/** Created as soon as a channel uses it */
	protected reverb: Reverb | null = null;
	/** Settings of the reverb. Unless `reverbAllChannels` is set, only channels that enable it with S99 are sent to it. */
	protected reverbSettings = { depth: 8, type: 0 };
	protected reverbAllChannels = false;

	/** The reverb if this channel is sent to it */
	protected getChannelReverb(chn: ModChannel): Reverb | null {
		if(!(chn.dwFlags & D.CHN_REVERB) && (!this.reverbAllChannels || (chn.dwFlags & D.CHN_NOREVERB))) return null;
		if(!this.reverb) {
			this.reverb = new Reverb(D.MIXBUFFERSIZE);
			this.reverb.setParameters(this.reverbSettings.depth, this.reverbSettings.type);
			this.reverb.initialize(this.m_nMixingFreq);
		}
		return this.reverb;
	}

	protected behaviour(flag: number): boolean { return this.m_playBehaviour[flag] !== 0; }

	/** Slot of the plugin that is assigned to a channel, starting at 1, or 0. */
	private getChannelPlugin(chn: ModChannel, nChn: number, respectMutes: boolean): number {
		if((respectMutes && (chn.dwFlags & (D.CHN_MUTE | D.CHN_SYNCMUTE))) || (chn.dwFlags & D.CHN_NOFX)) return 0;
		// If it looks like this is an NNA channel, we need to find the master channel.
		return this.ChnSettings[chn.nMasterChn > 0 ? chn.nMasterChn - 1 : nChn]?.nMixPlugin ?? 0;
	}
	private getActiveInstrumentPlugin(chn: ModChannel, respectMutes: boolean): number {
		const ins = chn.pModInstrument;
		return ins && !(respectMutes && (ins.dwFlags & D.INS_MUTE)) ? ins.nMixPlug : 0;
	}
	/** The plugin into which a channel is mixed. */
	protected getMixPlugin(chn: ModChannel, nChn: number): MixPlugin | null {
		if(!this.m_plugins.length) return null;
		return this.m_plugins[(this.getActiveInstrumentPlugin(chn, true) || this.getChannelPlugin(chn, nChn, true)) - 1] ?? null;
	}
	/** The plugin that receives the MIDI macros of a channel. */
	private getMacroPlugin(chn: ModChannel, nChn: number): MixPlugin | null {
		if(!this.m_plugins.length) return null;
		return this.m_plugins[(this.getChannelPlugin(chn, nChn, false) || this.getActiveInstrumentPlugin(chn, false)) - 1] ?? null;
	}
	/** The plugin of the current instrument unless anything is muted. */
	protected getInstrumentPlugin(chn: ModChannel): MixPlugin | null {
		const ins = chn.pModInstrument;
		if(!this.m_plugins.length || !ins || (ins.dwFlags & D.INS_MUTE) || (chn.dwFlags & (D.CHN_MUTE | D.CHN_SYNCMUTE))) return null;
		return this.m_plugins[ins.nMixPlug - 1] ?? null;
	}

	/** Sends a note to the given plugin or the one of the instrument. */
	protected SendMIDINote(nChn: number, note: number, volume: number, plugin: MixPlugin | null = null): void {
		const chn = this.m_PlayState.Chn[nChn], ins = chn.pModInstrument;
		if(!ins || !ins.HasValidMIDIChannel()) return;
		plugin ??= this.m_plugins[ins.nMixPlug - 1] ?? null;
		if(!plugin) return;
		if(isNote(note & 0xFF) && volume > 0) plugin.noteOn();
		if(note < D.NOTE_MIN_SPECIAL) chn.nLeftVU = chn.nRightVU = 0xFF;
	}

	/** Sends the note and volume of the current pattern cell to a plugin. */
	private ProcessMidiOut(nChn: number): void {
		const chn = this.m_PlayState.Chn[nChn], ins = chn.pModInstrument;
		if(!this.m_plugins.length || !ins || !ins.HasValidMIDIChannel()) return;
		if((chn.dwFlags & (D.CHN_MUTE | D.CHN_SYNCMUTE)) || (ins.dwFlags & D.INS_MUTE)) return;
		const plugin = this.getMixPlugin(chn, nChn);
		if(!plugin) return;
		const target = this.behaviour(D.kMIDINotesFromChannelPlugin) ? plugin : null;
		const cell = chn.rowCommand, note = cell.note;
		const realNote = isNote(note) ? ins.NoteMap[note - D.NOTE_MIN] : note;

		// Check for volume commands
		let vol = 0xFF;
		if(cell.volcmd === D.VOLCMD_VOLUME) vol = Math.min(cell.vol, 64) * 2;
		else if(cell.command === D.CMD_VOLUME) vol = Math.min(cell.param, 64) * 2;
		else if(cell.command === D.CMD_VOLUME8) vol = (cell.param + 1) >> 1;
		const hasVolCommand = vol !== 0xFF;

		if(this.behaviour(D.kMIDICCBugEmulation)) {
			if(note !== D.NOTE_NONE) this.SendMIDINote(nChn, realNote, chn.nVolume, target);
			return;
		}
		if(note !== D.NOTE_NONE && (this.behaviour(D.kPluginIgnoreTonePortamento) || !cell.isTonePortamento())) {
			let velocity = 4 * ins.nGlobalVol;
			if(ins.pluginVelocityHandling === D.PLUGIN_VELOCITYHANDLING_CHANNEL) velocity = hasVolCommand ? vol * 2 : chn.nVolume;
			velocity += chn.nVolSwing * (this.behaviour(D.kITSwingBehaviour) ? 4 : 1);
			this.SendMIDINote(nChn, realNote, clamp(velocity, 0, 256), target);
		}

		const volumeOnNote = ins.pluginVelocityHandling === D.PLUGIN_VELOCITYHANDLING_VOLUME;
		const hasNote = this.behaviour(D.kMIDIVolumeOnNoteOffBug) ? note !== D.NOTE_NONE : isNote(note);
		if((hasNote ? volumeOnNote : hasVolCommand) && ins.pluginVolumeHandling === D.PLUGIN_VOLUMEHANDLING_DRYWET) {
			plugin.setDryRatio(f32(1 - f32((hasVolCommand ? vol : 2 * ins.nGlobalVol) / 127)));
		}
	}

	InstrumentChange(playState: PlayState, channel: number, instr: number, bPorta: boolean, bUpdVol: boolean, bResetEnv = true): void {
		const chn = playState.Chn[channel];
		let pIns = instr <= this.m_nInstruments ? this.Instruments[instr] : null;
		let pSmp: ModSample | null = this.Samples[instr <= this.m_nSamples ? instr : 0];
		const oldInsVol = chn.nInsVol;
		let note = chn.nNewNote;
		if(note === D.NOTE_NONE && this.behaviour(D.kITInstrWithoutNote)) return;
		if(pIns !== null && isNote(note)) {
			if(pIns.Keyboard[note - D.NOTE_MIN] === 0 && this.behaviour(D.kITEmptyNoteMapSlot) && !pIns.HasValidMIDIChannel()) {
				chn.pModInstrument = pIns;
				return;
			}
			if(pIns.NoteMap[note - D.NOTE_MIN] > D.NOTE_MAX) return;
			let n = pIns.Keyboard[note - D.NOTE_MIN];
			if(n)
				pSmp = (n <= this.m_nSamples) ? this.Samples[n] : this.Samples[0];
			else
				pSmp = null;
		} else if(this.m_nInstruments) {
			if (note >= D.NOTE_MIN_SPECIAL) return;
			if(this.behaviour(D.kITEmptyNoteMapSlot) && (pIns === null || !pIns.HasValidMIDIChannel())) {
				chn.pModInstrument = null;
				chn.swapSampleIndex = chn.nNewIns = 0;
				return;
			}
			pSmp = null;
		}
		let returnAfterVolumeAdjust = false;
		let instrumentChanged = (pIns !== chn.pModInstrument);
		const newTuning = this.m_nType === D.MOD_TYPE_MPT && pIns !== null && pIns.pTuning !== null;
		const sampleChanged = (chn.pModSample !== null) && (pSmp !== chn.pModSample);
		if(!bPorta || instrumentChanged || sampleChanged)
			chn.microTuning = 0;
		if(sampleChanged && bPorta) {
			if(this.behaviour(D.kITPortamentoInstrument) && (this.m_SongFlags & D.SONG_ITCOMPATGXX) && chn.increment !== 0n) {
				pSmp = chn.pModSample;
			}
			if((!instrumentChanged && (this.m_nType & XMMT2) && pIns)
				|| (this.m_nType === D.MOD_TYPE_PLM)
				|| (this.m_nType === D.MOD_TYPE_MOD && chn.IsSamplePlaying())
				|| (this.behaviour(D.kST3PortaSampleChange) && chn.IsSamplePlaying())) {
				returnAfterVolumeAdjust = true;
			}
			if(this.behaviour(D.kITResetFilterOnPortaSmpChange) && !this.m_nInstruments)
				chn.triggerNote = true;
		}
		if(this.m_nInstruments && !instrumentChanged && sampleChanged && chn.pCurrentSample && this.behaviour(D.kITMultiSampleInstrumentNumber) && !chn.rowCommand.isNote()) {
			returnAfterVolumeAdjust = true;
		}
		if(!chn.IsSamplePlaying() && (this.m_nType & ITMPT) && (!pIns || !pIns.HasValidMIDIChannel())) {
			instrumentChanged = true;
		}
		if((instrumentChanged || sampleChanged) && bPorta && this.behaviour(D.kFT2PortaIgnoreInstr) && (chn.pModInstrument !== null || chn.pModSample !== null)) {
			pIns = chn.pModInstrument;
			pSmp = chn.pModSample;
			instrumentChanged = false;
		} else {
			chn.pModInstrument = pIns;
		}
		if (bUpdVol && (!(this.m_nType & (D.MOD_TYPE_MOD | D.MOD_TYPE_S3M)) || ((pSmp !== null && pSmp.HasSampleData()) || chn.HasMIDIOutput()))) {
			if(pSmp) {
				if(!(pSmp.uFlags & D.SMP_NODEFAULTVOLUME))
					chn.nVolume = pSmp.nVolume;
			} else if(pIns && pIns.nMixPlug) {
				chn.nVolume = chn.GetVSTVolume();
			} else {
				chn.nVolume = 0;
			}
		}
		if(returnAfterVolumeAdjust && sampleChanged && pSmp !== null) {
			if(this.behaviour(D.kMODSampleSwap))
				chn.nFineTune = pSmp.nFineTune;
			if(this.m_nType === D.MOD_TYPE_S3M && pSmp.HasSampleData())
				chn.nC5Speed = pSmp.nC5Speed;
		}
		if(returnAfterVolumeAdjust) return;
		chn.swapSampleIndex = chn.nNewIns = 0;
		if (pIns && ((!this.behaviour(D.kITNNAReset) && pSmp) || pIns.nMixPlug || instrumentChanged))
			chn.nNNA = pIns.nNNA;
		chn.UpdateInstrumentVolume(pSmp, pIns);
		if((bUpdVol || !(this.m_nType & XMMT2)) && !this.behaviour(D.kITPanningReset)) {
			this.ApplyInstrumentPanning(chn, pIns, pSmp);
		}
		if(bResetEnv) {
			let reset, resetAlways;
			if(this.behaviour(D.kITEnvelopeReset)) {
				const insNumber = (instr !== 0);
				reset = (!chn.nLength
					|| (insNumber && bPorta && (this.m_SongFlags & D.SONG_ITCOMPATGXX))
					|| (insNumber && !bPorta && (chn.dwFlags & (D.CHN_NOTEFADE | D.CHN_KEYOFF)) && (this.m_SongFlags & D.SONG_ITOLDEFFECTS)));
				resetAlways = !chn.nFadeOutVol || instrumentChanged || (this.behaviour(D.kITCarryAfterNoteOff) ? !chn.rowCommand.isNote() : (chn.dwFlags & D.CHN_KEYOFF));
			} else {
				reset = (!bPorta || !(this.m_nType & (ITMPT | D.MOD_TYPE_DBM)) || (this.m_SongFlags & D.SONG_ITCOMPATGXX)
					|| !chn.nLength || ((chn.dwFlags & D.CHN_NOTEFADE) && !chn.nFadeOutVol));
				resetAlways = !(this.m_nType & (ITMPT | D.MOD_TYPE_DBM)) || instrumentChanged || pIns === null || (chn.dwFlags & (D.CHN_KEYOFF | D.CHN_NOTEFADE));
			}
			if(reset) {
				chn.dwFlags |= D.CHN_FASTVOLRAMP;
				if(pIns !== null) {
					if(resetAlways) {
						chn.ResetEnvelopes();
					} else {
						const compatGxxCarryReset = this.behaviour(D.kITCompatGxxCarryPortaWithIns) && bPorta && (this.m_SongFlags & D.SONG_ITCOMPATGXX);
						const lastChn = playState.m_lastMovedChannel < playState.Chn.length ? playState.Chn[playState.m_lastMovedChannel] : null;
						if(!(pIns.VolEnv.dwFlags & D.ENV_CARRY))
							chn.VolEnv.Reset();
						else if(compatGxxCarryReset)
							chn.VolEnv.nEnvPosition = lastChn ? lastChn.VolEnv.nEnvPosition : 0;
						if(!(pIns.PanEnv.dwFlags & D.ENV_CARRY))
							chn.PanEnv.Reset();
						else if(compatGxxCarryReset)
							chn.PanEnv.nEnvPosition = lastChn ? lastChn.PanEnv.nEnvPosition : 0;
						if(!(pIns.PitchEnv.dwFlags & D.ENV_CARRY))
							chn.PitchEnv.Reset();
						else if(compatGxxCarryReset)
							chn.PitchEnv.nEnvPosition = lastChn ? lastChn.PitchEnv.nEnvPosition : 0;
					}
				}
				if(!this.behaviour(D.kITVibratoTremoloPanbrello)) {
					chn.nAutoVibDepth = 0;
					chn.nAutoVibPos = 0;
				}
			} else if(pIns !== null && !(pIns.VolEnv.dwFlags & D.ENV_ENABLED)) {
				if(this.behaviour(D.kITPortamentoInstrument)) {
					chn.VolEnv.Reset();
				} else {
					chn.ResetEnvelopes();
				}
			}
		}
		if(pSmp === null && (pIns === null || !pIns.HasValidMIDIChannel())) {
			chn.pModSample = null;
			chn.nInsVol = 0;
			return;
		}
		const wasKeyOff = (chn.dwFlags & D.CHN_KEYOFF) !== 0;
		if(bPorta && pSmp === chn.pModSample && pSmp !== null) {
			if(instrumentChanged && pIns && this.behaviour(D.kITNoSustainOnPortamento))
				chn.dwFlags &= ~(D.CHN_KEYOFF | D.CHN_NOTEFADE);
			if(this.m_nType & (D.MOD_TYPE_S3M | ITMPT) && chn.nLength !== 0)
				return;
			if(this.m_nType !== D.MOD_TYPE_XM || !this.behaviour(D.kITFT2DontResetNoteOffOnPorta) || chn.rowCommand.instr !== 0)
				chn.dwFlags &= ~(D.CHN_KEYOFF | D.CHN_NOTEFADE);
			chn.dwFlags = (chn.dwFlags & (D.CHN_CHANNELFLAGS | D.CHN_PINGPONGFLAG));
		} else {
			chn.dwFlags &= ~(D.CHN_KEYOFF | D.CHN_NOTEFADE);
			if((this.behaviour(D.kITPingPongNoReset) || !(this.m_nType & ITMPT)) && pSmp === chn.pModSample && !instrumentChanged)
				chn.dwFlags = (chn.dwFlags & (D.CHN_CHANNELFLAGS | D.CHN_PINGPONGFLAG));
			else
				chn.dwFlags = (chn.dwFlags & D.CHN_CHANNELFLAGS);
			if(pIns) {
				chn.VolEnv.flags = pIns.VolEnv.dwFlags;
				chn.PanEnv.flags = pIns.PanEnv.dwFlags;
				chn.PitchEnv.flags = pIns.PitchEnv.dwFlags;
				if((pIns.PitchEnv.dwFlags & (D.ENV_ENABLED | D.ENV_FILTER)) === (D.ENV_ENABLED | D.ENV_FILTER) && !this.behaviour(D.kITFilterBehaviour)) {
					if(!chn.nCutOff) chn.nCutOff = 0x7F;
				}
				if(pIns.IsCutoffEnabled()) chn.nCutOff = pIns.GetCutoff();
				if(pIns.IsResonanceEnabled()) chn.nResonance = pIns.GetResonance();
			}
		}
		if(pSmp === null) {
			chn.pModSample = null;
			chn.nLength = 0;
			return;
		}
		if(bPorta && chn.nLength === 0 && (this.behaviour(D.kFT2PortaNoNote) || this.behaviour(D.kITPortaNoNote))) {
			chn.increment = 0n;
		}
		if(chn.rowCommand.note === D.NOTE_KEYOFF && this.behaviour(D.kITInstrWithNoteOffOldEffects) && (this.m_SongFlags & D.SONG_ITOLDEFFECTS) && sampleChanged) {
			if(chn.pModSample) {
				chn.dwFlags |= (chn.pModSample.uFlags & D.CHN_SAMPLEFLAGS);
			}
			chn.nInsVol = oldInsVol;
			chn.nVolume = pSmp.nVolume;
			if((pSmp.uFlags & D.CHN_PANNING)) chn.SetInstrumentPan(pSmp.nPan, this);
			return;
		}
		chn.pModSample = pSmp;
		chn.nLength = pSmp.nLength;
		chn.nLoopStart = pSmp.nLoopStart;
		chn.nLoopEnd = pSmp.nLoopEnd;
		if(this.behaviour(D.kMODOneShotLoops) && chn.nLoopStart === 0) chn.nLoopEnd = pSmp.nLength;
		chn.dwFlags |= (pSmp.uFlags & D.CHN_SAMPLEFLAGS);
		if(this.behaviour(D.kITVibratoTremoloPanbrello)) {
			chn.nAutoVibDepth = 0;
			chn.nAutoVibPos = 0;
		}
		if(newTuning) {
			chn.nC5Speed = pSmp.nC5Speed;
			chn.m_CalculateFreq = true;
			chn.nFineTune = 0;
		} else if(!bPorta || sampleChanged || !(this.m_nType & (D.MOD_TYPE_MOD | D.MOD_TYPE_XM))) {
			chn.nC5Speed = pSmp.nC5Speed;
			chn.nFineTune = pSmp.nFineTune;
		}
		chn.nTranspose = this.UseFinetuneAndTranspose() ? pSmp.RelativeTone : 0;
		if(!this.behaviour(D.kFT2PortaTargetNoReset) && this.m_nType !== D.MOD_TYPE_MOD) {
			chn.nPortamentoDest = 0;
		}
		chn.m_PortamentoFineSteps = 0;
		if((chn.dwFlags & D.CHN_SUSTAINLOOP) && (!this.behaviour(D.kITNoSustainOnPortamento) || !bPorta || (pIns && !wasKeyOff))) {
			chn.nLoopStart = pSmp.nSustainStart;
			chn.nLoopEnd = pSmp.nSustainEnd;
			if((chn.dwFlags & D.CHN_PINGPONGSUSTAIN)) chn.dwFlags |= D.CHN_PINGPONGLOOP;
			chn.dwFlags |= D.CHN_LOOP;
		}
		if((chn.dwFlags & D.CHN_LOOP) && chn.nLoopEnd < chn.nLength) chn.nLength = chn.nLoopEnd;
		if(chn.posUInt() >= chn.nLength) {
			if((this.m_nType & ITMPT)) {
				chn.setPos(0);
			}
		}
	}

	NoteChange(chn: ModChannel, note: number, bPorta: boolean, bResetEnv: boolean, bManual: boolean, channelHint: number): void {
		if(note < D.NOTE_MIN)
			return;
		const origNote = note;
		let pSmp = chn.pModSample;
		let pIns = chn.pModInstrument;
		const newTuning = this.m_nType === D.MOD_TYPE_MPT && pIns !== null && pIns.pTuning !== null;
		const realnote = note;
		if((pIns) && (note - D.NOTE_MIN < 128)) {
			let n = pIns.Keyboard[note - D.NOTE_MIN];
			if(n > 0) {
				pSmp = this.Samples[(n <= this.m_nSamples) ? n : 0];
			} else if(this.behaviour(D.kITEmptyNoteMapSlot) && !chn.HasMIDIOutput()) {
				return;
			}
			note = pIns.NoteMap[note - D.NOTE_MIN];
		}
		if(note > D.NOTE_MAX) {
			if(note === D.NOTE_KEYOFF || !(this.m_nType & ITMPT)) {
				this.KeyOff(chn);
				if(!bPorta && this.behaviour(D.kITInstrWithNoteOffOldEffects) && (this.m_SongFlags & D.SONG_ITOLDEFFECTS) && chn.rowCommand.instr)
					chn.dwFlags &= ~(D.CHN_NOTEFADE | D.CHN_KEYOFF);
			} else {
				if( this.m_nInstruments)
					chn.dwFlags |= D.CHN_NOTEFADE;
			}
			if (note === D.NOTE_NOTECUT) {
				if((chn.dwFlags & D.CHN_ADLIB) && this.m_nType === D.MOD_TYPE_S3M) {
					chn.dwFlags |= D.CHN_KEYOFF;
				} else {
					chn.dwFlags |= D.CHN_NOTEFADE | D.CHN_FASTVOLRAMP;
					if ((!(this.m_nType & ITMPT)) || (this.m_nInstruments !== 0 && !this.behaviour(D.kITInstrWithNoteOff))) chn.nVolume = 0;
					if (this.behaviour(D.kITInstrWithNoteOff)) chn.increment = 0n;
					chn.nFadeOutVol = 0;
				}
			}
			if(this.behaviour(D.kITClearOldNoteAfterCut)) {
				chn.nNote = chn.nNewNote = D.NOTE_NONE;
			}
			return;
		}
		if(newTuning) {
			if(!bPorta || chn.nNote === D.NOTE_NONE) {
				chn.nPortamentoDest = 0;
			} else {
				chn.nPortamentoDest = pIns!.pTuning!.GetStepDistance(chn.nNote, chn.m_PortamentoFineSteps, note, 0);
				// Here chn.nPortamentoDest means 'steps to slide'.
				chn.m_PortamentoFineSteps = -chn.nPortamentoDest;
			}
		}
		if(!bPorta && (this.m_nType & (XMMT2 | D.MOD_TYPE_MED))) {
			if(pSmp) {
				chn.nTranspose = pSmp.RelativeTone;
				chn.nFineTune = pSmp.nFineTune;
			}
		}
		if(!bPorta && pSmp && this.behaviour(D.kITMultiSampleBehaviour))
			chn.nC5Speed = pSmp.nC5Speed;
		if(bPorta && !chn.IsSamplePlaying()) {
			if(this.behaviour(D.kFT2PortaNoNote) && (!chn.HasMIDIOutput() || this.behaviour(D.kPluginIgnoreTonePortamento))) {
				chn.nPeriod = 0;
				return;
			} else if(this.behaviour(D.kITPortaNoNote)) {
				bPorta = false;
			}
		}
		if(this.UseFinetuneAndTranspose()) {
			note += chn.nTranspose;
			note = clamp(note, D.NOTE_MIN + 11, D.NOTE_MIN + 130);
		} else {
			note = clamp(note, D.NOTE_MIN, D.NOTE_MAX);
		}
		if(this.behaviour(D.kITRealNoteMapping)) {
			chn.nNote = (clamp(realnote, D.NOTE_MIN, D.NOTE_MAX));
		} else {
			chn.nNote = note;
		}
		chn.m_CalculateFreq = true;
		chn.isPaused = false;
		if ((!bPorta) || (this.m_nType & (D.MOD_TYPE_S3M | ITMPT)))
			chn.swapSampleIndex = chn.nNewIns = 0;
		let period = this.GetPeriodFromNote(note, chn.nFineTune, chn.nC5Speed);
		chn.nPanbrelloOffset = 0;
		if(this.behaviour(D.kITPanningReset))
			this.ApplyInstrumentPanning(chn, pIns, pSmp);
		if(this.behaviour(D.kITUpdateSampleGlobalVol))
			chn.UpdateInstrumentVolume(pSmp, pIns);
		if(this.behaviour(D.kITPitchPanSeparation) && pIns && pIns.nPPS) {
			if(!chn.nRestorePanOnNewNote)
				chn.nRestorePanOnNewNote = ((chn.nPan + 1) & 0xFFFF);
			chn.nPan = this.ProcessPitchPanSeparation(chn.nPan, origNote, pIns);
		}
		if(bResetEnv && !bPorta) {
			chn.nVolSwing = chn.nPanSwing = 0;
			chn.nResSwing = chn.nCutSwing = 0;
			if(pIns) {
				if(this.behaviour(D.kITNNAReset)) chn.nNNA = pIns.nNNA;
				if(!(pIns.VolEnv.dwFlags & D.ENV_CARRY)) chn.VolEnv.Reset();
				if(!(pIns.PanEnv.dwFlags & D.ENV_CARRY)) chn.PanEnv.Reset();
				if(!(pIns.PitchEnv.dwFlags & D.ENV_CARRY)) chn.PitchEnv.Reset();
				if(pIns.nVolSwing) {
					chn.nVolSwing = idiv((idiv((this.random(8) - 128) * pIns.nVolSwing, 64) + 1) * (this.behaviour(D.kITSwingBehaviour) ? chn.nInsVol : idiv(chn.nVolume + 1, 2)), 199);
				}
				if(pIns.nPanSwing) {
					chn.nPanSwing = (idiv((this.random(8) - 128) * pIns.nPanSwing * 4, 128));
					if(!this.behaviour(D.kITSwingBehaviour) && chn.nRestorePanOnNewNote === 0) {
						chn.nRestorePanOnNewNote = ((chn.nPan + 1) & 0xFFFF);
					}
				}
				if(pIns.nCutSwing) {
					const d = idiv(pIns.nCutSwing * ((this.random(8) - 128) + 1), 128);
					chn.nCutSwing = idiv(d * chn.nCutOff + 1, 128);
					chn.nRestoreCutoffOnNewNote = chn.nCutOff + 1;
				}
				if(pIns.nResSwing) {
					const d = idiv(pIns.nResSwing * ((this.random(8) - 128) + 1), 128);
					chn.nResSwing = idiv(d * chn.nResonance + 1, 128);
					chn.nRestoreResonanceOnNewNote = chn.nResonance + 1;
				}
			}
		}
		if(!pSmp) return;
		if(period) {
			if((!bPorta) || (!chn.nPeriod)) chn.nPeriod = period;
			if(!newTuning && (bPorta || !(this.behaviour(D.kFT2PortaTargetNoReset) || this.behaviour(D.kITClearPortaTarget) || this.m_nType === D.MOD_TYPE_MOD))) {
				chn.nPortamentoDest = period;
				chn.portaTargetReached = false;
			}
			if(!bPorta || (!chn.nLength && !(this.m_nType & D.MOD_TYPE_S3M))) {
				chn.pModSample = pSmp;
				chn.nLength = pSmp.nLength;
				chn.nLoopEnd = pSmp.nLength;
				chn.nLoopStart = 0;
				chn.setPos(0);
				if(((this.m_SongFlags & D.SONG_PT_MODE) || this.behaviour(D.kST3OffsetWithoutInstrument) || this.m_nType === D.MOD_TYPE_MED) && !chn.rowCommand.instr) {
					chn.setPosInt(Math.min(chn.prevNoteOffset, chn.nLength - 1));
				} else {
					chn.prevNoteOffset = 0;
				}
				chn.dwFlags = (chn.dwFlags & D.CHN_CHANNELFLAGS) | (pSmp.uFlags & D.CHN_SAMPLEFLAGS);
				chn.dwFlags &= ~D.CHN_PORTAMENTO;
				if((chn.dwFlags & D.CHN_SUSTAINLOOP)) {
					chn.nLoopStart = pSmp.nSustainStart;
					chn.nLoopEnd = pSmp.nSustainEnd;
					chn.setFlag(D.CHN_PINGPONGLOOP, (chn.dwFlags & D.CHN_PINGPONGSUSTAIN));
					chn.dwFlags |= D.CHN_LOOP;
					if (chn.nLength > chn.nLoopEnd) chn.nLength = chn.nLoopEnd;
				} else if((chn.dwFlags & D.CHN_LOOP)) {
					chn.nLoopStart = pSmp.nLoopStart;
					chn.nLoopEnd = pSmp.nLoopEnd;
					if (chn.nLength > chn.nLoopEnd) chn.nLength = chn.nLoopEnd;
				}
				if(this.behaviour(D.kMODOneShotLoops) && chn.nLoopStart === 0) chn.nLoopEnd = chn.nLength = pSmp.nLength;
				if((chn.dwFlags & D.CHN_REVERSE) && chn.nLength > 0) {
					chn.dwFlags |= D.CHN_PINGPONGFLAG;
					chn.setPosInt(chn.nLength - 1);
				}
				if(chn.nVibratoType < 4) {
					if(!this.behaviour(D.kITVibratoTremoloPanbrello) && (this.m_nType & ITMPT) && !(this.m_SongFlags & D.SONG_ITOLDEFFECTS))
						chn.nVibratoPos = 0x10;
					else if(this.m_nType === D.MOD_TYPE_MTM)
						chn.nVibratoPos = 0x20;
					else if(!(this.m_nType & (D.MOD_TYPE_DIGI | D.MOD_TYPE_DBM)))
						chn.nVibratoPos = 0;
				}
				if(!this.behaviour(D.kITVibratoTremoloPanbrello) && chn.nTremoloType < 4) {
					chn.nTremoloPos = 0;
				}
			}
			if(chn.posUInt() >= chn.nLength) chn.setPosInt(chn.nLoopStart);
		} else {
			bPorta = false;
		}
		if (!bPorta
			|| (!(this.m_nType & (ITMPT | D.MOD_TYPE_DBM)))
			|| ((chn.dwFlags & D.CHN_NOTEFADE) && !chn.nFadeOutVol)
			|| ((this.m_SongFlags & D.SONG_ITCOMPATGXX) && chn.rowCommand.instr !== 0)) {
			if((this.m_nType & (ITMPT | D.MOD_TYPE_DBM)) && (chn.dwFlags & D.CHN_NOTEFADE) && !chn.nFadeOutVol) {
				chn.ResetEnvelopes();
				if(!this.behaviour(D.kITVibratoTremoloPanbrello)) {
					chn.nAutoVibDepth = 0;
					chn.nAutoVibPos = 0;
				}
				chn.dwFlags &= ~D.CHN_NOTEFADE;
				chn.nFadeOutVol = 65536;
			}
			if ((!bPorta) || (!(this.m_SongFlags & D.SONG_ITCOMPATGXX)) || (chn.rowCommand.instr)) {
				if ((!(this.m_nType & XMMT2)) || (chn.rowCommand.instr)) {
					chn.dwFlags &= ~D.CHN_NOTEFADE;
					chn.nFadeOutVol = 65536;
				}
			}
		}
		if(this.behaviour(D.kITFT2DontResetNoteOffOnPorta) && bPorta && (!(this.m_SongFlags & D.SONG_ITCOMPATGXX) || chn.rowCommand.instr === 0))
			chn.dwFlags &= ~D.CHN_EXTRALOUD;
		else
			chn.dwFlags &= ~(D.CHN_EXTRALOUD | D.CHN_KEYOFF);
		if(!bPorta) {
			chn.triggerNote = true;
			chn.nLeftVU = chn.nRightVU = 0xFF;
			chn.dwFlags &= ~D.CHN_FILTER;
			chn.dwFlags |= D.CHN_FASTVOLRAMP;
			if(!this.behaviour(D.kITRetrigger) && !this.behaviour(D.kITTremor)) {
				if(!this.behaviour(D.kFT2Retrigger) && !this.behaviour(D.kFT2Tremor)) {
					chn.nRetrigCount = 0;
					chn.nTremorCount = 0;
				}
			}
			if(bResetEnv) {
				chn.nAutoVibDepth = 0;
				chn.nAutoVibPos = 0;
			}
			chn.rightVol = chn.leftVol = 0;
			if((chn.dwFlags & D.CHN_ADLIB) && this.m_opl && channelHint !== D.CHANNELINDEX_INVALID) {
				if(this.behaviour(D.kOPLNoteOffOnNoteChange))
					this.m_opl.NoteOff(channelHint);
				else if(this.behaviour(D.kOPLNoteStopWith0Hz))
					this.m_opl.Frequency(channelHint, 0, true, false);
			}
		}
		if (bManual) chn.dwFlags &= ~D.CHN_MUTE;
		if((chn.pModSample !== null && (chn.pModSample.uFlags & D.CHN_MUTE) && !bManual)
			|| (chn.pModInstrument !== null && (chn.pModInstrument.dwFlags & D.INS_MUTE) && !bManual)) {
			if (!bManual) chn.nPeriod = 0;
		}
		if(!bPorta) chn.paulaState.Reset();
		// Only these slides survive a new note
		chn.autoSlide &= (1 << AutoSlide.GlobalVolumeSlide) | (1 << AutoSlide.VolumeDownWithDuration);
	}

	ApplyInstrumentPanning(chn: ModChannel, instr: ModInstrument | null, smp: ModSample | null): void {
		let newPan: number | null = null;
		if(instr !== null && (instr.dwFlags & D.INS_SETPANNING))
			newPan = instr.nPan;
		if(smp !== null && (smp.uFlags & D.CHN_PANNING))
			newPan = smp.nPan;
		if(newPan !== null) {
			chn.SetInstrumentPan(newPan, this);
			if(this.behaviour(D.kPanOverride) && !(this.livePlayState.m_flags & D.SONG_SURROUNDPAN)) {
				chn.dwFlags &= ~D.CHN_SURROUND;
			}
		}
	}

	GetNNAChannel(nChn: number): number {
		for(let i = this.GetNumChannels(); i < this.m_PlayState.Chn.length; i++) {
			const c = this.m_PlayState.Chn[i];
			if(c.nLength)
				continue;
			return i;
		}
		let vol = 0x800100;
		if(nChn < this.m_PlayState.Chn.length) {
			const srcChn = this.m_PlayState.Chn[nChn];
			if(!srcChn.nFadeOutVol && srcChn.nLength)
				return D.CHANNELINDEX_INVALID;
			vol = (srcChn.nRealVolume << 9) | srcChn.nVolume;
		}
		let result = D.CHANNELINDEX_INVALID;
		let envpos = 0;
		for(let i = this.GetNumChannels(); i < this.m_PlayState.Chn.length; i++) {
			const c = this.m_PlayState.Chn[i];
			if((c.dwFlags & D.CHN_ADLIB) && (!this.m_opl || !this.m_opl.IsActive(i)))
				return i;
			if(c.nLength && !c.nFadeOutVol)
				return i;
			let v = (c.nRealVolume << 9) | c.nVolume;
			if((c.dwFlags & D.CHN_LOOP))
				v /= 2;
			if(!c.nLength && c.nMasterChn)
				v -= Math.min(c.nnaChannelAge * c.nnaChannelAge, 134217727) * 16;
			if((v < vol) || ((v === vol) && (c.VolEnv.nEnvPosition > envpos || !(c.VolEnv.flags & D.ENV_ENABLED)))) {
				envpos = c.VolEnv.nEnvPosition;
				vol = v;
				result = i;
			}
		}
		return result;
	}

	CheckNNA(nChn: number, instr: number, note: number, forceCut: boolean): number {
		const srcChn = this.m_PlayState.Chn[nChn];
		let pIns = null;
		if(!isNote(note))
			return D.CHANNELINDEX_INVALID;
		if(!(this.m_nType & (ITMPT | D.MOD_TYPE_MT2)) || !this.m_nInstruments || forceCut) {
			if((srcChn.dwFlags & D.CHN_MUTE))
				return D.CHANNELINDEX_INVALID;
			if(!srcChn.nLength || !(srcChn.rightVol | srcChn.leftVol))
				return D.CHANNELINDEX_INVALID;
			if((srcChn.dwFlags & D.CHN_ADLIB) && this.m_opl) {
				this.m_opl.NoteCut(nChn, false);
				return D.CHANNELINDEX_INVALID;
			}
			const nnaChn = this.GetNNAChannel(nChn);
			if(this.m_PlayState.m_lastMovedChannel === nChn)
				this.m_PlayState.m_lastMovedChannel = nnaChn;
			if(nnaChn === D.CHANNELINDEX_INVALID)
				return D.CHANNELINDEX_INVALID;
			const chn = this.m_PlayState.Chn[nnaChn];
			this.StopOldNNA(chn, nnaChn);
			chn.assign(srcChn);
			chn.dwFlags &= ~(D.CHN_VIBRATO | D.CHN_TREMOLO | D.CHN_MUTE | D.CHN_PORTAMENTO);
			chn.nPanbrelloOffset = 0;
			chn.nMasterChn = nChn + 1;
			chn.nCommand = D.CMD_NONE;
			chn.rowCommand.clear();
			chn.nFadeOutVol = 0;
			chn.dwFlags |= D.CHN_NOTEFADE | D.CHN_FASTVOLRAMP;
			chn.nnaChannelAge = 0;
			chn.nnaGeneration = srcChn.nnaGeneration = srcChn.nnaGeneration + 1;
			srcChn.nLength = 0;
			srcChn.setPos(0);
			srcChn.nROfs = srcChn.nLOfs = 0;
			srcChn.rightVol = srcChn.leftVol = 0;
			return nnaChn;
		}
		if(instr > this.m_nInstruments)
			instr = 0;
		let pSample = srcChn.pModSample;
		pIns = instr > 0 ? this.Instruments[instr] : srcChn.pModInstrument;
		let dnaNote = note;
		if(pIns !== null) {
			let smp = pIns.Keyboard[note - D.NOTE_MIN];
			if(!this.behaviour(D.kITDCTBehaviour) || !this.behaviour(D.kITRealNoteMapping))
				dnaNote = pIns.NoteMap[note - D.NOTE_MIN];
			if(smp > 0) {
				pSample = this.Samples[(smp <= this.m_nSamples) ? smp : 0];
			} else if(this.behaviour(D.kITEmptyNoteMapSlot) && !pIns.HasValidMIDIChannel()) {
				return D.CHANNELINDEX_INVALID;
			}
		}
		if((srcChn.dwFlags & D.CHN_MUTE))
			return D.CHANNELINDEX_INVALID;
		for(let i = nChn; i < this.m_PlayState.Chn.length; i++) {
			if(i < this.GetNumChannels() && i !== nChn)
				continue;
			const chn = this.m_PlayState.Chn[i];
			if((chn.nMasterChn === nChn + 1 || i === nChn) && chn.pModInstrument !== null) {
				let applyDNA = false;
				switch(chn.pModInstrument.nDCT) {
				case D.DuplicateCheckType.None:
					break;
				case D.DuplicateCheckType.Note:
					if(dnaNote !== D.NOTE_NONE && chn.nNote === dnaNote && pIns === chn.pModInstrument)
						applyDNA = true;
					break;
				case D.DuplicateCheckType.Sample:
					if(pSample !== null && pSample === chn.pModSample && (pIns === chn.pModInstrument || !this.behaviour(D.kITDCTBehaviour)))
						applyDNA = true;
					break;
				case D.DuplicateCheckType.Instrument:
					if(pIns === chn.pModInstrument)
						applyDNA = true;
					break;
				case D.DuplicateCheckType.Plugin:
					if(pIns && (pIns.nMixPlug) && (pIns.nMixPlug === chn.pModInstrument.nMixPlug)) {
						applyDNA = true;
					}
					break;
				}
				if(applyDNA) {
					switch(chn.pModInstrument.nDNA) {
					case D.DuplicateNoteAction.NoteCut:
						this.KeyOff(chn);
						chn.nVolume = 0;
						if((chn.dwFlags & D.CHN_ADLIB) && this.m_opl) this.m_opl.NoteCut(i);
						break;
					case D.DuplicateNoteAction.NoteOff:
						this.KeyOff(chn);
						if((chn.dwFlags & D.CHN_ADLIB) && this.m_opl) this.m_opl.NoteOff(i);
						break;
					case D.DuplicateNoteAction.NoteFade:
						chn.dwFlags |= D.CHN_NOTEFADE;
						if((chn.dwFlags & D.CHN_ADLIB) && this.m_opl && !this.behaviour(D.kOPLwithNNA)) this.m_opl.NoteOff(i);
						break;
					}
					if(!chn.nVolume) {
						chn.nFadeOutVol = 0;
						chn.dwFlags |= D.CHN_NOTEFADE | D.CHN_FASTVOLRAMP;
					}
				}
			}
		}
		this.m_PlayState.m_lastMovedChannel = D.CHANNELINDEX_INVALID;
		if(!srcChn.IsSamplePlaying())
			return D.CHANNELINDEX_INVALID;
		const nnaChn = this.GetNNAChannel(nChn);
		if(srcChn.pModInstrument === pIns)
			this.m_PlayState.m_lastMovedChannel = nnaChn;
		if(nnaChn === D.CHANNELINDEX_INVALID)
			return D.CHANNELINDEX_INVALID;
		const chn = this.m_PlayState.Chn[nnaChn];
		this.StopOldNNA(chn, nnaChn);
		chn.assign(srcChn);
		chn.dwFlags &= ~(D.CHN_VIBRATO | D.CHN_TREMOLO | D.CHN_PORTAMENTO);
		chn.nPanbrelloOffset = 0;
		chn.nMasterChn = nChn < this.GetNumChannels() ? nChn + 1 : 0;
		chn.nCommand = D.CMD_NONE;
		chn.nnaChannelAge = 0;
		chn.nnaGeneration = srcChn.nnaGeneration = srcChn.nnaGeneration + 1;
		const opl = chn.dwFlags & D.CHN_ADLIB ? this.m_opl : null;
		switch(srcChn.nNNA) {
		case D.NewNoteAction.NoteOff:
			this.KeyOff(chn);
			if(this.behaviour(D.kOPLwithNNA)) {
				opl?.MoveChannel(nChn, nnaChn);
				opl?.NoteOff(nnaChn);
			} else {
				opl?.NoteOff(nChn);
			}
			break;
		case D.NewNoteAction.NoteCut:
			chn.nFadeOutVol = 0;
			chn.dwFlags |= D.CHN_NOTEFADE;
			opl?.NoteCut(nChn);
			break;
		case D.NewNoteAction.NoteFade:
			chn.dwFlags |= D.CHN_NOTEFADE;
			if(this.behaviour(D.kOPLwithNNA)) opl?.MoveChannel(nChn, nnaChn);
			else opl?.NoteOff(nChn);
			break;
		case D.NewNoteAction.Continue:
			opl?.MoveChannel(nChn, nnaChn);
			break;
		}
		if(!chn.nVolume) {
			chn.nFadeOutVol = 0;
			chn.dwFlags |= D.CHN_NOTEFADE | D.CHN_FASTVOLRAMP;
		}
		srcChn.nLength = 0;
		srcChn.setPos(0);
		srcChn.nROfs = srcChn.nLOfs = 0;
		return nnaChn;
	}

	private StopOldNNA(chn: ModChannel, channel: number): void {
		if((chn.dwFlags & D.CHN_ADLIB) && this.m_opl) this.m_opl.NoteCut(channel);
	}

	/** Loads the AdLib patch of the current sample into the emulator. */
	private patchOPL(chn: ModChannel, nChn: number, force: boolean): void {
		if((chn.dwFlags & (D.CHN_MUTE | D.CHN_SYNCMUTE)) || !chn.pModSample || !(chn.pModSample.uFlags & D.CHN_ADLIB) || !this.m_opl) return;
		if(force || !this.m_opl.IsActive(nChn)) this.m_opl.Patch(nChn, chn.pModSample.adlib);
	}

	ProcessEffects(): boolean {
		this.m_PlayState.m_breakRow = D.ROWINDEX_INVALID;
		this.m_PlayState.m_patLoopRow = D.ROWINDEX_INVALID;
		this.m_PlayState.m_posJump = D.ORDERINDEX_INVALID;
		for(let nChn = 0; nChn < this.GetNumChannels(); nChn++) {
			const chn = this.m_PlayState.Chn[nChn];
			const tickCount = this.m_PlayState.m_nTickCount % (this.m_PlayState.m_nMusicSpeed + this.m_PlayState.m_nFrameDelay);
			let instr = chn.rowCommand.instr;
			let volcmd = chn.rowCommand.volcmd;
			let vol = chn.rowCommand.vol;
			let cmd = chn.rowCommand.command;
			let param = chn.rowCommand.param;
			let bPorta = chn.rowCommand.isTonePortamento();
			let nStartTick = 0;
			chn.isFirstTick = (this.m_PlayState.m_flags & D.SONG_FIRSTTICK) !== 0;
			if(this.m_plugins.length && (isPcNote(chn.rowCommand.note) || (cmd === D.CMD_NONE && chn.m_plugParamValueStep !== 0))) this.ProcessPcNote(chn);
			if(isPcNote(chn.rowCommand.note)) {
				chn.rowCommand.clear();
				instr = volcmd = vol = cmd = param = 0;
				bPorta = false;
			}
			if(this.behaviour(D.kITEmptyNoteMapSlotIgnoreCell) && instr > 0 && instr <= this.m_nInstruments
			 && this.Instruments[instr] !== null && !this.Instruments[instr]!.HasValidMIDIChannel()) {
				let note = (chn.rowCommand.note !== D.NOTE_NONE) ? chn.rowCommand.note : chn.nNewNote;
				if(isNote(note) && this.Instruments[instr]!.Keyboard[note - D.NOTE_MIN] === 0) {
					chn.nNewNote = chn.nLastNote = note;
					chn.nNewIns = instr;
					chn.rowCommand.clear();
					continue;
				}
			}
			const continueNote = !bPorta && this.behaviour(D.kContinueSampleWithoutInstr) && !chn.rowCommand.instr && (chn.dwFlags & D.CHN_LOOP) && chn.pCurrentSample;
			if(continueNote)
				bPorta = true;
			if(!(this.m_PlayState.m_flags & D.SONG_FIRSTTICK)) {
				this.InvertLoop(this.m_PlayState.Chn[nChn]);
			} else {
				if(instr) this.m_PlayState.Chn[nChn].nEFxOffset = 0;
			}
			if (cmd === D.CMD_DELAYCUT) {
				nStartTick = (param & 0xF0) >> 4;
				const cutAtTick = nStartTick + (param & 0x0F);
				this.NoteCut(nChn, cutAtTick, this.behaviour(D.kITSCxStopsSample));
			} else if ((cmd === D.CMD_MODCMDEX) || (cmd === D.CMD_S3MCMDEX)) {
				if ((!param) && (this.m_nType & (D.MOD_TYPE_S3M | ITMPT)))
					param = chn.nOldCmdEx;
				else
					chn.nOldCmdEx = param;
				if ((param & 0xF0) === 0xD0) {
					nStartTick = param & 0x0F;
					if(nStartTick === 0) {
						if(this.m_nType & ITMPT)
							nStartTick = 1;
						else if(this.m_nType === D.MOD_TYPE_S3M)
							continue;
					} else if(nStartTick >= (this.m_PlayState.m_nMusicSpeed + this.m_PlayState.m_nFrameDelay) && this.behaviour(D.kITOutOfRangeDelay)) {
						if(instr) {
							chn.nNewIns = instr;
						}
						continue;
					}
				} else if((this.m_PlayState.m_flags & D.SONG_FIRSTTICK)) {
					if((param & 0xF0) === 0xE0) {
						if(!(this.m_nType & (D.MOD_TYPE_S3M | ITMPT)) || !this.m_PlayState.m_nPatternDelay) {
							if(!(this.m_nType & D.MOD_TYPE_S3M) || (param & 0x0F) !== 0) {
								this.m_PlayState.m_nPatternDelay = 1 + (param & 0x0F);
							}
						}
					}
				}
			}
			if(this.m_nType === D.MOD_TYPE_MTM && cmd === D.CMD_MODCMDEX && (param & 0xF0) === 0xD0) {
				// Apparently, retrigger and note delay have the same behaviour in MultiTracker:
				// They both restart the note at tick x, and if there is a note on the same row, this note is started on the first tick.
				nStartTick = 0;
				param = 0x90 | (param & 0x0F);
			}
			if(nStartTick !== 0 && chn.rowCommand.note === D.NOTE_KEYOFF && chn.rowCommand.volcmd === D.VOLCMD_PANNING && this.behaviour(D.kFT2PanWithDelayedNoteOff)) {
				chn.rowCommand.volcmd = D.VOLCMD_NONE;
			}
			let triggerNote = (this.m_PlayState.m_nTickCount === nStartTick);
			if(this.behaviour(D.kFT2OutOfRangeDelay) && nStartTick >= this.m_PlayState.m_nMusicSpeed) {
				triggerNote = false;
			} else if(this.behaviour(D.kRowDelayWithNoteDelay) && nStartTick > 0 && tickCount === nStartTick) {
				triggerNote = true;
			}
			if(this.behaviour(D.kITFirstTickHandling)) {
				chn.isFirstTick = tickCount === nStartTick;
			}
			chn.triggerNote = false;
			if(this.behaviour(D.kFT2PortaDelay) && nStartTick !== 0) {
				bPorta = false;
			}
			if((this.m_SongFlags & D.SONG_PT_MODE) && instr && !this.m_PlayState.m_nTickCount) {
				chn.prevNoteOffset = 0;
				if(!triggerNote && chn.IsSamplePlaying()) {
					chn.nNewIns = instr;
					chn.swapSampleIndex = this.GetSampleIndex(chn.nLastNote, instr);
					if(instr <= this.m_nSamples) {
						chn.nVolume = this.Samples[instr].nVolume;
						chn.nFineTune = this.Samples[instr].nFineTune;
					}
				}
			}
			if(triggerNote) {
				let note = chn.rowCommand.note;
				if(instr) {
					chn.nNewIns = instr;
					chn.swapSampleIndex = this.GetSampleIndex(isNote(note) ? note : chn.nLastNote, instr);
				}
				if(isNote(note) && this.behaviour(D.kFT2Transpose)) {
					let transpose = chn.nTranspose;
					if(instr && !bPorta) {
						const sample = this.GetSampleIndex(note, instr);
						if(sample > 0)
							transpose = this.Samples[sample].RelativeTone;
					}
					const computedNote = note + transpose;
					if((computedNote < D.NOTE_MIN + 11 || computedNote > D.NOTE_MIN + 130)) {
						note = D.NOTE_NONE;
					}
				} else if((this.m_nType & (ITMPT | D.MOD_TYPE_J2B)) && this.m_nInstruments !== 0 && isNoteOrEmpty(note)) {
					let instrToCheck = ((instr !== 0) ? instr : chn.nOldIns);
					if(instrToCheck !== 0 && (instrToCheck > this.m_nInstruments || this.Instruments[instrToCheck] === null)) {
						note = D.NOTE_NONE;
						instr = 0;
					}
				}
				if(cmd === D.CMD_KEYOFF && param === 0 && this.behaviour(D.kFT2KeyOff)) {
					note = D.NOTE_NONE;
					instr = 0;
				}
				let retrigEnv = note === D.NOTE_NONE && instr !== 0;
				let reloadSampleSettings = (this.behaviour(D.kFT2ReloadSampleSettings) && instr !== 0);
				let keepInstr = (this.m_nType & ITMPT) || this.behaviour(D.kST3SampleSwap);
				if(this.behaviour(D.kMODSampleSwap)) {
					if(!chn.IsSamplePlaying() && instr <= this.m_nSamples && (this.Samples[instr].uFlags & D.CHN_LOOP))
						keepInstr = true;
				}
				if (this.m_nType & XMMT2) {
					if(note === D.NOTE_KEYOFF
						&& ((!instr && volcmd !== D.VOLCMD_VOLUME && cmd !== D.CMD_VOLUME) || !this.behaviour(D.kFT2KeyOff))
						&& (chn.pModInstrument === null || !(chn.pModInstrument.VolEnv.dwFlags & D.ENV_ENABLED))) {
						chn.dwFlags |= D.CHN_FASTVOLRAMP;
						chn.nVolume = 0;
						note = D.NOTE_NONE;
						instr = 0;
						retrigEnv = false;
						if((this.m_PlayState.m_flags & D.SONG_FIRSTTICK) && this.behaviour(D.kFT2NoteOffFlags))
							chn.dwFlags |= D.CHN_NOTEFADE;
					} else if(this.behaviour(D.kFT2RetrigWithNoteDelay) && !(this.m_PlayState.m_flags & D.SONG_FIRSTTICK)) {
						retrigEnv = true;
						bPorta = false;
						if(note === D.NOTE_NONE) {
							note = (chn.nNote - chn.nTranspose);
						} else if(note >= D.NOTE_MIN_SPECIAL) {
							note = D.NOTE_NONE;
							keepInstr = false;
							reloadSampleSettings = true;
						} else if(instr || !this.behaviour(D.kFT2NoteDelayWithoutInstr)) {
							keepInstr = true;
							reloadSampleSettings = true;
						}
					}
				}
				if((retrigEnv && !this.behaviour(D.kFT2ReloadSampleSettings)) || reloadSampleSettings) {
					let oldSample = null;
					if(this.m_nInstruments) {
						oldSample = chn.pModSample;
					} else if (instr <= this.m_nSamples) {
						oldSample = this.Samples[instr];
					}
					if(oldSample !== null) {
						if(!(oldSample.uFlags & D.SMP_NODEFAULTVOLUME) && (this.m_nType !== D.MOD_TYPE_S3M || oldSample.HasSampleData())) {
							chn.nVolume = oldSample.nVolume;
							chn.dwFlags |= D.CHN_FASTVOLRAMP;
						}
						if(reloadSampleSettings) {
							chn.SetInstrumentPan(oldSample.nPan, this);
						}
					}
				}
				if(this.behaviour(D.kFT2Tremor) && instr !== 0) {
					chn.nTremorCount = 0x20;
				}
				if(this.m_nInstruments && this.behaviour(D.kITInstrWithNoteOffOldEffects)
					&& instr && !isNote(note)) {
					if((bPorta && (this.m_SongFlags & D.SONG_ITCOMPATGXX))
						|| (!bPorta && (this.m_SongFlags & D.SONG_ITOLDEFFECTS))) {
						chn.ResetEnvelopes();
						chn.dwFlags |= D.CHN_FASTVOLRAMP;
						chn.nFadeOutVol = 65536;
					}
				}
				if(retrigEnv) {
					if(this.behaviour(D.kITInstrWithoutNote) || this.m_nType === D.MOD_TYPE_PLM) {
						let triggerAfterSmpEnd = this.behaviour(D.kITMultiSampleInstrumentNumber) && !chn.IsSamplePlaying();
						if(this.m_nInstruments) {
							if(instr <= this.m_nInstruments && (chn.pModInstrument !== this.Instruments[instr] || triggerAfterSmpEnd))
								note = chn.nNote;
						} else {
							if(instr < D.MAX_SAMPLES && (chn.pModSample !== this.Samples[instr] || triggerAfterSmpEnd))
								note = chn.nNote;
						}
					}
					if(this.m_nInstruments && (this.m_nType & (XMMT2 | D.MOD_TYPE_MED))) {
						chn.ResetEnvelopes();
						chn.dwFlags |= D.CHN_FASTVOLRAMP;
						chn.dwFlags &= ~D.CHN_NOTEFADE;
						chn.nAutoVibDepth = 0;
						chn.nAutoVibPos = 0;
						chn.nFadeOutVol = 65536;
						if(this.behaviour(D.kFT2NoteOffFlags))
							chn.dwFlags &= ~D.CHN_KEYOFF;
					}
					if (!keepInstr) instr = 0;
				}
				if (note >= D.NOTE_MIN_SPECIAL) {
					if(this.behaviour(D.kITInstrWithNoteOff) && instr) {
						const smp = this.GetSampleIndex(chn.nLastNote, instr);
						if(smp > 0 && !(this.Samples[smp].uFlags & D.SMP_NODEFAULTVOLUME))
							chn.nVolume = this.Samples[smp].nVolume;
					}
					if(!this.behaviour(D.kITInstrWithNoteOffOldEffects) || !(this.m_SongFlags & D.SONG_ITOLDEFFECTS))
						instr = 0;
				}
				const previousNewNote = chn.nNewNote;
				if(isNote(note)) {
					chn.nNewNote = chn.nLastNote = note;
					if(!bPorta) {
						this.CheckNNA(nChn, instr, note, false);
					}
					chn.RestorePanAndFilter();
				}
				if(instr) {
					let oldSample = chn.pModSample;
					const oldPlugin = this.getMixPlugin(chn, nChn);
					this.InstrumentChange(this.m_PlayState, nChn, instr, bPorta, true);
					this.patchOPL(chn, nChn, true);
					if(this.m_nType === D.MOD_TYPE_MOD) {
						if(!bPorta || !this.behaviour(D.kMODSampleSwap)) chn.nNewIns = 0;
					} else {
						if(!this.behaviour(D.kITInstrWithNoteOff) || isNote(note)) chn.nNewIns = 0;
					}
					if(oldSample !== null && oldSample !== chn.pModSample) {
						const target = oldPlugin ?? this.getChannelReverb(chn);
						if(target) {
							target.volDecayL += chn.nLOfs;
							target.volDecayR += chn.nROfs;
						} else {
							this.m_dryLOfsVol += chn.nLOfs;
							this.m_dryROfsVol += chn.nROfs;
						}
						chn.nLOfs = 0;
						chn.nROfs = 0;
					}
					if(this.behaviour(D.kITPortamentoSwapResetsPos)) {
						if(isNote(note) && oldSample !== chn.pModSample) {
							chn.setPos(0);
						}
					} else if((this.m_nType & ITMPT) && oldSample !== chn.pModSample && isNote(note)) {
						bPorta = false;
					} else if(this.behaviour(D.kST3SampleSwap) && oldSample !== chn.pModSample && (bPorta || !isNote(note)) && chn.posUInt() > chn.nLength) {
						chn.nLength = 0;
					} else if(this.behaviour(D.kMODSampleSwap) && !chn.IsSamplePlaying()) {
						chn.setPos(0);
					}
				}
				if (note !== D.NOTE_NONE) {
					const instrChange = (!instr) && (chn.nNewIns) && isNote(note);
					if(instrChange) {
						if(this.behaviour(D.kITEmptyNoteMapSlotIgnoreCell) && isNote(previousNewNote))
							chn.nNewNote = previousNewNote;
						this.InstrumentChange(this.m_PlayState, nChn, chn.nNewIns, bPorta, chn.pModSample === null && chn.pModInstrument === null, !(this.m_nType & XMMT2));
						chn.nNewNote = note;
						chn.swapSampleIndex = chn.nNewIns = 0;
					}
					this.patchOPL(chn, nChn, !!instrChange);
					this.NoteChange(chn, note, bPorta, !(this.m_nType & XMMT2), false, nChn);
					if(continueNote)
						chn.nPeriod = chn.nPortamentoDest;
					if(isNote(note))
						this.HandleDigiSamplePlayDirection(nChn);
					if ((bPorta) && (this.m_nType & XMMT2) && (instr)) {
						chn.dwFlags |= D.CHN_FASTVOLRAMP;
						chn.ResetEnvelopes();
						chn.nAutoVibDepth = 0;
						chn.nAutoVibPos = 0;
					}
					if((chn.dwFlags & D.CHN_ADLIB) && this.m_opl
						&& ((note === D.NOTE_NOTECUT || note === D.NOTE_KEYOFF) || (note === D.NOTE_FADE && !this.behaviour(D.kOPLFlexibleNoteOff)))) {
						if(this.behaviour(D.kOPLNoteStopWith0Hz))
							this.m_opl.Frequency(nChn, 0, true, false);
						this.m_opl.NoteOff(nChn);
					}
				}
				if (volcmd === D.VOLCMD_VOLUME) {
					if (vol > 64) vol = 64;
					chn.nVolume = vol << 2;
					chn.dwFlags |= D.CHN_FASTVOLRAMP;
				} else
				if (volcmd === D.VOLCMD_PANNING) {
					this.Panning(chn, vol, Pan6bit);
				}
				if(this.m_nInstruments) this.ProcessMidiOut(nChn);
			}
			if(this.behaviour(D.kST3NoMutedChannels) && (this.ChnSettings[nChn].dwFlags & D.CHN_MUTE))
				continue;
			if(!this.m_PlayState.m_nTickCount)
				this.ResetAutoSlides(chn);
			let doVolumeColumn = this.m_PlayState.m_nTickCount >= nStartTick;
			if(this.behaviour(D.kFT2VolColDelay) && nStartTick !== 0) {
				doVolumeColumn = this.m_PlayState.m_nTickCount !== 0 && (this.m_PlayState.m_nTickCount !== nStartTick || (chn.rowCommand.instr === 0 && volcmd !== D.VOLCMD_TONEPORTAMENTO));
			}
			if(this.behaviour(D.kITDoublePortamentoSlides) && chn.isFirstTick) {
				const effectColumnTonePorta = (cmd === D.CMD_TONEPORTAMENTO || cmd === D.CMD_TONEPORTAVOL);
				if(effectColumnTonePorta)
					this.InitTonePortamento(chn, ((cmd === D.CMD_TONEPORTAVOL ? 0 : param) & 0xFFFF));
				if(volcmd === D.VOLCMD_TONEPORTAMENTO)
					this.InitTonePortamento(chn, this.GetVolCmdTonePorta(chn.rowCommand, nStartTick)[0]);
				if(vol && (volcmd === D.VOLCMD_PORTAUP || volcmd === D.VOLCMD_PORTADOWN)) {
					chn.nOldPortaUp = chn.nOldPortaDown = vol << 2;
					if(!effectColumnTonePorta && this.TonePortamentoSharesEffectMemory())
						chn.portamentoSlide = vol << 2;
				}
				if(param && (cmd === D.CMD_PORTAMENTOUP || cmd === D.CMD_PORTAMENTODOWN)) {
					chn.nOldPortaUp = chn.nOldPortaDown = param;
					if(this.TonePortamentoSharesEffectMemory())
						chn.portamentoSlide = param;
				}
			}
			if(volcmd > D.VOLCMD_PANNING && doVolumeColumn) {
				if(volcmd === D.VOLCMD_TONEPORTAMENTO) {
					const [porta, clearEffectCommand] = this.GetVolCmdTonePorta(chn.rowCommand, nStartTick);
					if(clearEffectCommand)
						cmd = D.CMD_NONE;
					this.TonePortamento(nChn, porta);
				} else {
					if(this.behaviour(D.kFT2VolColMemory) && vol === 0) {
						switch(volcmd) {
						case D.VOLCMD_VOLUME:
						case D.VOLCMD_PANNING:
						case D.VOLCMD_VIBRATODEPTH:
							break;
						case D.VOLCMD_PANSLIDELEFT:
							if(!(this.m_PlayState.m_flags & D.SONG_FIRSTTICK)) {
								chn.nPan = 0;
							}
							// falls through
						default:
							volcmd = D.VOLCMD_NONE;
						}
					} else if(!this.behaviour(D.kITVolColMemory) && volcmd !== D.VOLCMD_PLAYCONTROL) {
						if(vol) chn.nOldVolParam = vol; else vol = chn.nOldVolParam;
					}
					switch(volcmd) {
					case D.VOLCMD_VOLSLIDEUP:
					case D.VOLCMD_VOLSLIDEDOWN:
						if(vol === 0 && this.behaviour(D.kITVolColMemory)) {
							vol = chn.nOldVolParam;
							if(vol === 0)
								break;
						} else {
							chn.nOldVolParam = vol;
						}
						this.VolumeSlide(chn, ((volcmd === D.VOLCMD_VOLSLIDEUP ? (vol << 4) : vol) & 0xFF), this.behaviour(D.kITVolColNoSlidePropagation));
						break;
					case D.VOLCMD_FINEVOLUP:
						if(this.m_PlayState.m_nTickCount === nStartTick || !this.behaviour(D.kITVolColMemory)) {
							this.FineVolumeUp(chn, vol, this.behaviour(D.kITVolColMemory));
						}
						break;
					case D.VOLCMD_FINEVOLDOWN:
						if(this.m_PlayState.m_nTickCount === nStartTick || !this.behaviour(D.kITVolColMemory)) {
							this.FineVolumeDown(chn, vol, this.behaviour(D.kITVolColMemory));
						}
						break;
					case D.VOLCMD_VIBRATOSPEED:
						if(this.behaviour(D.kFT2VolColVibrato))
							chn.nVibratoSpeed = vol & 0x0F;
						else
							this.Vibrato(chn, vol << 4);
						break;
					case D.VOLCMD_VIBRATODEPTH:
						this.Vibrato(chn, vol);
						break;
					case D.VOLCMD_PANSLIDELEFT:
						this.PanningSlide(chn, vol, !this.behaviour(D.kFT2VolColMemory));
						break;
					case D.VOLCMD_PANSLIDERIGHT:
						this.PanningSlide(chn, ((vol << 4) & 0xFF), !this.behaviour(D.kFT2VolColMemory));
						break;
					case D.VOLCMD_PORTAUP:
						this.PortamentoUp(nChn, ((vol << 2) & 0xFF), this.behaviour(D.kITVolColFinePortamento));
						break;
					case D.VOLCMD_PORTADOWN:
						this.PortamentoDown(nChn, ((vol << 2) & 0xFF), this.behaviour(D.kITVolColFinePortamento));
						break;
					case D.VOLCMD_OFFSET:
						if(triggerNote && chn.pModSample && !(chn.pModSample.uFlags & D.CHN_ADLIB) && vol <= 9) {
							let offset;
							if(vol === 0)
								offset = chn.oldOffset;
							else
								offset = chn.oldOffset = chn.pModSample.cues[vol - 1];
							this.SampleOffset(chn, offset);
						}
						break;
					case D.VOLCMD_PLAYCONTROL:
						if(chn.isFirstTick)
							chn.PlayControl(vol);
						break;
					default:
						break;
					}
				}
			}
			if(cmd !== D.CMD_NONE) switch (cmd) {
			case D.CMD_VOLUME:
				if((this.m_PlayState.m_flags & D.SONG_FIRSTTICK)) {
					chn.nVolume = (param < 64) ? param * 4 : 256;
					chn.dwFlags |= D.CHN_FASTVOLRAMP;
				}
				break;
			case D.CMD_VOLUME8:
				if((this.m_PlayState.m_flags & D.SONG_FIRSTTICK)) {
					chn.nVolume = param;
					chn.dwFlags |= D.CHN_FASTVOLRAMP;
				}
				break;
			case D.CMD_PORTAMENTOUP:
				if(param || !(this.m_nType & D.MOD_TYPE_MOD))
					this.PortamentoUp(nChn, param, false);
				break;
			case D.CMD_PORTAMENTODOWN:
				if(param || !(this.m_nType & D.MOD_TYPE_MOD))
					this.PortamentoDown(nChn, param, false);
				break;
			case D.CMD_AUTO_PORTAUP:
				chn.setAutoSlide(AutoSlide.PortamentoUp, param !== 0);
				chn.nOldPortaUp = param;
				break;
			case D.CMD_AUTO_PORTADOWN:
				chn.setAutoSlide(AutoSlide.PortamentoDown, param !== 0);
				chn.nOldPortaDown = param;
				break;
			case D.CMD_AUTO_PORTAUP_FINE:
				chn.setAutoSlide(AutoSlide.FinePortamentoUp, param !== 0);
				chn.nOldFinePortaUpDown = param;
				break;
			case D.CMD_AUTO_PORTADOWN_FINE:
				chn.setAutoSlide(AutoSlide.FinePortamentoDown, param !== 0);
				chn.nOldFinePortaUpDown = param;
				break;
			case D.CMD_AUTO_PORTAMENTO_FC:
				chn.setAutoSlide(AutoSlide.PortamentoFC, param !== 0);
				chn.nOldPortaUp = chn.nOldPortaDown = param;
				break;
			case D.CMD_VOLUMESLIDE:
				if (param || (this.m_nType !== D.MOD_TYPE_MOD)) this.VolumeSlide(chn, param);
				break;
			case D.CMD_TONEPORTAMENTO:
				this.TonePortamento(nChn, param);
				break;
			case D.CMD_TONEPORTAVOL:
				if(param || this.m_nType !== D.MOD_TYPE_MOD) {
					if(!chn.isFirstTick || !this.behaviour(D.kS3MIgnoreCombinedFineSlides))
						this.VolumeSlide(chn, param);
				}
				this.TonePortamento(nChn, 0);
				break;
			case D.CMD_VIBRATO:
				this.Vibrato(chn, param);
				break;
			case D.CMD_VIBRATOVOL:
				if(param || this.m_nType !== D.MOD_TYPE_MOD) {
					if(!chn.isFirstTick || !this.behaviour(D.kS3MIgnoreCombinedFineSlides))
						this.VolumeSlide(chn, param);
				}
				this.Vibrato(chn, 0);
				break;
			case D.CMD_SPEED:
				if((this.m_PlayState.m_flags & D.SONG_FIRSTTICK))
					this.SetSpeed(param);
				break;
			case D.CMD_TEMPO:
				if(this.behaviour(D.kMODVBlankTiming)) {
					if((this.m_PlayState.m_flags & D.SONG_FIRSTTICK) && param !== 0)
						this.SetSpeed(param);
				} else {
					param = this.CalculateXParam(this.m_PlayState.m_nPattern, this.m_PlayState.m_nRow, nChn).value;
					if (this.m_nType & (D.MOD_TYPE_S3M | ITMPT)) {
						if (param) chn.nOldTempo = param; else param = chn.nOldTempo;
					}
					this.SetTempo(param);
				}
				break;
			case D.CMD_OFFSET:
				if(triggerNote) {
					if(bPorta && (this.m_nType & (D.MOD_TYPE_XM | D.MOD_TYPE_DBM)))
						break;
					this.ProcessSampleOffset(chn, nChn);
				}
				break;
			case D.CMD_OFFSETPERCENTAGE:
				if(triggerNote)
					this.SampleOffset(chn, muldiv(chn.nLength, param, 256));
				break;
			case D.CMD_ARPEGGIO:
				if(this.m_PlayState.m_nTickCount) break;
				if((!chn.nPeriod || !chn.nNote)
					&& (chn.pModInstrument === null || !chn.pModInstrument.HasValidMIDIChannel())
					&& !this.behaviour(D.kITArpeggio) && (this.m_nType & ITMPT)) break;
				if (!param && (this.m_nType & (D.MOD_TYPE_XM | D.MOD_TYPE_MOD))) break;
				chn.nCommand = D.CMD_ARPEGGIO;
				if (param) chn.nArpeggio = param;
				break;
			case D.CMD_RETRIG:
				if (this.m_nType & XMMT2) {
					if (!(param & 0xF0)) param |= chn.nRetrigParam & 0xF0;
					if (!(param & 0x0F)) param |= chn.nRetrigParam & 0x0F;
					param |= 0x100;
				}
				if(this.behaviour(D.kITRetrigger)) {
					if (param) chn.nRetrigParam = ((param & 0xFF) & 0xFF);
					this.RetrigNote(nChn, chn.nRetrigParam, (volcmd === D.VOLCMD_OFFSET) ? vol + 1 : 0);
				} else {
					if (param) chn.nRetrigParam = ((param & 0xFF) & 0xFF); else param = chn.nRetrigParam;
					this.RetrigNote(nChn, param, (volcmd === D.VOLCMD_OFFSET) ? vol + 1 : 0);
				}
				break;
			case D.CMD_TREMOR:
				if(!(this.m_PlayState.m_flags & D.SONG_FIRSTTICK)) {
					break;
				}
				if(this.behaviour(D.kITTremor)) {
					if(param && !(this.m_SongFlags & D.SONG_ITOLDEFFECTS)) {
						if(param & 0xF0)
							param -= 0x10;
						if(param & 0x0F)
							param -= 0x01;
						chn.nTremorParam = param;
					}
					chn.nTremorCount |= 0x80;
				} else if(this.behaviour(D.kFT2Tremor)) {
					chn.nTremorCount |= 0x80;
				}
				chn.nCommand = D.CMD_TREMOR;
				if(param)
					chn.nTremorParam = param;
				break;
			case D.CMD_GLOBALVOLUME:
				if(!(this.m_PlayState.m_flags & D.SONG_FIRSTTICK))
					break;
				if (!(this.m_nType & GLOBALVOL_7BIT_FORMATS)) param *= 2;
				if(param <= 128) {
					this.m_PlayState.m_nGlobalVolume = param * 2;
				} else if(!(this.m_nType & (D.MOD_TYPE_S3M | ITMPT))) {
					this.m_PlayState.m_nGlobalVolume = 256;
				}
				this.m_PlayState.Chn[this.behaviour(D.kPerChannelGlobalVolSlide) ? nChn : 0].setAutoSlide(AutoSlide.GlobalVolumeSlide, false);
				break;
			case D.CMD_GLOBALVOLSLIDE:
				this.GlobalVolSlide(this.m_PlayState, param, this.behaviour(D.kPerChannelGlobalVolSlide) ? nChn : 0);
				break;
			case D.CMD_PANNING8:
				if((this.m_PlayState.m_flags & D.SONG_FIRSTTICK)) {
					this.Panning(chn, param, Pan8bit);
				}
				break;
			case D.CMD_PANNINGSLIDE:
				this.PanningSlide(chn, param);
				break;
			case D.CMD_TREMOLO:
				this.Tremolo(chn, param);
				break;
			case D.CMD_FINEVIBRATO:
				this.FineVibrato(chn, param);
				break;
			case D.CMD_MODCMDEX:
				this.ExtendedMODCommands(nChn, param);
				break;
			case D.CMD_S3MCMDEX:
				this.ExtendedS3MCommands(nChn, param);
				break;
			case D.CMD_KEYOFF:
				if(this.behaviour(D.kFT2KeyOff)) {
					if (this.m_PlayState.m_nTickCount === param) {
						if(chn.pModInstrument === null || !(chn.pModInstrument.VolEnv.dwFlags & D.ENV_ENABLED)) {
							if(param === 0 && (chn.rowCommand.instr || chn.rowCommand.volcmd !== D.VOLCMD_NONE)) {
								chn.dwFlags |= D.CHN_NOTEFADE;
							}
							else {
								chn.dwFlags |= D.CHN_FASTVOLRAMP;
								chn.nVolume = 0;
							}
						}
						this.KeyOff(chn);
					}
				}
				else {
					if((this.m_PlayState.m_flags & D.SONG_FIRSTTICK))
						this.KeyOff(chn);
				}
				break;
			case D.CMD_XFINEPORTAUPDOWN:
				switch(param & 0xF0) {
				case 0x10:
					this.ExtraFinePortamentoUp(chn, param & 0x0F);
					break;
				case 0x20:
					this.ExtraFinePortamentoDown(chn, param & 0x0F);
					break;
				case 0x50:
				case 0x60:
				case 0x70:
				case 0x90:
				case 0xA0:
					if(!this.behaviour(D.kFT2RestrictXCommand)) this.ExtendedS3MCommands(nChn, param);
					break;
				}
				break;
			case D.CMD_FINETUNE:
			case D.CMD_FINETUNE_SMOOTH:
				if((this.m_PlayState.m_flags & D.SONG_FIRSTTICK) || cmd === D.CMD_FINETUNE_SMOOTH)
					this.SetFinetune(chn, nChn, cmd === D.CMD_FINETUNE_SMOOTH);
				break;
			case D.CMD_CHANNELVOLUME:
				if(!(this.m_PlayState.m_flags & D.SONG_FIRSTTICK)) break;
				if (param <= 64) {
					chn.nGlobalVol = param;
					chn.dwFlags |= D.CHN_FASTVOLRAMP;
				}
				break;
			case D.CMD_CHANNELVOLSLIDE:
				this.ChannelVolSlide(chn, param);
				break;
			case D.CMD_PANBRELLO:
				this.Panbrello(chn, param);
				break;
			case D.CMD_SETENVPOSITION:
				if((this.m_PlayState.m_flags & D.SONG_FIRSTTICK)) {
					chn.VolEnv.nEnvPosition = param;
					if(!this.behaviour(D.kFT2SetPanEnvPos) || (chn.VolEnv.flags & D.ENV_SUSTAIN)) {
						chn.PanEnv.nEnvPosition = param;
						chn.PitchEnv.nEnvPosition = param;
					}
				}
				break;
			case D.CMD_POSITIONJUMP:
				this.PositionJump(this.m_PlayState, nChn);
				break;
			case D.CMD_PATTERNBREAK: {
				const row = this.PatternBreak(this.m_PlayState, nChn, param);
				if(row !== D.ROWINDEX_INVALID) {
					this.m_PlayState.m_breakRow = row;
					if((this.m_PlayState.m_flags & D.SONG_PATTERNLOOP)) {
						this.m_PlayState.m_posJump = this.m_PlayState.m_nCurrentOrder;
					}
				}
				break;
			}
			case D.CMD_NOTESLIDEUP:
			case D.CMD_NOTESLIDEDOWN:
			case D.CMD_NOTESLIDEUPRETRIG:
			case D.CMD_NOTESLIDEDOWNRETRIG:
				this.NoteSlide(chn, param, cmd === D.CMD_NOTESLIDEUP || cmd === D.CMD_NOTESLIDEUPRETRIG, cmd === D.CMD_NOTESLIDEUPRETRIG || cmd === D.CMD_NOTESLIDEDOWNRETRIG);
				break;
			case D.CMD_REVERSEOFFSET:
				this.ReverseSampleOffset(chn, param);
				break;
			case D.CMD_DBMECHO:
				if(!this.m_PlayState.m_nTickCount) this.ToggleDbmEcho(nChn, param >> 4, param & 0x0F);
				break;
			case D.CMD_DIGIREVERSESAMPLE:
				this.DigiBoosterSampleReverse(chn, param);
				break;
			case D.CMD_AUTO_VOLUMESLIDE:
				this.AutoVolumeSlide(chn, param);
				break;
			case D.CMD_VOLUMEDOWN_ETX:
				if(chn.isFirstTick)
					this.VolumeDownETX(chn, param);
				break;
			case D.CMD_TONEPORTA_DURATION:
				if(chn.rowCommand.isNote() && triggerNote)
					this.TonePortamentoWithDuration(chn, param);
				break;
			case D.CMD_VOLUMEDOWN_DURATION:
				if(this.m_PlayState.m_nTickCount === 0)
					this.ChannelVolumeDownWithDuration(chn, param);
				break;
			default:
				break;
			}
			if(this.behaviour(D.kST3EffectMemory) && cmd !== D.CMD_NONE && param !== 0) {
				this.UpdateS3MEffectMemory(chn, param);
			}
			if(chn.rowCommand.instr) {
				chn.nOldIns = chn.rowCommand.instr;
			}
			this.ProcessAutoSlides(nChn);
		}
		if((this.m_PlayState.m_flags & D.SONG_FIRSTTICK)) {
			if(this.HandleNextRow(this.m_PlayState, this.Order, true))
				this.m_PlayState.m_flags |= D.SONG_BREAKTOROW;
		}
		return true;
	}

	HandleNextRow(state: PlayState, order: ModSequence, honorPatternLoop: boolean): boolean {
		const doPatternLoop = (state.m_patLoopRow !== D.ROWINDEX_INVALID);
		const doBreakRow = (state.m_breakRow !== D.ROWINDEX_INVALID);
		const doPosJump = (state.m_posJump !== D.ORDERINDEX_INVALID);
		let breakToRow = false;
		if((doBreakRow || doPosJump)
		 && (!doPatternLoop
		 || this.behaviour(D.kFT2PatternLoopWithJumps)
		 || (this.behaviour(D.kITPatternLoopWithJumps) && doPosJump)
		 || (this.behaviour(D.kITPatternLoopWithJumpsOld) && doPosJump))) {
			if(!doPosJump)
				state.m_posJump = state.m_nCurrentOrder + 1;
			if(!doBreakRow)
				state.m_breakRow = 0;
			breakToRow = true;
			if(state.m_posJump >= order.length)
				state.m_posJump = order.restartPos;
			if(state.m_posJump !== state.m_nCurrentOrder
			 && !this.behaviour(D.kITPatternLoopBreak) && !this.behaviour(D.kFT2PatternLoopWithJumps) && this.m_nType !== D.MOD_TYPE_MOD) {
				for(let i = 0; i < this.GetNumChannels(); i++) {
					state.Chn[i].nPatternLoopCount = 0;
				}
			}
			state.m_nNextRow = state.m_breakRow;
			if(!honorPatternLoop || !(this.livePlayState.m_flags & D.SONG_PATTERNLOOP))
				state.m_nNextOrder = state.m_posJump;
		} else if(doPatternLoop) {
			state.m_nNextOrder = state.m_nCurrentOrder;
			state.m_nNextRow = state.m_patLoopRow;
			if(state.m_nPatternDelay
			 && (this.m_nType !== D.MOD_TYPE_IT || !this.behaviour(D.kITPatternLoopWithJumps))
			 && this.m_nType !== D.MOD_TYPE_S3M) {
				state.m_nNextRow++;
			}
			if(state.m_patLoopRow >= this.Patterns[state.m_nPattern]!.numRows) {
				state.m_nNextOrder++;
				state.m_nNextRow = 0;
			}
		}
		return breakToRow;
	}

	/** Ends automatic slides that are interrupted by the commands on the current row. */
	private ResetAutoSlides(chn: ModChannel): void {
		const cmd = chn.rowCommand.command, volcmd = chn.rowCommand.volcmd;
		if(cmd !== D.CMD_NONE && this.m_nType === D.MOD_TYPE_669) {
			chn.autoSlide = 0;
			return;
		}
		if(!chn.autoSlide) return;
		if(cmd === D.CMD_NONE || !chn.rowCommand.param) chn.setAutoSlide(AutoSlide.VolumeSlideSTK, false);
		if(cmd === D.CMD_CHANNELVOLUME || cmd === D.CMD_CHANNELVOLSLIDE) chn.setAutoSlide(AutoSlide.VolumeDownWithDuration, false);
		if(!chn.rowCommand.isTonePortamento() && chn.rowCommand.isAnyPitchSlide()) {
			chn.autoSlide &= ~((1 << AutoSlide.FinePortamentoDown) | (1 << AutoSlide.PortamentoDown) | (1 << AutoSlide.FinePortamentoUp) | (1 << AutoSlide.PortamentoUp));
		}
		if(cmd === D.CMD_VOLUME || cmd === D.CMD_AUTO_VOLUMESLIDE || cmd === D.CMD_VOLUMEDOWN_ETX || chn.rowCommand.isNormalVolumeSlide()
			|| volcmd === D.VOLCMD_VOLUME || volcmd === D.VOLCMD_VOLSLIDEUP || volcmd === D.VOLCMD_VOLSLIDEDOWN
			|| volcmd === D.VOLCMD_FINEVOLUP || volcmd === D.VOLCMD_FINEVOLDOWN) {
			chn.autoSlide &= ~((1 << AutoSlide.FineVolumeSlideUp) | (1 << AutoSlide.FineVolumeSlideDown) | (1 << AutoSlide.VolumeDownETX));
		}
	}

	private ProcessAutoSlides(channel: number): void {
		const chn = this.m_PlayState.Chn[channel];
		if(!chn.autoSlide) return;
		this.ProcessAutoPitchSlides(channel);
		if(chn.isAutoSlide(AutoSlide.FineVolumeSlideUp) && chn.rowCommand.command !== D.CMD_AUTO_VOLUMESLIDE)
			this.FineVolumeUp(chn, 0, false);
		if(chn.isAutoSlide(AutoSlide.FineVolumeSlideDown) && chn.rowCommand.command !== D.CMD_AUTO_VOLUMESLIDE)
			this.FineVolumeDown(chn, 0, false);
		if(chn.isAutoSlide(AutoSlide.VolumeDownETX))
			chn.nVolume = Math.max(0, chn.nVolume - chn.nOldVolumeSlide);
		if(chn.isAutoSlide(AutoSlide.VolumeSlideSTK))
			this.VolumeSlide(chn, 0);
		if(chn.isAutoSlide(AutoSlide.GlobalVolumeSlide) && chn.rowCommand.command !== D.CMD_GLOBALVOLSLIDE)
			this.GlobalVolSlide(this.m_PlayState, chn.nOldGlobalVolSlide, channel);
		if(chn.isAutoSlide(AutoSlide.VolumeDownWithDuration))
			this.ChannelVolumeDownWithDuration(chn);
		if(chn.isAutoSlide(AutoSlide.Vibrato))
			chn.dwFlags |= D.CHN_VIBRATO;
		if(chn.isAutoSlide(AutoSlide.Tremolo))
			chn.dwFlags |= D.CHN_TREMOLO;
	}

	private ProcessAutoPitchSlides(channel: number, portaDuration?: number): void {
		const chn = this.m_PlayState.Chn[channel];
		if(chn.isAutoSlide(AutoSlide.TonePortamento) && !chn.rowCommand.isTonePortamento())
			this.TonePortamento(channel, chn.portamentoSlide);
		else if(chn.isAutoSlide(AutoSlide.TonePortamentoWithDuration))
			this.TonePortamentoWithDuration(chn, portaDuration);
		if(chn.isAutoSlide(AutoSlide.PortamentoUp))
			this.PortamentoUp(channel, chn.nOldPortaUp, true);
		else if(chn.isAutoSlide(AutoSlide.PortamentoDown))
			this.PortamentoDown(channel, chn.nOldPortaDown, true);
		else if(chn.isAutoSlide(AutoSlide.FinePortamentoUp))
			this.FinePortamentoUp(chn, chn.nOldFinePortaUpDown);
		else if(chn.isAutoSlide(AutoSlide.FinePortamentoDown))
			this.FinePortamentoDown(chn, chn.nOldFinePortaUpDown);
		if(chn.isAutoSlide(AutoSlide.PortamentoFC)) {
			chn.fcPortaTick = !chn.fcPortaTick;
			if(chn.fcPortaTick) chn.nPeriod -= toInt8(chn.nOldPortaUp) * 4;
		}
	}

	/** Extended pattern cells that control plugin parameters. */
	private ProcessPcNote(chn: ModChannel): void {
		const s = this.m_PlayState, cell = chn.rowCommand;
		const targetValue = f32((cell.command * 256 + cell.param) / 999);
		if(cell.note === D.NOTE_PC) this.m_plugins[cell.instr - 1]?.setParameter(cell.volcmd * 256 + cell.vol, targetValue);
		// The row data is cleared after the first tick, so the following ticks are recognised by the step.
		// The effect column must be empty because MIDI macros use the step as well.
		if(cell.note !== D.NOTE_PCS && (cell.command !== D.CMD_NONE || chn.m_plugParamValueStep === 0)) return;
		const firstTick = (s.m_flags & D.SONG_FIRSTTICK) !== 0;
		if(firstTick) chn.m_RowPlug = cell.instr;
		const plugin = this.m_plugins[chn.m_RowPlug - 1];
		if(!plugin) return;
		if(firstTick) {
			chn.m_RowPlugParam = cell.volcmd * 256 + cell.vol;
			chn.m_plugParamTargetValue = targetValue;
			chn.m_plugParamValueStep = f32(f32(targetValue - plugin.getParameter(chn.m_RowPlugParam)) / s.TicksOnRow());
		}
		// On the last tick, the parameter is set exactly to the target value.
		if(s.m_nTickCount + 1 === s.TicksOnRow()) plugin.setParameter(chn.m_RowPlugParam, chn.m_plugParamTargetValue);
		else plugin.modifyParameter(chn.m_RowPlugParam, chn.m_plugParamValueStep);
	}

	/** Turns the DSP echo of DigiBooster Pro on or off, for a single channel or (type 1) for all of them. */
	private ToggleDbmEcho(nChn: number, type: number, enable: number): void {
		if(type > 2 || enable > 1) return;
		for(let i = type === 1 ? 0 : nChn; i < (type === 1 ? this.GetNumChannels() : nChn + 1); i++) {
			const chn = this.m_PlayState.Chn[i];
			chn.dwFlags = enable ? chn.dwFlags | D.CHN_NOFX : chn.dwFlags & ~D.CHN_NOFX;
		}
	}

	private SetFinetune(chn: ModChannel, nChn: number, isSmooth: boolean): void {
		const state = this.m_PlayState;
		let newTuning = Math.min(this.CalculateXParam(state.m_nPattern, state.m_nRow, nChn).value - 0x8000, 32767);
		if(isSmooth) {
			const ticksLeft = state.TicksOnRow() - state.m_nTickCount;
			if(ticksLeft > 1) newTuning = clamp(chn.microTuning + idiv(newTuning - chn.microTuning, ticksLeft), -32768, 32767);
		}
		chn.microTuning = newTuning;
	}

	NoteSlide(chn: ModChannel, param: number, slideUp: boolean, retrig: boolean): void {
		if(chn.isFirstTick) {
			if(param & 0xF0) chn.noteSlideParam = (param & 0xF0) | (chn.noteSlideParam & 0x0F);
			if(param & 0x0F) chn.noteSlideParam = (chn.noteSlideParam & 0xF0) | (param & 0x0F);
			chn.noteSlideCounter = chn.noteSlideParam >> 4;
		}
		let doTrigger: boolean;
		if(this.m_nType === D.MOD_TYPE_OKT)
			doTrigger = (chn.noteSlideParam & 0xF0) === 0x10 || (this.livePlayState.m_flags & D.SONG_FIRSTTICK) !== 0;
		else
			doTrigger = !chn.isFirstTick && --chn.noteSlideCounter === 0;
		if(!doTrigger) return;
		const speed = chn.noteSlideParam >> 4, steps = chn.noteSlideParam & 0x0F;
		chn.noteSlideCounter = speed;
		const delta = slideUp ? steps : -steps;
		if(chn.HasCustomTuning())
			chn.m_PortamentoFineSteps += delta * chn.pModInstrument!.pTuning!.fineStepCount;
		else
			chn.nPeriod = this.GetPeriodFromNote((delta + this.GetNoteFromPeriod(chn.nPeriod, chn.nFineTune, chn.nC5Speed)) >>> 0, chn.nFineTune, chn.nC5Speed);
		if(retrig) chn.setPos(0);
	}

	private AutoVolumeSlide(chn: ModChannel, param: number): void {
		if(this.m_SongFlags & D.SONG_AUTO_VOLSLIDE_STK) {
			chn.nOldVolumeSlide = param;
			chn.setAutoSlide(AutoSlide.VolumeSlideSTK);
		} else if(param & 0x0F) {
			this.FineVolumeDown(chn, param, false);
			chn.setAutoSlide(AutoSlide.FineVolumeSlideDown);
		} else {
			this.FineVolumeUp(chn, param, false);
			chn.setAutoSlide(AutoSlide.FineVolumeSlideUp);
		}
	}

	private VolumeDownETX(chn: ModChannel, param: number): void {
		chn.setAutoSlide(AutoSlide.VolumeDownETX, param !== 0);
		const samplesPerTick = this.m_PlayState.m_nSamplesPerTick;
		if(!param || !samplesPerTick) return;
		const slideDuration = idiv(muldivr(this.m_nMixingFreq, 600, 1000), param);
		const neededTicks = Math.max(1, idiv(slideDuration + (samplesPerTick >>> 1), samplesPerTick));
		chn.nOldVolumeSlide = Math.min(idiv(256, neededTicks), 255);
	}

	private ChannelVolumeDownWithDuration(chn: ModChannel, param?: number): void {
		if(param !== undefined) {
			chn.setAutoSlide(AutoSlide.VolumeDownWithDuration, param !== 0);
			if(param === 0) {
				chn.nGlobalVol = 0;
				return;
			}
			chn.volSlideDownStart = chn.nGlobalVol;
			chn.volSlideDownTotal = chn.volSlideDownRemain = Math.min(param * this.livePlayState.m_nMusicSpeed, 0xFFFF);
		} else if(chn.volSlideDownTotal) {
			chn.nGlobalVol = chn.volSlideDownRemain ? muldivr(chn.volSlideDownStart, --chn.volSlideDownRemain, chn.volSlideDownTotal) : 0;
		}
	}

	private TonePortamentoWithDuration(chn: ModChannel, param?: number): void {
		if(param !== undefined) {
			if(!chn.rowCommand.isNote()) return;
			chn.setAutoSlide(AutoSlide.TonePortamentoWithDuration, param !== 0);
			if(param === 0) {
				chn.nPeriod = chn.nPortamentoDest;
				return;
			}
			const sourceNote = this.GetNoteFromPeriod(chn.nPeriod, chn.nFineTune, chn.nC5Speed);
			chn.portamentoSlide = muldivr(Math.abs(chn.rowCommand.note - sourceNote), 64, this.livePlayState.m_nMusicSpeed * param);
		} else if(chn.nPeriod && chn.nPortamentoDest) {
			chn.dwFlags |= D.CHN_PORTAMENTO;
			const actualDelta = this.PeriodsAreFrequencies() ? chn.portamentoSlide : -chn.portamentoSlide;
			if(chn.nPeriod < chn.nPortamentoDest) {
				chn.nPeriod = this.DoFreqSlide(chn, chn.nPeriod, actualDelta, true);
				if(chn.nPeriod >= chn.nPortamentoDest) {
					chn.nPeriod = chn.nPortamentoDest;
					chn.nPortamentoDest = 0;
				}
			} else if(chn.nPeriod > chn.nPortamentoDest) {
				chn.nPeriod = this.DoFreqSlide(chn, chn.nPeriod, -actualDelta, true);
				if(chn.nPeriod <= chn.nPortamentoDest) {
					chn.nPeriod = chn.nPortamentoDest;
					chn.nPortamentoDest = 0;
				}
			}
		}
	}

	private ReverseSampleOffset(chn: ModChannel, param: number): void {
		if(!chn.pModSample || !chn.pModSample.nLength) return;
		chn.dwFlags |= D.CHN_PINGPONGFLAG;
		chn.dwFlags &= ~D.CHN_LOOP;
		chn.nLength = chn.pModSample.nLength; // If there was a loop, extend the sample to its whole length.
		let offset = param << 8;
		if(this.m_nType === D.MOD_TYPE_PTM && (chn.dwFlags & D.CHN_16BIT)) offset >>= 1;
		chn.setPos(chn.nLength - 1 - Math.min(offset, chn.nLength - 1));
	}

	private DigiBoosterSampleReverse(chn: ModChannel, param: number): void {
		if(!chn.isFirstTick || !chn.pModSample || !chn.pModSample.nLength) return;
		chn.dwFlags |= D.CHN_PINGPONGFLAG;
		chn.nLength = chn.pModSample.nLength;
		chn.setPos(chn.nLength - 1);
		chn.setFlag(D.CHN_LOOP | D.CHN_PINGPONGLOOP, param > 0);
		if(param > 0) {
			chn.nLoopStart = 0;
			chn.nLoopEnd = chn.nLength;
			// TODO in upstream: When the sample starts playing in forward direction again, the loop should be updated to the normal sample loop.
		}
	}

	/** In DigiBooster, a new note also resets the play direction of the other channel of the pair. */
	private HandleDigiSamplePlayDirection(nChn: number): void {
		if(this.m_nType !== D.MOD_TYPE_DIGI) return;
		this.m_PlayState.Chn[nChn].dwFlags &= ~D.CHN_PINGPONGFLAG;
		const other = nChn ^ 1;
		if(other < this.GetNumChannels()) this.m_PlayState.Chn[other].dwFlags &= ~D.CHN_PINGPONGFLAG;
	}

	private PortamentoMPT(chn: ModChannel, param: number): void {
		// Note that the step meaning depends on the tuning.
		chn.m_PortamentoFineSteps += param;
		chn.m_CalculateFreq = true;
	}
	/** Divides the portamento change between the ticks of the row. */
	private PortamentoFineMPT(chn: ModChannel, param: number): void {
		const { m_nTickCount: tick, m_nMusicSpeed: speed } = this.m_PlayState;
		if(tick === 0) chn.nOldFinePortaUpDown = 0;
		const tickParam = Math.trunc(((tick + 1) * param) / speed);
		chn.m_PortamentoFineSteps += param >= 0 ? tickParam - chn.nOldFinePortaUpDown : tickParam + chn.nOldFinePortaUpDown;
		chn.nOldFinePortaUpDown = Math.abs(tick + 1 === speed ? param : tickParam);
		chn.m_CalculateFreq = true;
	}
	private PortamentoExtraFineMPT(chn: ModChannel, param: number): void {
		if(!chn.isFirstTick) return;
		chn.m_PortamentoFineSteps += param;
		chn.m_CalculateFreq = true;
	}
	/** Handles a portamento up or down of an instrument with a custom tuning. */
	private portamentoTuning(chn: ModChannel, param: number, sign: number, fineAsRegular: boolean): void {
		if(param >= 0xF0 && !fineAsRegular) this.PortamentoFineMPT(chn, sign * (param - 0xF0));
		else if(param >= 0xE0 && !fineAsRegular) this.PortamentoExtraFineMPT(chn, sign * (param - 0xE0));
		else this.PortamentoMPT(chn, sign * param);
	}

	UpdateS3MEffectMemory(chn: ModChannel, param: number): void {
		chn.nOldVolumeSlide = param;
		chn.nOldPortaUp = param;
		chn.nOldPortaDown = param;
		chn.nTremorParam = param;
		chn.nArpeggio = param;
		chn.nRetrigParam = param;
		chn.nTremoloDepth = (param & 0x0F) << 2;
		chn.nTremoloSpeed = (param >> 4) & 0x0F;
		chn.nOldCmdEx = param;
	}

	PositionJump(state: PlayState, chn: number): void {
		state.m_nextPatStartRow = 0;
		state.m_posJump = this.CalculateXParam(state.m_nPattern, state.m_nRow, chn).value;
		if((this.m_nType & (D.MOD_TYPE_MOD | D.MOD_TYPE_XM)) && state.m_breakRow !== D.ROWINDEX_INVALID) {
			state.m_breakRow = 0;
		}
	}

	PatternBreak(state: PlayState, chn: number, param: number): number {
		if(param >= 64 && (this.m_nType & D.MOD_TYPE_S3M)) {
			return D.ROWINDEX_INVALID;
		}
		state.m_nextPatStartRow = 0;
		return this.CalculateXParam(state.m_nPattern, state.m_nRow, chn).value;
	}

	PortamentoUp(nChn: number, param: number, doFinePortamentoAsRegular: boolean): void {
		const chn = this.m_PlayState.Chn[nChn];
		if(param && !this.behaviour(D.kITDoublePortamentoSlides)) {
			if(!this.behaviour(D.kFT2PortaUpDownMemory))
				chn.nOldPortaDown = param;
			chn.nOldPortaUp = param;
		} else {
			param = chn.nOldPortaUp;
		}
		const doFineSlides = !doFinePortamentoAsRegular && this.UseCombinedPortamentoCommands();
		if(this.m_nType === D.MOD_TYPE_MPT && chn.HasCustomTuning()) {
			this.portamentoTuning(chn, param, 1, doFinePortamentoAsRegular);
			return;
		} else if(this.m_nType === D.MOD_TYPE_PLM) {
			// A normal portamento up or down makes a follow-up tone portamento go the same direction.
			chn.nPortamentoDest = 1;
		}
		if (doFineSlides && param >= 0xE0) {
			if (param & 0x0F) {
				if ((param & 0xF0) === 0xF0) {
					this.FinePortamentoUp(chn, param & 0x0F);
					return;
				} else if ((param & 0xF0) === 0xE0 && this.m_nType !== D.MOD_TYPE_DBM) {
					this.ExtraFinePortamentoUp(chn, param & 0x0F);
					return;
				}
			}
			// DBM only has fine slides, no extra-fine slides.
			if(this.m_nType !== D.MOD_TYPE_DBM) return;
		}
		if(!chn.isFirstTick
		 || (this.livePlayState.m_nMusicSpeed === 1 && this.behaviour(D.kSlidesAtSpeed1))
		 || (this.m_SongFlags & D.SONG_FASTPORTAS)) {
			chn.nPeriod = this.DoFreqSlide(chn, chn.nPeriod, param * 4);
		}
	}

	PortamentoDown(nChn: number, param: number, doFinePortamentoAsRegular: boolean): void {
		const chn = this.m_PlayState.Chn[nChn];
		if(param && !this.behaviour(D.kITDoublePortamentoSlides)) {
			if(!this.behaviour(D.kFT2PortaUpDownMemory))
				chn.nOldPortaUp = param;
			chn.nOldPortaDown = param;
		} else {
			param = chn.nOldPortaDown;
		}
		const doFineSlides = !doFinePortamentoAsRegular && this.UseCombinedPortamentoCommands();
		if(this.m_nType === D.MOD_TYPE_MPT && chn.HasCustomTuning()) {
			this.portamentoTuning(chn, param, -1, doFinePortamentoAsRegular);
			return;
		} else if(this.m_nType === D.MOD_TYPE_PLM) {
			// A normal portamento up or down makes a follow-up tone portamento go the same direction.
			chn.nPortamentoDest = 65535;
		}
		if(doFineSlides && param >= 0xE0) {
			if (param & 0x0F) {
				if ((param & 0xF0) === 0xF0) {
					this.FinePortamentoDown(chn, param & 0x0F);
					return;
				} else if ((param & 0xF0) === 0xE0 && this.m_nType !== D.MOD_TYPE_DBM) {
					this.ExtraFinePortamentoDown(chn, param & 0x0F);
					return;
				}
			}
			// DBM only has fine slides, no extra-fine slides.
			if(this.m_nType !== D.MOD_TYPE_DBM) return;
		}
		if(!chn.isFirstTick
		 || (this.livePlayState.m_nMusicSpeed === 1 && this.behaviour(D.kSlidesAtSpeed1))
		 || (this.m_SongFlags & D.SONG_FASTPORTAS)) {
			chn.nPeriod = this.DoFreqSlide(chn, chn.nPeriod, param * -4);
		}
	}

	FinePortamentoUp(chn: ModChannel, param: number): void {
		if(this.m_nType === D.MOD_TYPE_XM) {
			if(param) chn.nOldFinePortaUpDown = (chn.nOldFinePortaUpDown & 0x0F) | (param << 4); else param = (chn.nOldFinePortaUpDown >> 4);
		} else if(this.m_nType === D.MOD_TYPE_MT2) {
			if(param) chn.nOldFinePortaUpDown = param; else param = chn.nOldFinePortaUpDown;
		}
		if(chn.isFirstTick && chn.nPeriod && param)
			chn.nPeriod = this.DoFreqSlide(chn, chn.nPeriod, param * 4);
	}

	FinePortamentoDown(chn: ModChannel, param: number): void {
		if(this.m_nType === D.MOD_TYPE_XM) {
			if(param) chn.nOldFinePortaUpDown = (chn.nOldFinePortaUpDown & 0xF0) | (param & 0x0F); else param = (chn.nOldFinePortaUpDown & 0x0F);
		} else if(this.m_nType === D.MOD_TYPE_MT2) {
			if(param) chn.nOldFinePortaUpDown = param; else param = chn.nOldFinePortaUpDown;
		}
		if(chn.isFirstTick && chn.nPeriod && param) {
			chn.nPeriod = this.DoFreqSlide(chn, chn.nPeriod, param * -4);
			if(chn.nPeriod > 0xFFFF && !this.behaviour(D.kPeriodsAreHertz) && (!(this.m_SongFlags & D.SONG_LINEARSLIDES) || this.m_nType === D.MOD_TYPE_XM))
				chn.nPeriod = 0xFFFF;
		}
	}

	ExtraFinePortamentoUp(chn: ModChannel, param: number): void {
		if(this.m_nType === D.MOD_TYPE_XM) {
			if(param) chn.nOldExtraFinePortaUpDown = (chn.nOldExtraFinePortaUpDown & 0x0F) | (param << 4); else param = (chn.nOldExtraFinePortaUpDown >> 4);
		} else if(this.m_nType === D.MOD_TYPE_MT2) {
			if(param) chn.nOldFinePortaUpDown = param; else param = chn.nOldFinePortaUpDown;
		}
		if(chn.isFirstTick && chn.nPeriod && param)
			chn.nPeriod = this.DoFreqSlide(chn, chn.nPeriod, param);
	}

	ExtraFinePortamentoDown(chn: ModChannel, param: number): void {
		if(this.m_nType === D.MOD_TYPE_XM) {
			if(param) chn.nOldExtraFinePortaUpDown = (chn.nOldExtraFinePortaUpDown & 0xF0) | (param & 0x0F); else param = (chn.nOldExtraFinePortaUpDown & 0x0F);
		} else if(this.m_nType === D.MOD_TYPE_MT2) {
			if(param) chn.nOldFinePortaUpDown = param; else param = chn.nOldFinePortaUpDown;
		}
		if(chn.isFirstTick && chn.nPeriod && param) {
			chn.nPeriod = this.DoFreqSlide(chn, chn.nPeriod, -param);
			if(chn.nPeriod > 0xFFFF && !this.behaviour(D.kPeriodsAreHertz) && (!(this.m_SongFlags & D.SONG_LINEARSLIDES) || this.m_nType === D.MOD_TYPE_XM))
				chn.nPeriod = 0xFFFF;
		}
	}

	GetVolCmdTonePorta(m: ModCommand, startTick: number): [slide: number, clearEffectColumn: boolean] {
		if(this.m_nType & (ITMPT | D.MOD_TYPE_AMS | D.MOD_TYPE_DMF | D.MOD_TYPE_DBM | D.MOD_TYPE_IMF | D.MOD_TYPE_PSM | D.MOD_TYPE_J2B | D.MOD_TYPE_ULT | D.MOD_TYPE_OKT | D.MOD_TYPE_MT2 | D.MOD_TYPE_MDL)) {
			return [T.ImpulseTrackerPortaVolCmd[m.vol & 0x0F], false];
		} else {
			let clearEffectColumn = false;
			let vol = m.vol;
			if(m.command === D.CMD_TONEPORTAMENTO && this.m_nType === D.MOD_TYPE_XM) {
				clearEffectColumn = true;
				vol *= 2;
			}
			if(this.behaviour(D.kFT2PortaDelay) && startTick !== 0)
				return [0, clearEffectColumn];
			else
				return [((vol * 16) & 0xFFFF), clearEffectColumn];
		}
	}

	InitTonePortamento(chn: ModChannel, param: number): void {
		if(this.TonePortamentoSharesEffectMemory()) {
			if(param === 0)
				param = chn.nOldPortaUp;
			chn.nOldPortaUp = chn.nOldPortaDown = param;
		}
		if(param)
			chn.portamentoSlide = param;
	}

	TonePortamento(nChn: number, param: number): void {
		const chn = this.m_PlayState.Chn[nChn];
		chn.dwFlags |= D.CHN_PORTAMENTO;
		if(this.m_SongFlags & D.SONG_AUTO_TONEPORTA)
			chn.setAutoSlide(AutoSlide.TonePortamento, param !== 0 || (this.m_SongFlags & D.SONG_AUTO_TONEPORTA_CONT) !== 0);
		if(!this.behaviour(D.kITDoublePortamentoSlides))
			this.InitTonePortamento(chn, param);
		let delta = chn.portamentoSlide;
		if(chn.HasCustomTuning()) {
			if(delta === 0) return;
			const state = this.m_PlayState;
			const oldPortamentoTickSlide = state.m_nTickCount !== 0 ? chn.m_PortamentoTickSlide : 0;
			if(chn.nPortamentoDest < 0) delta = -delta;
			chn.m_PortamentoTickSlide = Math.trunc(((state.m_nTickCount + 1) * delta) / state.m_nMusicSpeed);
			if(chn.dwFlags & D.CHN_GLISSANDO) {
				// With glissando, interpret the parameter as notes instead of fine steps.
				chn.m_PortamentoTickSlide *= chn.pModInstrument!.pTuning!.fineStepCount + 1;
			}
			const slide = chn.m_PortamentoTickSlide - oldPortamentoTickSlide;
			if(Math.abs(chn.nPortamentoDest) <= Math.abs(slide)) {
				if(chn.nPortamentoDest !== 0) {
					chn.m_PortamentoFineSteps += chn.nPortamentoDest;
					chn.nPortamentoDest = 0;
					chn.m_CalculateFreq = true;
				}
			} else {
				chn.m_PortamentoFineSteps += slide;
				chn.nPortamentoDest -= slide;
				chn.m_CalculateFreq = true;
			}
			return;
		}
		if(this.behaviour(D.kST3TonePortaWithAdlibNote) && (chn.dwFlags & D.CHN_ADLIB) && chn.rowCommand.isNote())
			return;
		let doPorta = !chn.isFirstTick
		 || this.m_nType === D.MOD_TYPE_DBM
		 || (this.m_PlayState.m_nMusicSpeed === 1 && this.behaviour(D.kSlidesAtSpeed1))
		 || (this.m_SongFlags & D.SONG_FASTPORTAS) !== 0;
		if(this.m_nType === D.MOD_TYPE_PLM && delta >= 0xF0) {
			delta -= 0xF0;
			doPorta = chn.isFirstTick;
		}
		delta *= this.m_nType === D.MOD_TYPE_669 ? 2 : 4;
		if(chn.nPeriod && chn.nPortamentoDest && doPorta) {
			const actualDelta = this.PeriodsAreFrequencies() ? delta : -delta;
			if(this.behaviour(D.kITDoublePortamentoSlides) && !delta && chn.rowCommand.command === D.CMD_TONEPORTAVOL) {
				if(chn.nPeriod > 1 && (this.m_SongFlags & D.SONG_LINEARSLIDES))
					chn.nPeriod--;
				if(chn.nPeriod < chn.nPortamentoDest)
					chn.nPeriod = chn.nPortamentoDest;
			} else if(chn.nPeriod < chn.nPortamentoDest || chn.portaTargetReached) {
				chn.nPeriod = this.DoFreqSlide(chn, chn.nPeriod, actualDelta, true);
				if(chn.nPeriod > chn.nPortamentoDest)
					chn.nPeriod = chn.nPortamentoDest;
			} else if(chn.nPeriod > chn.nPortamentoDest) {
				chn.nPeriod = this.DoFreqSlide(chn, chn.nPeriod, -actualDelta, true);
				if(chn.nPeriod < chn.nPortamentoDest)
					chn.nPeriod = chn.nPortamentoDest;
				if(chn.nPeriod === chn.nPortamentoDest && this.behaviour(D.kFT2PortaResetDirection))
					chn.portaTargetReached = true;
			}
		}
		if(chn.nPeriod === chn.nPortamentoDest && (this.behaviour(D.kITPortaTargetReached) || this.m_nType === D.MOD_TYPE_MOD))
			chn.nPortamentoDest = 0;
	}

	Vibrato(chn: ModChannel, param: number): void {
		if (param & 0x0F) chn.nVibratoDepth = (param & 0x0F) * 4;
		if (param & 0xF0) chn.nVibratoSpeed = (param >> 4) & 0x0F;
		if((this.m_SongFlags & D.SONG_AUTO_VIBRATO) !== 0)
			chn.setAutoSlide(AutoSlide.Vibrato, param !== 0);
		else
			chn.dwFlags |= D.CHN_VIBRATO;
	}

	FineVibrato(chn: ModChannel, param: number): void {
		if (param & 0x0F) chn.nVibratoDepth = param & 0x0F;
		if (param & 0xF0) chn.nVibratoSpeed = (param >> 4) & 0x0F;
		if((this.m_SongFlags & D.SONG_AUTO_VIBRATO) !== 0)
			chn.setAutoSlide(AutoSlide.Vibrato, param !== 0);
		else
			chn.dwFlags |= D.CHN_VIBRATO;
		if(this.behaviour(D.kST3VibratoMemory) && (param & 0x0F)) {
			chn.nVibratoDepth *= 4;
		}
	}

	Panbrello(chn: ModChannel, param: number): void {
		if (param & 0x0F) chn.nPanbrelloDepth = param & 0x0F;
		if (param & 0xF0) chn.nPanbrelloSpeed = (param >> 4) & 0x0F;
	}

	Panning(chn: ModChannel, param: number, panBits: PanningType): void {
		if(this.behaviour(D.kMODIgnorePanning)) {
			return;
		}
		if (!(this.livePlayState.m_flags & D.SONG_SURROUNDPAN) && (panBits === Pan8bit || this.behaviour(D.kPanOverride))) {
			chn.dwFlags &= ~D.CHN_SURROUND;
		}
		if(panBits === Pan4bit) {
			chn.nPan = idiv(param * 256 + 8, 15);
		} else if(panBits === Pan6bit) {
			if(param > 64) param = 64;
			chn.nPan = param * 4;
		} else {
			if(!(this.m_nType & (D.MOD_TYPE_S3M | D.MOD_TYPE_DSM | D.MOD_TYPE_AMF0 | D.MOD_TYPE_AMF | D.MOD_TYPE_MTM))) {
				chn.nPan = param;
			} else {
				if(param <= 0x80) {
					chn.nPan = param << 1;
				} else if(param === 0xA4) {
					chn.dwFlags |= D.CHN_SURROUND;
					chn.nPan = 0x80;
				}
			}
		}
		chn.dwFlags |= D.CHN_FASTVOLRAMP;
		chn.nRestorePanOnNewNote = 0;
		if(this.behaviour(D.kPanOverride)) {
			chn.nPanSwing = 0;
			chn.nPanbrelloOffset = 0;
		}
	}

	VolumeSlide(chn: ModChannel, param: number, volCol = false): void {
		if(!volCol) {
			if(param)
				chn.nOldVolumeSlide = param;
			else
				param = chn.nOldVolumeSlide;
		}
		if((this.m_nType & (D.MOD_TYPE_MOD | XMMT2 | D.MOD_TYPE_MED | D.MOD_TYPE_DIGI | D.MOD_TYPE_STP | D.MOD_TYPE_DTM))) {
			if((param & 0xF0) !== 0) {
				param &= 0xF0;
			} else {
				param &= 0x0F;
			}
		}
		let newVolume = chn.nVolume;
		if(!(this.m_nType & (D.MOD_TYPE_MOD | D.MOD_TYPE_XM | D.MOD_TYPE_AMF0 | D.MOD_TYPE_MED | D.MOD_TYPE_DIGI))) {
			if ((param & 0x0F) === 0x0F) {
				if (param & 0xF0) {
					this.FineVolumeUp(chn, (param >> 4), false);
					return;
				} else {
					if(chn.isFirstTick && !(this.m_SongFlags & D.SONG_FASTVOLSLIDES)) {
						newVolume -= 0x0F * 4;
					}
				}
			} else
			if ((param & 0xF0) === 0xF0) {
				if (param & 0x0F) {
					this.FineVolumeDown(chn, (param & 0x0F), false);
					return;
				} else {
					if(chn.isFirstTick && !(this.m_SongFlags & D.SONG_FASTVOLSLIDES)) {
						newVolume += 0x0F * 4;
					}
				}
			}
		}
		if(!chn.isFirstTick || (this.m_SongFlags & D.SONG_FASTVOLSLIDES) || (this.livePlayState.m_nMusicSpeed === 1 && this.m_nType === D.MOD_TYPE_DBM)) {
			if (param & 0x0F) {
				if(!(this.m_nType & ITMPT) || (param & 0xF0) === 0)
					newVolume -= ((param & 0x0F) * 4);
			}
			else {
				newVolume += ((param & 0xF0) >> 2);
			}
			if (this.m_nType === D.MOD_TYPE_MOD) chn.dwFlags |= D.CHN_FASTVOLRAMP;
		}
		newVolume = clamp(newVolume, 0, 256);
		chn.nVolume = newVolume;
	}

	PanningSlide(chn: ModChannel, param: number, memory = true): void {
		if(memory) {
			if(param)
				chn.nOldPanSlide = param;
			else
				param = chn.nOldPanSlide;
		}
		if((this.m_nType & XMMT2)) {
			if((param & 0xF0) !== 0) {
				param &= 0xF0;
			} else {
				param &= 0x0F;
			}
		}
		let nPanSlide = 0;
		if(!(this.m_nType & XMMT2)) {
			if (((param & 0x0F) === 0x0F) && (param & 0xF0)) {
				if((this.m_PlayState.m_flags & D.SONG_FIRSTTICK)) {
					param = (param & 0xF0) >> 2;
					nPanSlide = -param;
				}
			} else if (((param & 0xF0) === 0xF0) && (param & 0x0F)) {
				if((this.m_PlayState.m_flags & D.SONG_FIRSTTICK)) {
					nPanSlide = (param & 0x0F) * 4;
				}
			} else if(!(this.m_PlayState.m_flags & D.SONG_FIRSTTICK)) {
				if (param & 0x0F) {
					if(!(this.m_nType & ITMPT) || (param & 0xF0) === 0)
						nPanSlide = ((param & 0x0F) * 4);
				} else {
					nPanSlide = -((param & 0xF0) >> 2);
				}
			}
		} else {
			if(!(this.m_PlayState.m_flags & D.SONG_FIRSTTICK)) {
				if (param & 0xF0) {
					nPanSlide = ((param & 0xF0) >> 2);
				} else {
					nPanSlide = -((param & 0x0F) * 4);
				}
				if(this.behaviour(D.kFT2PanSlide))
					nPanSlide = idiv(nPanSlide, 4);
			}
		}
		if (nPanSlide) {
			nPanSlide += chn.nPan;
			nPanSlide = clamp(nPanSlide, 0, 256);
			chn.nPan = nPanSlide;
			chn.nRestorePanOnNewNote = 0;
		}
	}

	FineVolumeUp(chn: ModChannel, param: number, volCol = false): void {
		if(this.m_nType === D.MOD_TYPE_XM) {
			if(param) chn.nOldFineVolUpDown = (param << 4) | (chn.nOldFineVolUpDown & 0x0F); else param = (chn.nOldFineVolUpDown >> 4);
		} else if(volCol) {
			if(param) chn.nOldVolParam = param; else param = chn.nOldVolParam;
		} else {
			if(param) chn.nOldFineVolUpDown = param; else param = chn.nOldFineVolUpDown;
		}
		if(chn.isFirstTick) {
			chn.nVolume += param * 4;
			if(chn.nVolume > 256) chn.nVolume = 256;
			if(this.m_nType & D.MOD_TYPE_MOD) chn.dwFlags |= D.CHN_FASTVOLRAMP;
		}
	}

	FineVolumeDown(chn: ModChannel, param: number, volCol = false): void {
		if(this.m_nType === D.MOD_TYPE_XM) {
			if(param) chn.nOldFineVolUpDown = param | (chn.nOldFineVolUpDown & 0xF0); else param = (chn.nOldFineVolUpDown & 0x0F);
		} else if(volCol) {
			if(param) chn.nOldVolParam = param; else param = chn.nOldVolParam;
		} else {
			if(param) chn.nOldFineVolUpDown = param; else param = chn.nOldFineVolUpDown;
		}
		if(chn.isFirstTick) {
			chn.nVolume -= param * 4;
			if(chn.nVolume < 0) chn.nVolume = 0;
			if(this.m_nType & D.MOD_TYPE_MOD) chn.dwFlags |= D.CHN_FASTVOLRAMP;
		}
	}

	Tremolo(chn: ModChannel, param: number): void {
		if (param & 0x0F) chn.nTremoloDepth = (param & 0x0F) << 2;
		if (param & 0xF0) chn.nTremoloSpeed = (param >> 4) & 0x0F;
		// As in upstream, this constant includes the bit of SONG_AUTO_VIBRATO.
		if(this.m_SongFlags & D.SONG_AUTO_TREMOLO)
			chn.setAutoSlide(AutoSlide.Tremolo, (param & 0x0F) !== 0);
		else
			chn.dwFlags |= D.CHN_TREMOLO;
	}

	ChannelVolSlide(chn: ModChannel, param: number): void {
		let nChnSlide = 0;
		if (param) chn.nOldChnVolSlide = param; else param = chn.nOldChnVolSlide;
		if (((param & 0x0F) === 0x0F) && (param & 0xF0)) {
			if((this.m_PlayState.m_flags & D.SONG_FIRSTTICK)) nChnSlide = param >> 4;
		} else if (((param & 0xF0) === 0xF0) && (param & 0x0F)) {
			if((this.m_PlayState.m_flags & D.SONG_FIRSTTICK)) nChnSlide = -(param & 0x0F);
		} else {
			if(!(this.m_PlayState.m_flags & D.SONG_FIRSTTICK)) {
				if (param & 0x0F) {
					if(!(this.m_nType & (ITMPT | D.MOD_TYPE_J2B | D.MOD_TYPE_DBM)) || (param & 0xF0) === 0)
						nChnSlide = -(param & 0x0F);
				} else {
					nChnSlide = ((param & 0xF0) >> 4);
				}
			}
		}
		if (nChnSlide) {
			nChnSlide += chn.nGlobalVol;
			nChnSlide = clamp(nChnSlide, 0, 64);
			chn.nGlobalVol = nChnSlide;
		}
	}

	ExtendedMODCommands(nChn: number, param: number): void {
		const chn = this.m_PlayState.Chn[nChn];
		let command = param & 0xF0;
		param &= 0x0F;
		switch(command) {
		case 0x00:
			for(let channel = 0; channel < this.GetNumChannels(); channel++) {
				this.m_PlayState.Chn[channel].setFlag(D.CHN_AMIGAFILTER, !(param & 1));
			}
			break;
		case 0x10:
			if(param || (this.m_nType & XMMT2)) {
				this.FinePortamentoUp(chn, param);
			}
			break;
		case 0x20:
			if(param || (this.m_nType & XMMT2)) {
				this.FinePortamentoDown(chn, param);
			}
			break;
		case 0x30:	chn.setFlag(D.CHN_GLISSANDO, param !== 0); break;
		case 0x40:	chn.nVibratoType = param & 0x07; break;
		case 0x50:	if(!(this.m_PlayState.m_flags & D.SONG_FIRSTTICK))
						break;
					if(this.m_nType & (D.MOD_TYPE_MOD | D.MOD_TYPE_DIGI | D.MOD_TYPE_AMF0 | D.MOD_TYPE_MED)) {
						chn.nFineTune = MOD2XMFineTune(param);
						if(chn.nPeriod && chn.rowCommand.isNote()) chn.nPeriod = this.GetPeriodFromNote(chn.nNote, chn.nFineTune, chn.nC5Speed);
					} else if(this.m_nType === D.MOD_TYPE_MTM) {
						if(chn.rowCommand.isNote() && chn.pModSample !== null) {
							// Effect is permanent in MultiTracker
							this.setPermanentFinetune(chn.pModSample, param);
							chn.nFineTune = param;
							if(chn.nPeriod) chn.nPeriod = this.GetPeriodFromNote(chn.nNote, chn.nFineTune, chn.nC5Speed);
						}
					} else if(chn.rowCommand.isNote()) {
						chn.nFineTune = MOD2XMFineTune(param - 8);
						if(chn.nPeriod) chn.nPeriod = this.GetPeriodFromNote(chn.nNote, chn.nFineTune, chn.nC5Speed);
					}
					break;
		case 0x60:
			if((this.m_PlayState.m_flags & D.SONG_FIRSTTICK))
				this.PatternLoop(this.m_PlayState, nChn, param & 0x0F);
			break;
		case 0x70:	chn.nTremoloType = param & 0x07; break;
		case 0x80:
			if((this.m_PlayState.m_flags & D.SONG_FIRSTTICK)) {
				this.Panning(chn, param, Pan4bit);
			}
			break;
		case 0x90:	this.RetrigNote(nChn, param); break;
		case 0xA0:	if ((param) || (this.m_nType & XMMT2)) this.FineVolumeUp(chn, param, false); break;
		case 0xB0:	if ((param) || (this.m_nType & XMMT2)) this.FineVolumeDown(chn, param, false); break;
		case 0xC0:	this.NoteCut(nChn, param, false); break;
		case 0xF0:
			if(this.m_nType === D.MOD_TYPE_MOD) {
				chn.nEFxSpeed = param;
				if((this.m_PlayState.m_flags & D.SONG_FIRSTTICK)) this.InvertLoop(chn);
			} else {
				chn.nActiveMacro = param;
			}
			break;
		}
	}

	ExtendedS3MCommands(nChn: number, param: number): void {
		const chn = this.m_PlayState.Chn[nChn];
		let command = param & 0xF0;
		param &= 0x0F;
		switch(command) {
		case 0x10:	chn.setFlag(D.CHN_GLISSANDO, param !== 0); break;
		case 0x20:	if(!(this.m_PlayState.m_flags & D.SONG_FIRSTTICK))
						break;
					if(chn.HasCustomTuning()) {
						chn.nFineTune = param - 8;
						chn.m_CalculateFreq = true;
					} else if(this.m_nType !== D.MOD_TYPE_669) {
						chn.nC5Speed = T.S3MFineTuneTable[param];
						chn.nFineTune = MOD2XMFineTune(param);
						if(chn.nPeriod)
							chn.nPeriod = this.GetPeriodFromNote(chn.nNote, chn.nFineTune, chn.nC5Speed);
					} else if(chn.pModSample !== null) {
						chn.nC5Speed = chn.pModSample.nC5Speed + param * 80;
					}
					break;
		case 0x30:	if(this.m_nType === D.MOD_TYPE_S3M) {
						chn.nVibratoType = param & 0x03;
					} else {
						if(this.behaviour(D.kITVibratoTremoloPanbrello))
							chn.nVibratoType = (param < 0x04) ? param : 0;
						else
							chn.nVibratoType = param & 0x07;
					}
					break;
		case 0x40:	if(this.m_nType === D.MOD_TYPE_S3M) {
						chn.nTremoloType = param & 0x03;
					} else {
						if(this.behaviour(D.kITVibratoTremoloPanbrello))
							chn.nTremoloType = (param < 0x04) ? param : 0;
						else
							chn.nTremoloType = param & 0x07;
					}
					break;
		case 0x50:
					if(this.behaviour(D.kITVibratoTremoloPanbrello)) {
						chn.nPanbrelloType = (param < 0x04) ? param : 0;
						chn.nPanbrelloPos = 0;
					} else {
						chn.nPanbrelloType = param & 0x07;
					}
					break;
		case 0x60:
					if((this.m_PlayState.m_flags & D.SONG_FIRSTTICK) && this.m_PlayState.m_nTickCount === 0) {
						this.m_PlayState.m_nFrameDelay += param;
					}
					break;
		case 0x70:	if(!(this.m_PlayState.m_flags & D.SONG_FIRSTTICK)) break;
					switch(param) {
					case 0:
					case 1:
					case 2: {
							for(let i = this.GetNumChannels(); i < this.m_PlayState.Chn.length; i++) {
								const bkChn = this.m_PlayState.Chn[i];
								if (bkChn.nMasterChn === nChn + 1) {
									const opl = bkChn.dwFlags & D.CHN_ADLIB ? this.m_opl : null;
									if (param === 1) {
										this.KeyOff(bkChn);
										opl?.NoteOff(i);
									} else if (param === 2) {
										bkChn.dwFlags |= D.CHN_NOTEFADE;
										opl?.NoteOff(i);
									} else {
										bkChn.dwFlags |= D.CHN_NOTEFADE;
										bkChn.nFadeOutVol = 0;
										opl?.NoteCut(i);
									}
								}
							}
						}
						break;
					default:
						chn.InstrumentControl(param, this.m_nType);
						break;
					}
					break;
		case 0x80:
			if((this.m_PlayState.m_flags & D.SONG_FIRSTTICK)) {
				this.Panning(chn, param, Pan4bit);
			}
			break;
		case 0x90:
			if((this.m_PlayState.m_flags & D.SONG_FIRSTTICK)) {
				this.ExtendedChannelEffect(chn, param, this.m_PlayState); break;
			}
			break;
		case 0xA0:	if((this.m_PlayState.m_flags & D.SONG_FIRSTTICK)) {
						chn.nOldHiOffset = param;
						if (!this.behaviour(D.kITHighOffsetNoRetrig) && chn.rowCommand.isNote()) {
							let pos = param << 16;
							if (pos < chn.nLength) chn.setPosInt(pos);
						}
					}
					break;
		case 0xB0:
			if((this.m_PlayState.m_flags & D.SONG_FIRSTTICK))
				this.PatternLoop(this.m_PlayState, nChn, param & 0x0F);
			break;
		case 0xC0:
			if(param === 0) {
				if(this.m_nType & ITMPT)
					param = 1;
				else if(this.m_nType === D.MOD_TYPE_S3M)
					return;
			}
			this.NoteCut(nChn, param, this.behaviour(D.kITSCxStopsSample) || this.m_nType === D.MOD_TYPE_S3M);
			break;
		case 0xF0:
			if(this.m_nType !== D.MOD_TYPE_S3M) {
				chn.nActiveMacro = param;
			}
			break;
		}
	}

	ExtendedChannelEffect(chn: ModChannel, param: number, playState: PlayState): void {
		switch(param & 0x0F) {
		case 0x00: chn.dwFlags &= ~D.CHN_SURROUND; break;
		case 0x01: chn.dwFlags |= D.CHN_SURROUND; chn.nPan = 128; break;
		case 0x08:
			chn.dwFlags &= ~D.CHN_REVERB;
			chn.dwFlags |= D.CHN_NOREVERB;
			break;
		case 0x09:
			chn.dwFlags &= ~D.CHN_NOREVERB;
			chn.dwFlags |= D.CHN_REVERB;
			break;
		case 0x0A:
			playState.m_flags &= ~D.SONG_SURROUNDPAN;
			break;
		case 0x0B:
			playState.m_flags |= D.SONG_SURROUNDPAN;
			break;
		case 0x0C:
			playState.m_flags &= ~D.SONG_MPTFILTERMODE;
			break;
		case 0x0D:
			playState.m_flags |= D.SONG_MPTFILTERMODE;
			break;
		case 0x0E:
			chn.dwFlags &= ~D.CHN_PINGPONGFLAG;
			break;
		case 0x0F:
			if(chn.position === 0n && chn.nLength && (chn.rowCommand.isNote() || !(chn.dwFlags & D.CHN_LOOP))) {
				chn.position = (BigInt(chn.nLength - 1) << 32n) | 0xFFFFFFFFn;
			}
			chn.dwFlags |= D.CHN_PINGPONGFLAG;
			break;
		}
	}

	ProcessSampleOffset(chn: ModChannel, nChn: number): void {
		const m = chn.rowCommand;
		const xParam = this.CalculateXParam(this.m_PlayState.m_nPattern, this.m_PlayState.m_nRow, nChn);
		const extendedRows = xParam.extendedRows;
		let offset = xParam.value, highOffset = 0;
		if(!extendedRows) {
			const isPercentageOffset = (m.volcmd === D.VOLCMD_OFFSET && m.vol === 0);
			offset *= 256;
			if(offset && (!this.behaviour(D.kFT2OffsetMemoryRequiresNote) || m.isNote()))
				chn.oldOffset = offset;
			else if(m.volcmd !== D.VOLCMD_OFFSET)
				offset = chn.oldOffset;
			if(!isPercentageOffset)
				highOffset = chn.nOldHiOffset << 16;
		}
		if(m.volcmd === D.VOLCMD_OFFSET) {
			if(m.vol === 0)
				offset = muldivr(chn.nLength, offset, 256 * 256 ** Math.max(1, extendedRows));
			else if(m.vol <= 9 && chn.pModSample !== null && !(chn.pModSample.uFlags & D.CHN_ADLIB))
				offset += chn.pModSample.cues[m.vol - 1];
			chn.oldOffset = offset;
		}
		this.SampleOffset(chn, offset + highOffset);
	}

	SampleOffset(chn: ModChannel, param: number): void {
		param = Math.min(param, D.MAX_SAMPLE_LENGTH);
		if(this.behaviour(D.kST3OffsetWithoutInstrument) || this.m_nType === D.MOD_TYPE_MED)
			chn.prevNoteOffset = 0;
		chn.prevNoteOffset += param;
		if(param >= chn.nLoopEnd && (this.m_nType & (D.MOD_TYPE_S3M | D.MOD_TYPE_MTM)) && (chn.dwFlags & D.CHN_LOOP) && chn.nLoopEnd > 0) {
			param = (param - chn.nLoopStart) % (chn.nLoopEnd - chn.nLoopStart) + chn.nLoopStart;
		}
		// Digitrakker and PolyTracker offsets are in bytes
		if((this.m_nType & (D.MOD_TYPE_MDL | D.MOD_TYPE_PTM)) && (chn.dwFlags & D.CHN_16BIT)) param = Math.trunc(param / 2);
		const note = (this.behaviour(D.kITOffsetWithInstrNumber) && chn.rowCommand.instr) ? chn.nNewNote : chn.rowCommand.note;
		if(isNote(note) || this.behaviour(D.kApplyOffsetWithoutNote)) {
			if(chn.pModInstrument !== null && isNote(note)) {
				let smp = chn.pModInstrument.Keyboard[note - D.NOTE_MIN];
				if(smp === 0 || smp > this.m_nSamples)
					return;
			}
			if((this.m_SongFlags & D.SONG_PT_MODE)) {
				chn.setPos(chn.prevNoteOffset);
				chn.prevNoteOffset += param;
			} else {
				chn.setPos(param);
			}
			if (chn.posUInt() >= chn.nLength || ((chn.dwFlags & D.CHN_LOOP) && chn.posUInt() >= chn.nLoopEnd)) {
				if(this.behaviour(D.kFT2ST3OffsetOutOfRange) || this.m_nType === D.MOD_TYPE_MTM) {
					chn.dwFlags |= D.CHN_FASTVOLRAMP;
					chn.nPeriod = 0;
				} else if(!(this.m_nType & (XMMT2 | D.MOD_TYPE_MOD))) {
					if(this.behaviour(D.kITOffset)) {
						if((this.m_SongFlags & D.SONG_ITOLDEFFECTS))
							chn.setPos(chn.nLength);
						else
							chn.setPos(0);
					} else {
						chn.setPos(chn.nLoopStart);
						if((this.m_SongFlags & D.SONG_ITOLDEFFECTS) && chn.nLength > 4) {
							chn.setPos(chn.nLength - 2);
						}
					}
				} else if(this.m_nType === D.MOD_TYPE_MOD && (chn.dwFlags & D.CHN_LOOP)) {
					chn.setPos(chn.nLoopStart);
				}
			}
		} else if(param < chn.nLength && (this.m_nType & (D.MOD_TYPE_MTM | D.MOD_TYPE_DMF | D.MOD_TYPE_MDL | D.MOD_TYPE_PLM))) {
			// Some trackers can also call offset effects without notes next to them...
			chn.setPos(param);
		}
	}

	RetrigNote(nChn: number, param: number, offset = 0): void {
		const chn = this.m_PlayState.Chn[nChn];
		let retrigSpeed = param & 0x0F;
		let retrigCount = chn.nRetrigCount;
		let doRetrig = false;
		if(this.behaviour(D.kITRetrigger)) {
			if(this.m_PlayState.m_nTickCount === 0 && chn.rowCommand.note) {
				chn.nRetrigCount = param & 0x0F;
			} else if(!chn.nRetrigCount || !--chn.nRetrigCount) {
				chn.nRetrigCount = param & 0x0F;
				doRetrig = true;
			}
		} else if(this.behaviour(D.kFT2Retrigger) && (param & 0x100)) {
			if((this.m_PlayState.m_flags & D.SONG_FIRSTTICK)) {
				if(chn.rowCommand.instr > 0 && chn.rowCommand.note <= D.NOTE_MAX)
					retrigCount = 1;
				if(chn.rowCommand.volcmd === D.VOLCMD_VOLUME && chn.rowCommand.vol !== 0) {
					chn.nRetrigCount = retrigCount;
					return;
				}
			}
			if(retrigCount >= retrigSpeed) {
				if(!(this.m_PlayState.m_flags & D.SONG_FIRSTTICK) || !chn.rowCommand.isNote()) {
					doRetrig = true;
					retrigCount = 0;
				}
			}
		} else {
			if (this.m_nType & (D.MOD_TYPE_S3M | ITMPT)) {
				if(!retrigSpeed)
					retrigSpeed = 1;
				if(retrigCount && !(retrigCount % retrigSpeed))
					doRetrig = true;
				retrigCount++;
			} else if(this.m_nType === D.MOD_TYPE_MOD) {
				const tick = this.m_PlayState.m_nTickCount % this.m_PlayState.m_nMusicSpeed;
				if(!tick && chn.rowCommand.isNote())
					return;
				if(retrigSpeed && !(tick % retrigSpeed))
					doRetrig = true;
			} else if(this.m_nType === D.MOD_TYPE_MTM) {
				// In MultiTracker, E9x retriggers the last note at exactly the x-th tick of the row
				doRetrig = this.m_PlayState.m_nTickCount === (param & 0x0F) && retrigSpeed !== 0;
			} else {
				let realspeed = retrigSpeed;
				if((param & 0x100) && (chn.rowCommand.volcmd === D.VOLCMD_VOLUME) && (chn.rowCommand.param & 0xF0))
					realspeed++;
				if(!(this.m_PlayState.m_flags & D.SONG_FIRSTTICK) || (param & 0x100)) {
					if(!realspeed)
						realspeed = 1;
					if(!(param & 0x100) && this.m_PlayState.m_nMusicSpeed && !(this.m_PlayState.m_nTickCount % realspeed))
						doRetrig = true;
					retrigCount++;
				} else if(this.m_nType & XMMT2)
					retrigCount = 0;
				if (retrigCount >= realspeed) {
					if(this.m_PlayState.m_nTickCount || ((param & 0x100) && !chn.rowCommand.note))
						doRetrig = true;
				}
				if(this.behaviour(D.kFT2Retrigger) && param === 0) {
					doRetrig = (this.m_PlayState.m_nTickCount === 0);
				}
			}
		}
		if(chn.nLength === 0 && this.behaviour(D.kITShortSampleRetrig) && !chn.HasMIDIOutput())
			return;
		if(this.behaviour(D.kST3RetrigAfterNoteCut) && !chn.nFadeOutVol)
			return;
		if(doRetrig) {
			let dv = (param >> 4) & 0x0F;
			let vol = chn.nVolume;
			if(dv) {
				if(!this.behaviour(D.kFT2Retrigger) || !(chn.rowCommand.volcmd === D.VOLCMD_VOLUME)) {
					if(T.retrigTable1[dv])
						vol = idiv(vol * T.retrigTable1[dv], 16);
					else
						vol += (T.retrigTable2[dv]) * 4;
				}
				vol = clamp(vol, 0, 256);
				chn.dwFlags |= D.CHN_FASTVOLRAMP;
			}
			let note = chn.nNewNote;
			let oldPeriod = chn.nPeriod;
			const oplRealRetrig = (chn.dwFlags & D.CHN_ADLIB) && this.behaviour(D.kOPLRealRetrig);
			if(note >= D.NOTE_MIN && note <= D.NOTE_MAX && chn.nLength && (this.m_nType !== D.MOD_TYPE_S3M || oplRealRetrig))
				this.CheckNNA(nChn, 0, note, true);
			let resetEnv = false;
			if(this.m_nType & XMMT2) {
				if(chn.rowCommand.instr && param < 0x100) {
					this.InstrumentChange(this.m_PlayState, nChn, chn.rowCommand.instr, false, false);
					resetEnv = true;
				}
				if(param < 0x100)
					resetEnv = true;
			}
			if(this.behaviour(D.kMODSampleSwap) && chn.rowCommand.instr) {
				let oldFineTune = chn.nFineTune;
				this.InstrumentChange(this.m_PlayState, nChn, chn.rowCommand.instr, false, false);
				chn.nFineTune = oldFineTune;
			}
			const fading = (chn.dwFlags & D.CHN_NOTEFADE) !== 0;
			const oldPrevNoteOffset = chn.prevNoteOffset;
			if(this.m_nType === D.MOD_TYPE_S3M)
				chn.prevNoteOffset = 0;
			const itS3Mstyle = this.behaviour(D.kITRetrigger) || (this.m_nType === D.MOD_TYPE_S3M && chn.nLength !== 0 && !oplRealRetrig);
			this.NoteChange(chn, note, itS3Mstyle, resetEnv, false, nChn);
			if(!chn.rowCommand.instr)
				chn.prevNoteOffset = oldPrevNoteOffset;
			if(fading && this.m_nType === D.MOD_TYPE_XM)
				chn.dwFlags |= D.CHN_NOTEFADE;
			chn.nVolume = vol;
			if(this.m_nInstruments) {
				chn.rowCommand.note = note;
				this.ProcessMidiOut(nChn);
			}
			if((this.m_nType & ITMPT) && chn.rowCommand.note === D.NOTE_NONE && oldPeriod !== 0)
				chn.nPeriod = oldPeriod;
			if(!(this.m_nType & (D.MOD_TYPE_S3M | ITMPT)))
				retrigCount = 0;
			if(itS3Mstyle)
				chn.setPos(0);
			offset--;
			if(chn.pModSample !== null && !(chn.pModSample.uFlags & D.CHN_ADLIB) && offset >= 0 && offset <= 9) {
				if(offset === 0)
					offset = chn.oldOffset;
				else
					offset = chn.oldOffset = chn.pModSample.cues[offset - 1];
				this.SampleOffset(chn, offset);
			}
		}
		if(this.behaviour(D.kFT2Retrigger) && (param & 0x100))
			retrigCount++;
		if(!this.behaviour(D.kITRetrigger))
			chn.nRetrigCount = retrigCount;
	}

	NoteCut(nChn: number, nTick: number, cutSample: boolean): void {
		const chn = this.m_PlayState.Chn[nChn];
		let tickCount = this.m_PlayState.m_nTickCount;
		if(this.behaviour(D.kITNoteCutWithPorta) && chn.rowCommand.isNote() && chn.rowCommand.isTonePortamento()) {
			const rowLength = this.m_PlayState.m_nMusicSpeed + this.m_PlayState.m_nFrameDelay;
			if(this.m_PlayState.m_nTickCount < rowLength)
				return;
			if(this.m_PlayState.m_nPatternDelay !== 0 && this.m_PlayState.m_nTickCount >= rowLength)
				tickCount %= rowLength;
		}
		if(tickCount === nTick) {
			if(cutSample) {
				if(this.behaviour(D.kITNoteCutWithPorta))
					chn.nPeriod = 0;
				chn.increment = 0n;
				chn.nFadeOutVol = 0;
				chn.dwFlags |= D.CHN_NOTEFADE;
			} else {
				chn.nVolume = 0;
			}
			chn.dwFlags |= D.CHN_FASTVOLRAMP;
			if((chn.dwFlags & D.CHN_ADLIB) && this.m_opl) this.m_opl.NoteCut(nChn, false);
		}
	}

	KeyOff(chn: ModChannel): void {
		const keyIsOn = !(chn.dwFlags & D.CHN_KEYOFF);
		chn.dwFlags |= D.CHN_KEYOFF;
		if(chn.pModInstrument !== null && !(chn.VolEnv.flags & D.ENV_ENABLED)) {
			chn.dwFlags |= D.CHN_NOTEFADE;
		}
		if (!chn.nLength) return;
		if ((chn.dwFlags & D.CHN_SUSTAINLOOP) && chn.pModSample && keyIsOn) {
			let pSmp = chn.pModSample;
			if((pSmp.uFlags & D.CHN_LOOP)) {
				if ((pSmp.uFlags & D.CHN_PINGPONGLOOP))
					chn.dwFlags |= D.CHN_PINGPONGLOOP;
				else
					chn.dwFlags &= ~(D.CHN_PINGPONGLOOP | D.CHN_PINGPONGFLAG);
				chn.dwFlags |= D.CHN_LOOP;
				chn.nLength = pSmp.nLength;
				chn.nLoopStart = pSmp.nLoopStart;
				chn.nLoopEnd = pSmp.nLoopEnd;
				if (chn.nLength > chn.nLoopEnd) chn.nLength = chn.nLoopEnd;
				if(chn.posUInt() > chn.nLength) {
					chn.setPos(chn.nLoopStart + (((chn.posUInt() - chn.nLoopStart) >>> 0) % (chn.nLoopEnd - chn.nLoopStart)));
				}
			} else {
				chn.dwFlags &= ~(D.CHN_LOOP | D.CHN_PINGPONGLOOP | D.CHN_PINGPONGFLAG);
				chn.nLength = pSmp.nLength;
			}
		}
		if (chn.pModInstrument) {
			let pIns = chn.pModInstrument;
			if(((pIns.VolEnv.dwFlags & D.ENV_LOOP) || (this.m_nType & (XMMT2 | D.MOD_TYPE_MDL))) && pIns.nFadeOut !== 0) {
				chn.dwFlags |= D.CHN_NOTEFADE;
			}
			if (pIns.VolEnv.nReleaseNode !== D.ENV_RELEASE_NODE_UNSET && chn.VolEnv.nEnvValueAtReleaseJump === D.NOT_YET_RELEASED) {
				chn.VolEnv.nEnvValueAtReleaseJump = (pIns.VolEnv.GetValueFromPosition(chn.VolEnv.nEnvPosition, 256));
				chn.VolEnv.nEnvPosition = pIns.VolEnv.nodes[pIns.VolEnv.nReleaseNode].tick;
			}
		}
	}

	SetSpeed(param: number): void {
		if(param > 0) this.m_PlayState.m_nMusicSpeed = Math.min(param, D.MAX_TICKS_PER_ROW);
		if(this.m_nType === D.MOD_TYPE_STM && param > 0) {
			// Scream Tracker 2 also changes the tempo
			this.m_PlayState.m_nMusicSpeed = Math.max(param >> 4, 1);
			this.m_PlayState.m_nMusicTempo = ConvertST2Tempo(param);
		}
	}

	PatternLoop(state: PlayState, nChn: number, param: number): void {
		if(this.behaviour(D.kST3NoMutedChannels) && (state.Chn[nChn].dwFlags & (D.CHN_MUTE | D.CHN_SYNCMUTE)))
			return;
		const chn = state.Chn[(this.m_nType === D.MOD_TYPE_S3M) ? 0 : nChn];
		if(!param) {
			chn.nPatternLoop = state.m_nRow;
			return;
		}
		if(chn.nPatternLoopCount) {
			chn.nPatternLoopCount--;
			if(!chn.nPatternLoopCount) {
				if(this.behaviour(D.kITPatternLoopTargetReset) || (this.m_nType === D.MOD_TYPE_S3M))
					chn.nPatternLoop = state.m_nRow + 1;
				return;
			}
		} else {
			if(!this.behaviour(D.kITFT2PatternLoop) && !(this.m_nType & (D.MOD_TYPE_MOD | D.MOD_TYPE_S3M))) {
				for(let i = 0; i < this.GetNumChannels(); i++) {
					const otherChn = this.m_PlayState.Chn[i];
					if(otherChn !== chn && otherChn.nPatternLoopCount)
						return;
				}
			}
			chn.nPatternLoopCount = param;
		}
		state.m_nextPatStartRow = chn.nPatternLoop;
		const loopTarget = chn.nPatternLoop;
		if(loopTarget !== D.ROWINDEX_INVALID) {
			if(state.m_breakRow !== D.ROWINDEX_INVALID && this.behaviour(D.kFT2PatternLoopWithJumps))
				state.m_breakRow = loopTarget;
			state.m_patLoopRow = loopTarget;
			if(this.behaviour(D.kITPatternLoopWithJumps))
				state.m_posJump = D.ORDERINDEX_INVALID;
		}
	}

	GlobalVolSlide(playState: PlayState, param: number, chn: number): void {
		if(this.m_SongFlags & D.SONG_AUTO_GLOBALVOL)
			playState.Chn[chn].setAutoSlide(AutoSlide.GlobalVolumeSlide, param !== 0);
		if(param)
			playState.Chn[chn].nOldGlobalVolSlide = param;
		else
			param = playState.Chn[chn].nOldGlobalVolSlide;
		if((this.m_nType & XMMT2)) {
			if((param & 0xF0) !== 0) {
				param &= 0xF0;
			} else {
				param &= 0x0F;
			}
		}
		let nGlbSlide = 0;
		if (((param & 0x0F) === 0x0F) && (param & 0xF0)) {
			if((playState.m_flags & D.SONG_FIRSTTICK)) nGlbSlide = (param >> 4) * 2;
		} else
		if (((param & 0xF0) === 0xF0) && (param & 0x0F)) {
			if((playState.m_flags & D.SONG_FIRSTTICK)) nGlbSlide = -((param & 0x0F) * 2);
		} else {
			if(!(playState.m_flags & D.SONG_FIRSTTICK)) {
				if (param & 0xF0) {
					if(!(this.m_nType & (ITMPT | D.MOD_TYPE_IMF | D.MOD_TYPE_J2B | D.MOD_TYPE_MID | D.MOD_TYPE_AMS | D.MOD_TYPE_DBM)) || (param & 0x0F) === 0)
						nGlbSlide = ((param & 0xF0) >> 4) * 2;
				} else {
					nGlbSlide = -((param & 0x0F) * 2);
				}
			}
		}
		if (nGlbSlide) {
			if(!(this.m_nType & (ITMPT | D.MOD_TYPE_IMF | D.MOD_TYPE_J2B | D.MOD_TYPE_MID | D.MOD_TYPE_AMS | D.MOD_TYPE_DBM))) nGlbSlide *= 2;
			nGlbSlide += playState.m_nGlobalVolume;
			nGlbSlide = clamp(nGlbSlide, 0, 256);
			playState.m_nGlobalVolume = nGlbSlide;
		}
	}

	TonePortamentoSharesEffectMemory(): boolean {
		return (!(this.m_SongFlags & D.SONG_ITCOMPATGXX) && this.behaviour(D.kITPortaMemoryShare)) || this.m_nType === D.MOD_TYPE_PLM;
	}

	/** Parameter of a command including the parameters of parameter extension commands on the following rows. */
	CalculateXParam(pat: number, row: number, chn: number): { value: number; extendedRows: number } {
		const pattern = this.Patterns[pat];
		if(!pattern) return { value: 0, extendedRows: 0 };
		const m = pattern.get(row, chn);
		let value = m.param;
		let maxCommands: number;
		switch(m.command) {
		case D.CMD_OFFSET:
			maxCommands = 2;
			break;
		case D.CMD_TEMPO:
		case D.CMD_PATTERNBREAK:
		case D.CMD_POSITIONJUMP:
		case D.CMD_FINETUNE:
		case D.CMD_FINETUNE_SMOOTH:
			maxCommands = 1;
			break;
		default:
			return { value, extendedRows: 0 };
		}
		const xmTempoFix = m.command === D.CMD_TEMPO && this.m_nType === D.MOD_TYPE_XM;
		let extendedRows = 0;
		for(let r = row + 1; r < pattern.numRows && extendedRows < maxCommands; r++) {
			const next = pattern.get(r, chn);
			if(next.command !== D.CMD_XPARAM) break;
			// With XM, 0x20 is the lowest tempo. Anything below changes ticks per row.
			if(xmTempoFix && value >= 0x20 && value < 256) value -= 0x20;
			value = value * 256 + next.param;
			extendedRows++;
		}
		if((m.command === D.CMD_FINETUNE || m.command === D.CMD_FINETUNE_SMOOTH) && !extendedRows) value <<= 8;
		return { value, extendedRows };
	}

	private readonly originalFinetune = new Map<ModSample, number>();
	private setPermanentFinetune(smp: ModSample, finetune: number): void {
		if(!this.originalFinetune.has(smp)) this.originalFinetune.set(smp, smp.nFineTune);
		smp.nFineTune = finetune;
	}

	/** Unmodified data of the samples that were changed by the invert loop effect. */
	private readonly originalSampleData = new Map<ModSample, Int8Array | Int16Array>();

	/** Reverts the changes made to samples during playback. */
	restoreSamples(): void {
		for(const [smp, data] of this.originalSampleData) smp.data!.set(data);
		this.originalSampleData.clear();
		for(const [smp, finetune] of this.originalFinetune) smp.nFineTune = finetune;
		this.originalFinetune.clear();
	}

	/** Funk repeat / invert loop (EFx): destructively inverts sample data inside the loop. */

	InvertLoop(chn: ModChannel): void {
		if(this.m_nType !== D.MOD_TYPE_MOD || chn.nEFxSpeed === 0) return;
		const smp = chn.pModSample;
		if(smp === null || !smp.HasSampleData() || !(smp.uFlags & (D.CHN_LOOP | D.CHN_SUSTAINLOOP))) return;
		chn.nEFxDelay += T.ModEFxTable[chn.nEFxSpeed & 0x0F];
		if(chn.nEFxDelay < 128) return;
		chn.nEFxDelay = 0;
		const loop = (smp.uFlags & D.CHN_LOOP) !== 0;
		const loopStart = loop ? smp.nLoopStart : smp.nSustainStart;
		const loopEnd = loop ? smp.nLoopEnd : smp.nSustainEnd;
		if(++chn.nEFxOffset >= loopEnd - loopStart) chn.nEFxOffset = 0;
		if(!this.originalSampleData.has(smp)) this.originalSampleData.set(smp, smp.data!.slice());
		const pos = smp.start + (loopStart + chn.nEFxOffset) * smp.numChannels;
		for(let i = 0; i < smp.numChannels; i++) smp.data![pos + i] = ~smp.data![pos + i];
		smp.precomputeLoops(this.behaviour(D.kITPingPongMode));
	}

	/** Runs a Zxx macro. Only OpenMPT's internal messages for filters and plugin parameters have an effect. */
	protected ProcessMIDIMacro(nChn: number, isSmooth: boolean, macro: string, param: number): void {
		const chn = this.m_PlayState.Chn[nChn];
		const ins = chn.pModInstrument;
		const lastZxxParam = chn.lastZxxParam;
		let updateZxxParam = 0xFF;
		const velocity = (volume: number, divisor: number): number =>
			clamp(idiv(muldiv(volume * this.m_PlayState.m_nGlobalVolume, chn.nGlobalVol * chn.nInsVol, divisor), 2), 1, 127);
		const data = expandMacro(macro, (name, out) => {
			switch(name) {
			case 'c':
				if(!ins) return 0;
				return ins.nMidiChannel === 17 ? nChn % 16 : ins.HasValidMIDIChannel() ? (ins.nMidiChannel - 1) % 16 : 0;
			case 'n': return isNote(chn.nLastNote) ? chn.nLastNote - D.NOTE_MIN : 0;
			case 'v': {
				const swing = this.behaviour(D.kITSwingBehaviour) || this.behaviour(D.kMPTOldSwingBehaviour) ? chn.nVolSwing : 0;
				return velocity(chn.nVolume + swing, 1 << 20);
			}
			case 'u': return velocity(chn.nCalcVolume, 1 << 26);
			case 'x': return Math.min(idiv(chn.nPan, 2), 127);
			case 'y': return Math.min(idiv(chn.nRealPan, 2), 127);
			case 'a': return ins && ins.wMidiBank ? ((ins.wMidiBank - 1) >> 7) & 0x7F : 0;
			case 'b': return ins && ins.wMidiBank ? (ins.wMidiBank - 1) & 0x7F : 0;
			case 'o': return (chn.oldOffset >>> 8) & 0xFF;
			case 'h': return (nChn >= this.GetNumChannels() ? chn.nMasterChn - 1 : nChn) & 0x7F;
			case 'm': return chn.dwFlags & D.CHN_PINGPONGFLAG ? 1 : 0;
			case 'p': return ins && ins.nMidiProgram ? (ins.nMidiProgram - 1) & 0x7F : 0;
			case 'z': {
				const n = out.length;
				if(isSmooth && chn.lastZxxParam < 0x80 && (n < 3 || out[n - 3] !== 0xF0 || out[n - 2] < 0xF0)) {
					// Interpolation for external MIDI messages is done here; internal messages are interpolated later.
					const value = Math.trunc(this.CalculateSmoothParamChange(lastZxxParam, param)) & 0xFF;
					chn.lastZxxParam = value;
					updateZxxParam = 0x80;
					return value;
				}
				if(updateZxxParam === 0xFF) updateZxxParam = param;
				return param;
			}
			default: return null;
			}
		});
		if(updateZxxParam < 0x80) chn.lastZxxParam = updateZxxParam;
		for(const msg of splitMessages(data)) this.SendMIDIData(chn, nChn, isSmooth, msg);
	}

	private CalculateSmoothParamChange(currentValue: number, param: number): number {
		const ticksLeft = this.m_PlayState.TicksOnRow() - this.m_PlayState.m_nTickCount;
		return ticksLeft > 1 ? f32(currentValue + f32(f32(param - currentValue) / ticksLeft)) : param;
	}

	private SendMIDIData(chn: ModChannel, nChn: number, isSmooth: boolean, msg: readonly number[]): void {
		if(msg[0] === 0xFA || msg[0] === 0xFC || msg[0] === 0xFF) {
			// Start song, stop song, MIDI reset: also resets all filters
			for(let i = 0; i < this.GetNumChannels(); i++) {
				this.m_PlayState.Chn[i].nCutOff = 0x7F;
				this.m_PlayState.Chn[i].nResonance = 0;
			}
		}
		if(msg.length !== 4 || msg[0] !== 0xF0 || (msg[1] !== 0xF0 && msg[1] !== 0xF1)) return;
		const code = msg[2], param = msg[3], isExtended = msg[1] === 0xF1;
		if(isExtended || code === 0x03 || code >= 0x80) {
			const plugin = param < 0x80 ? this.getMacroPlugin(chn, nChn) : null;
			if(!plugin) return;
			if(!isExtended && code === 0x03) {
				const ratio = f32((127 - param) / 127);
				plugin.setDryRatio(isSmooth ? this.CalculateSmoothParamChange(plugin.dryRatio, ratio) : ratio);
			} else {
				const index = isExtended ? 0x80 + code : code & 0x7F, value = f32(param / 127);
				plugin.setParameter(index, isSmooth ? this.CalculateSmoothParamChange(plugin.getParameter(index), value) : value);
			}
			return;
		}
		if(code === 0x00 && param < 0x80) {
			chn.nCutOff = isSmooth ? roundHalfAway(this.CalculateSmoothParamChange(chn.nCutOff, param)) : param;
			chn.nRestoreCutoffOnNewNote = 0;
		} else if(code === 0x01 && param < 0x80) {
			chn.nResonance = isSmooth ? roundHalfAway(this.CalculateSmoothParamChange(chn.nResonance, param)) : param;
			chn.nRestoreResonanceOnNewNote = 0;
		} else if(code === 0x02 && param < 0x20) {
			chn.nFilterMode = param >> 4;
		} else {
			return;
		}
		const cutoff = this.SetupChannelFilter(chn, !(chn.dwFlags & D.CHN_FILTER));
		// Cutoff doubles as modulator intensity for FM instruments
		if(code === 0x00 && cutoff >= 0 && (chn.dwFlags & D.CHN_ADLIB) && this.m_opl) this.m_opl.Volume(nChn, idiv(cutoff, 4), true);
	}

	private CutOffToFrequency(cutoff: number, envModifier: number): number {
		const computedCutoff = f32(cutoff * (envModifier + 256));
		const range = this.m_SongFlags & D.SONG_EXFILTERRANGE ? 20 * 512 : 24 * 512;
		const frequency = this.m_nType === D.MOD_TYPE_IMF
			? f32(125 * f32(Math.pow(2, f32(f32(computedCutoff * 6) / f32(127 * 512)))))
			: f32(110 * f32(Math.pow(2, f32(0.25 + f32(computedCutoff / range)))));
		return Math.min(clamp(frequency, 120, 20000), f32(this.m_nMixingFreq * 0.5));
	}

	/** Calculates the resonant filter coefficients. Returns the effective cutoff, or -1 if the filter is off. */
	SetupChannelFilter(chn: ModChannel, reset: boolean, envModifier = 256): number {
		const cutoff = clamp(chn.nCutOff + chn.nCutSwing, 0, 127);
		const resonance = clamp((chn.nResonance & 0x7F) + chn.nResSwing, 0, 127);
		if(!this.behaviour(D.kMPTOldSwingBehaviour)) {
			chn.nCutOff = cutoff;
			chn.nCutSwing = 0;
			chn.nResonance = resonance;
			chn.nResSwing = 0;
		}
		const computedCutoff = idiv(cutoff * (envModifier + 256), 256);
		// Filtering is only done in IT if either the cutoff is not at its maximum or there is resonance
		if(this.behaviour(D.kITFilterBehaviour) && resonance === 0 && computedCutoff >= 254) {
			if(chn.triggerNote) chn.dwFlags &= ~D.CHN_FILTER;
			return -1;
		}
		chn.dwFlags |= D.CHN_FILTER;

		// All of this is single precision in upstream, so every intermediate result has to be rounded.
		const dmpfac = f32(Math.pow(10, f32(-resonance * f32(f32(24 / 128) / 20))));
		const fc = f32(this.CutOffToFrequency(cutoff, envModifier) * f32(2 * f32(Math.PI)));
		const freq = f32(this.m_nMixingFreq);
		let d: number, e: number;
		if(this.behaviour(D.kITFilterBehaviour) && !(this.m_SongFlags & D.SONG_EXFILTERRANGE)) {
			const r = f32(freq / fc);
			d = f32(f32(f32(dmpfac * r) + dmpfac) - 1);
			e = f32(r * r);
		} else {
			const r = f32(fc / freq);
			d = Math.min(f32(f32(1 - f32(2 * dmpfac)) * r), 2);
			d = f32(f32(f32(2 * dmpfac) - d) / r);
			e = f32(1 / f32(r * r));
		}
		const sum = f32(f32(1 + d) + e);
		const fg = f32(1 / sum);
		const fb0 = f32(f32(f32(d + e) + e) / sum);
		const fb1 = f32(-e / sum);
		const convert = (x: number): number => saturateRoundInt32(f32(x * (1 << D.MIXING_FILTER_PRECISION)));
		chn.nFilter_B0 = convert(fb0);
		chn.nFilter_B1 = convert(fb1);
		if(chn.nFilterMode === D.FilterMode.HighPass) {
			chn.nFilter_A0 = convert(f32(1 - fg));
			chn.nFilter_HP = -1;
		} else {
			chn.nFilter_A0 = convert(fg) || 1;
			chn.nFilter_HP = 0;
		}
		if(reset) chn.filterY00 = chn.filterY01 = chn.filterY10 = chn.filterY11 = 0;
		return computedCutoff;
	}

	/** Returns the panning after applying the instrument's pitch / pan separation. */
	protected ProcessPitchPanSeparation(pan: number, note: number, ins: ModInstrument): number {
		if(!ins.nPPS || note === D.NOTE_NONE) return pan;
		return clamp(pan + idiv((note - ins.nPPC - D.NOTE_MIN) * ins.nPPS, 2), 0, 256);
	}

	SetTempo(param: number): void {
		const state = this.m_PlayState;
		const firstTick = (state.m_flags & D.SONG_FIRSTTICK) !== 0;
		const minTempo = this.m_nType & (D.MOD_TYPE_MDL | D.MOD_TYPE_MED | D.MOD_TYPE_XM | D.MOD_TYPE_MOD) ? 1 : 32;
		const maxTempo = this.maxTempo() * D.TEMPO_FRACT;
		if(param >= minTempo && firstTick === !this.behaviour(D.kMODTempoOnSecondTick)) {
			state.m_nMusicTempo = Math.min(param * D.TEMPO_FRACT, maxTempo);
		} else if(param < minTempo && !firstTick) {
			const diff = (param & 0x0F) * D.TEMPO_FRACT;
			state.m_nMusicTempo += (param & 0xF0) === 0x10 ? diff : -diff;
			state.m_nMusicTempo = clamp(state.m_nMusicTempo, this.specs.tempoMin * D.TEMPO_FRACT, maxTempo);
		}
	}

	/** Slides a period (or frequency) and returns the new value. */
	DoFreqSlide(chn: ModChannel, period: number, amount: number, isTonePorta = false): number {
		if(!period || !amount) return period;
		const hertz = this.behaviour(D.kPeriodsAreHertz);
		const linear = (this.m_SongFlags & D.SONG_LINEARSLIDES) !== 0;
		if(this.m_nType === D.MOD_TYPE_669) {
			// Like other oldskool trackers, Composer 669 doesn't have linear slides...
			// But the slides are done in Hertz rather than periods, meaning that they are more effective in the lower notes (rather than the higher notes).
			period = (period + amount * 20) | 0;
		} else if(this.m_nType === D.MOD_TYPE_FAR) {
			period = (period + idiv(amount * 36318, 1024)) | 0;
		} else if(linear && !(this.m_nType & (D.MOD_TYPE_XM | D.MOD_TYPE_MOD))) {
			// IT linear slides
			const oldPeriod = period;
			const up = (amount > 0) === hertz;
			let abs = Math.abs(amount);
			if(abs < 16) {
				period = muldivr(period, (up ? T.FineLinearSlideUpTable : T.FineLinearSlideDownTable)[abs], 65536);
			} else {
				abs >>= 2;
				const table = up ? T.LinearSlideUpTable : T.LinearSlideDownTable;
				while(abs > 0) {
					const n = Math.min(abs, table.length - 1);
					period = muldivr(period, table[n], 65536);
					abs -= n;
				}
			}
			period = Math.min(period, INT32_MAX);
			if(period === oldPeriod) {
				if(up && period < INT32_MAX) period++;
				else if(!up && period > 1) period--;
			}
		} else if(!linear && hertz) {
			// IT Amiga slides
			if(amount < 0) {
				period = Number((BigInt(AMIGA_CLOCK) * BigInt(period)) / (BigInt(period) * BigInt(-amount) + BigInt(AMIGA_CLOCK)));
			} else {
				const divisor = BigInt(AMIGA_CLOCK) - BigInt(period) * BigInt(amount);
				if(divisor <= 0n) {
					if(isTonePorta) return INT32_MAX;
					chn.nFadeOutVol = 0;
					chn.dwFlags |= D.CHN_NOTEFADE | D.CHN_FASTVOLRAMP;
					return 0;
				}
				const result = (BigInt(AMIGA_CLOCK) * BigInt(period)) / divisor;
				period = result > INT32_MAX ? INT32_MAX : Number(result);
			}
		} else {
			period -= amount;
		}
		if(this.behaviour(D.kFT2Periods) && toInt16(period) > 31999 && amount < 0) period = 31999;
		if(period < 1) {
			period = 1;
			if(this.m_nType === D.MOD_TYPE_S3M && !isTonePorta) {
				chn.nFadeOutVol = 0;
				chn.dwFlags |= D.CHN_NOTEFADE | D.CHN_FASTVOLRAMP;
			}
		}
		return period;
	}

	GetNoteFromPeriod(period: number, nFineTune: number, nC5Speed: number): number {
		if(!period) return 0;
		if(this.behaviour(D.kFT2Periods)) nFineTune += 64;
		// Binary search for the first note whose period is not above the given one
		const isFreq = this.PeriodsAreFrequencies();
		let minNote: number = D.NOTE_MIN, count = D.NOTE_MAX - D.NOTE_MIN + 1;
		while(count > 0) {
			const step = count >> 1, midNote = minNote + step;
			const n = this.GetPeriodFromNote(midNote, nFineTune, nC5Speed);
			if((n > period && !isFreq) || (n < period && isFreq) || !n) {
				minNote = midNote + 1;
				count -= step + 1;
			} else {
				count = step;
			}
		}
		return minNote;
	}

	GetPeriodFromNote(note: number, nFineTune: number, nC5Speed: number): number {
		if(note === D.NOTE_NONE || note >= D.NOTE_MIN_SPECIAL) return 0;
		note -= D.NOTE_MIN;
		const linear = (this.m_SongFlags & D.SONG_LINEARSLIDES) !== 0;
		if(!this.UseFinetuneAndTranspose()) {
			const key = note % 12, octave = Math.trunc(note / 12);
			if(this.m_nType === D.MOD_TYPE_MDL) {
				// MDL uses non-linear slides, but their effectiveness does not depend on the middle-C frequency.
				return (T.FreqS3MTable[key] << 4) >>> octave;
			} else if(this.m_nType === D.MOD_TYPE_DTM) {
				return (T.ProTrackerTunedPeriods[XM2MODFineTune(nFineTune) * 12 + key] << 5) >>> octave;
			}
			if(!nC5Speed) nC5Speed = 8363;
			if(this.PeriodsAreFrequencies()) {
				return Math.min(muldiv(nC5Speed, (T.LinearSlideUpTable[key * 16] << octave) >>> 0, 65536 << 5), INT32_MAX);
			} else if(linear) {
				return (T.FreqS3MTable[key] << 5) >>> octave;
			}
			return muldiv(8363, T.FreqS3MTable[key] << 5, (Math.min(nC5Speed, 0xFFFFFFFF >>> octave) << octave) >>> 0);
		}
		if(this.m_nType & (D.MOD_TYPE_XM | D.MOD_TYPE_MTM) || linear) {
			note = Math.max(note, 12) - 12;
			if(this.m_nType === D.MOD_TYPE_MTM) nFineTune *= 16;
			else if(this.behaviour(D.kFT2FinetunePrecision)) nFineTune &= ~7;
			if(linear) return Math.max(((120 - note) << 6) - idiv(nFineTune, 2), 1);

			const rnote = (note % 12) << 3;
			let rfine = idiv(nFineTune, 16);
			let per1 = T.XMPeriodTable[clamp(rnote + rfine + 8, 0, 103)];
			rfine += nFineTune < 0 ? -1 : 1;
			let per2 = T.XMPeriodTable[clamp(rnote + rfine + 8, 0, 103)];
			rfine = Math.abs(nFineTune) & 0x0F;
			per1 *= 16 - rfine;
			per2 *= rfine;
			return ((per1 + per2) << 1) >>> Math.trunc(note / 12);
		}
		const fine = XM2MODFineTune(nFineTune);
		if(fine || note < 24 || note >= 24 + T.ProTrackerPeriodTable.length) {
			return (T.ProTrackerTunedPeriods[fine * 12 + (note % 12)] << 5) >>> Math.trunc(note / 12);
		}
		return T.ProTrackerPeriodTable[note - 24] << 2;
	}

	/** Converts a period to a playback frequency with FREQ_FRACBITS fractional bits. */
	GetFreqFromPeriod(period: number, c5speed: number, periodFrac: number): number {
		if(!period) return 0;
		const linear = (this.m_SongFlags & D.SONG_LINEARSLIDES) !== 0;
		const div = (a: number, b: number): number => Math.trunc(a / b);
		if(this.m_nType & (D.MOD_TYPE_XM | D.MOD_TYPE_MTM) || (linear && this.UseFinetuneAndTranspose())) {
			const ft2 = this.behaviour(D.kFT2Periods);
			if(ft2) period &= 0xFFFF;
			if(linear) {
				let octave: number;
				if(ft2) {
					// FT2's 16-bit arithmetic underflows for very large periods
					octave = (14 - div((9216 + 767 - period) >>> 0, 768)) & 0x1F;
				} else {
					if(period > 29 * 768) return 0;
					octave = div(period, 768) + 2;
				}
				return ((T.XMLinearTable[period % 768] << (D.FREQ_FRACBITS + 2)) >>> 0) >>> octave;
			}
			return div(AMIGA_CLOCK * (1 << D.FREQ_FRACBITS), period || 1);
		} else if(this.UseFinetuneAndTranspose()) {
			return div(3546895 * 4 * (1 << D.FREQ_FRACBITS), period);
		}
		if(this.m_nType === D.MOD_TYPE_669) return ((period + c5speed - 8363) << D.FREQ_FRACBITS) >>> 0;
		period = Math.min(period, 0xFFFFFF);
		const precise = period * 256 + periodFrac;
		if(this.m_nType === D.MOD_TYPE_MDL) return Math.min(muldiv(c5speed || 8363, (1712 << 7) << D.FREQ_FRACBITS, precise), 0xFFFFFFFF);
		if(this.PeriodsAreFrequencies()) return Math.floor(precise / (1 << (8 - D.FREQ_FRACBITS)));
		return Math.min(muldiv(linear || this.m_nType === D.MOD_TYPE_DTM ? c5speed || 8363 : 8363, (1712 << 8) << D.FREQ_FRACBITS, precise), 0xFFFFFFFF);
	}
}
