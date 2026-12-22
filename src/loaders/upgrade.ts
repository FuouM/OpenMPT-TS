// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/UpgradeModule.cpp: compatibility with files made by older versions of OpenMPT.

import { decodeText } from '../charset.ts';
import * as D from '../defs.ts';
import { isPcNote, type ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { clamp } from '../util.ts';

/** Playback behaviours and the OpenMPT version (as 0xAABBCCDD) that introduced them. */
type BehaviourVersions = ReadonlyArray<readonly [behaviour: number, version: number]>;

const IT_COMPAT: BehaviourVersions = [
	[D.kTempoClamp, 0x01170302],
	[D.kPerChannelGlobalVolSlide, 0x01170302],
	[D.kPanOverride, 0x01170302],
	[D.kITInstrWithoutNote, 0x01170246],
	[D.kITVolColFinePortamento, 0x01170249],
	[D.kITArpeggio, 0x01170249],
	[D.kITOutOfRangeDelay, 0x01170249],
	[D.kITPortaMemoryShare, 0x01170249],
	[D.kITPatternLoopTargetReset, 0x01170249],
	[D.kITFT2PatternLoop, 0x01170249],
	[D.kITPingPongNoReset, 0x01170251],
	[D.kITEnvelopeReset, 0x01170251],
	[D.kITClearOldNoteAfterCut, 0x01170252],
	[D.kITVibratoTremoloPanbrello, 0x01170302],
	[D.kITTremor, 0x01170302],
	[D.kITRetrigger, 0x01170302],
	[D.kITMultiSampleBehaviour, 0x01170302],
	[D.kITPortaTargetReached, 0x01170302],
	[D.kITPatternLoopBreak, 0x01170302],
	[D.kITOffset, 0x01170302],
	[D.kITSwingBehaviour, 0x01180000],
	[D.kITNNAReset, 0x01180000],
	[D.kITSCxStopsSample, 0x01180001],
	[D.kITEnvelopePositionHandling, 0x01180100],
	[D.kITPortamentoInstrument, 0x01190001],
	[D.kITPingPongMode, 0x01190021],
	[D.kITRealNoteMapping, 0x01190030],
	[D.kITHighOffsetNoRetrig, 0x01200014],
	[D.kITFilterBehaviour, 0x01200035],
	[D.kITNoSurroundPan, 0x01200053],
	[D.kITShortSampleRetrig, 0x01200054],
	[D.kITPortaNoNote, 0x01200056],
	[D.kRowDelayWithNoteDelay, 0x01200076],
	[D.kITFT2DontResetNoteOffOnPorta, 0x01200206],
	[D.kITVolColMemory, 0x01210116],
	[D.kITPortamentoSwapResetsPos, 0x01210125],
	[D.kITEmptyNoteMapSlot, 0x01210125],
	[D.kITFirstTickHandling, 0x01220709],
	[D.kITSampleAndHoldPanbrello, 0x01220719],
	[D.kITClearPortaTarget, 0x01230403],
	[D.kITPanbrelloHold, 0x01240106],
	[D.kITPanningReset, 0x01240106],
	[D.kITPatternLoopWithJumpsOld, 0x01250019],
];
const XM_COMPAT: BehaviourVersions = [
	[D.kTempoClamp, 0x01170302],
	[D.kPerChannelGlobalVolSlide, 0x01170302],
	[D.kPanOverride, 0x01170302],
	[D.kITFT2PatternLoop, 0x01170302],
	[D.kFT2Arpeggio, 0x01170302],
	[D.kFT2Retrigger, 0x01170302],
	[D.kFT2VolColVibrato, 0x01170302],
	[D.kFT2PortaNoNote, 0x01170302],
	[D.kFT2KeyOff, 0x01170302],
	[D.kFT2PanSlide, 0x01170302],
	[D.kFT2ST3OffsetOutOfRange, 0x01170302],
	[D.kFT2RestrictXCommand, 0x01180000],
	[D.kFT2RetrigWithNoteDelay, 0x01180000],
	[D.kFT2SetPanEnvPos, 0x01180000],
	[D.kFT2PortaIgnoreInstr, 0x01180001],
	[D.kFT2VolColMemory, 0x01180100],
	[D.kFT2LoopE60Restart, 0x01180201],
	[D.kFT2ProcessSilentChannels, 0x01180201],
	[D.kFT2ReloadSampleSettings, 0x01200036],
	[D.kFT2PortaDelay, 0x01200040],
	[D.kFT2Transpose, 0x01200062],
	[D.kFT2PatternLoopWithJumps, 0x01200069],
	[D.kFT2PortaTargetNoReset, 0x01200069],
	[D.kFT2EnvelopeEscape, 0x01200077],
	[D.kFT2Tremor, 0x01200111],
	[D.kFT2OutOfRangeDelay, 0x01200202],
	[D.kFT2Periods, 0x01220301],
	[D.kFT2PanWithDelayedNoteOff, 0x01220302],
	[D.kFT2VolColDelay, 0x01220719],
	[D.kFT2FinetunePrecision, 0x01220719],
];
const IT_BEHAVIOURS: BehaviourVersions = [
	[D.kITInstrWithNoteOff, 0x01260001],
	[D.kITMultiSampleInstrumentNumber, 0x01270027],
	[D.kITInstrWithNoteOffOldEffects, 0x01280206],
	[D.kITDoNotOverrideChannelPan, 0x01290022],
	[D.kITPatternLoopWithJumps, 0x01290032],
	[D.kITDCTBehaviour, 0x01290057],
	[D.kITPitchPanSeparation, 0x01300053],
	[D.kITResetFilterOnPortaSmpChange, 0x01300802],
	[D.kITInitialNoteMemory, 0x01310025],
	[D.kITNoSustainOnPortamento, 0x01320013],
	[D.kITEmptyNoteMapSlotIgnoreCell, 0x01320013],
	[D.kITOffsetWithInstrNumber, 0x01320015],
	[D.kITDoublePortamentoSlides, 0x01320027],
	[D.kITCarryAfterNoteOff, 0x01320040],
	[D.kITNoteCutWithPorta, 0x01320102],
	[D.kITVolColNoSlidePropagation, 0x01320203],
	[D.kITStoppedFilterEnvAtStart, 0x01320304],
	[D.kITCompatGxxCarryPortaWithIns, 0x01321002],
	[D.kITUpdateSampleGlobalVol, 0x01321203],
];
const XM_BEHAVIOURS: BehaviourVersions = [
	[D.kFT2NoteOffFlags, 0x01270027],
	[D.kRowDelayWithNoteDelay, 0x01270037],
	[D.kFT2MODTremoloRampWaveform, 0x01270037],
	[D.kFT2PortaUpDownMemory, 0x01270037],
	[D.kFT2PanSustainRelease, 0x01280009],
	[D.kFT2NoteDelayWithoutInstr, 0x01280044],
	[D.kITFT2DontResetNoteOffOnPorta, 0x01290034],
	[D.kFT2PortaResetDirection, 0x01300040],
	[D.kFT2AutoVibratoAbortSweep, 0x01320029],
	[D.kFT2OffsetMemoryRequiresNote, 0x01320043],
];
const S3M_BEHAVIOURS: BehaviourVersions = [
	[D.kST3NoMutedChannels, 0x01180000],
	[D.kST3EffectMemory, 0x01200000],
	[D.kRowDelayWithNoteDelay, 0x01200000],
	[D.kST3PortaSampleChange, 0x01220000],
	[D.kST3VibratoMemory, 0x01260000],
	[D.kITPanbrelloHold, 0x01260000],
	[D.KST3PortaAfterArpeggio, 0x01270000],
	[D.kST3OffsetWithoutInstrument, 0x01280000],
	[D.kST3RetrigAfterNoteCut, 0x01290000],
	[D.kFT2ST3OffsetOutOfRange, 0x01290000],
	[D.kApplyUpperPeriodLimit, 0x01300045],
	[D.kST3TonePortaWithAdlibNote, 0x01310013],
];

/** Plugin type "VstP" */
const PLUGIN_VST = 0x56737450;
/** Plugin type "DXMO" (effects of DirectX Media Objects) */
const PLUGIN_DMO = 0x44584D4F;
const DMO_FLANGER = 0xEFCA3D92 | 0, DMO_ECHO = 0xEF3E932C | 0;

/** First release of a major version, e.g. 1.17.03.02 => 1.17.00.00 */
const major = (version: number): number => version - (version % 0x10000);

function upgradePatterns(snd: SoundFile): void {
	const version = snd.m_dwLastSavedWithVersion, type = snd.m_nType;
	const compatPlay = snd.m_playBehaviour[D.MSF_COMPATIBLE_PLAY] !== 0;
	const isIT = type === D.MOD_TYPE_IT || type === D.MOD_TYPE_MPT;
	const xmPorta6 = version < 0x01180000 || !(compatPlay && type === D.MOD_TYPE_XM);
	const isParam = (m: ModCommand, command: number, high: number): boolean => m.command === command && (m.param & 0xF0) === high;

	const upgrade = (m: ModCommand): void => {
		if(type === D.MOD_TYPE_S3M) {
			// Out-of-range global volume commands should be ignored in S3M. Fixed in OpenMPT 1.19 (r831).
			if(version < 0x01190000 && m.command === D.CMD_GLOBALVOLUME) m.param = Math.min(m.param, 64);
		} else if(isIT) {
			if(version < 0x01170302 || (!compatPlay && version < 0x01200000)) {
				if(m.command === D.CMD_GLOBALVOLUME) {
					// Out-of-range global volume commands should be ignored in IT.
					m.param = Math.min(m.param, 128);
				} else if(m.command === D.CMD_S3MCMDEX) {
					// SC0 and SD0 should be interpreted as SC1 and SD1 in IT files.
					if(m.param === 0xC0) {
						m.command = D.CMD_NONE;
						m.note = D.NOTE_NOTECUT;
					} else if(m.param === 0xD0) {
						m.command = D.CMD_NONE;
					}
				}
			}
			// In the IT format, slide commands with both nibbles set should be ignored.
			const noteVolSlide = (version < 0x01180000 || (!compatPlay && version < 0x01200000))
				&& (m.command === D.CMD_VOLUMESLIDE || m.command === D.CMD_VIBRATOVOL || m.command === D.CMD_TONEPORTAVOL || m.command === D.CMD_PANNINGSLIDE);
			const chanVolSlide = version < 0x01200000 && (m.command === D.CMD_GLOBALVOLSLIDE || m.command === D.CMD_CHANNELVOLSLIDE);
			if(noteVolSlide || chanVolSlide) {
				const lo = m.param & 0x0F, hi = m.param & 0xF0;
				if(lo !== 0 && lo !== 0x0F && hi !== 0 && hi !== 0xF0) m.param = m.command === D.CMD_GLOBALVOLSLIDE ? hi : lo;
			}
			if(version < 0x01220104 && version !== 0x01220000) {
				// Playing invalid instruments used to stop the note
				if(snd.m_nInstruments && m.instr > snd.m_nInstruments && !compatPlay) m.setVolume(D.VOLCMD_VOLUME, 0);
			}
			// Command I11 accidentally behaved the same as command I00 with compatible IT tremor and old effects disabled
			if(m.command === D.CMD_TREMOR && m.param === 0x11 && version < 0x01291202 && snd.m_playBehaviour[D.kITTremor] && !(snd.m_SongFlags & D.SONG_ITOLDEFFECTS)) m.param = 0;
		} else if(type === D.MOD_TYPE_XM) {
			// Something made OpenMPT (1.17.03.02 to 1.24.02.02) ignore out-of-range global volume commands
			if(((version >= 0x01170302 && compatPlay) || version >= 0x01200000) && version < 0x01240202
				&& m.command === D.CMD_GLOBALVOLUME && m.param > 64) m.command = D.CMD_NONE;
			// Offsets next to volume column portamento should be ignored
			if((version < 0x01190000 || (!compatPlay && version < 0x01200000))
				&& m.command === D.CMD_OFFSET && m.volcmd === D.VOLCMD_TONEPORTAMENTO) m.command = D.CMD_NONE;
			// Volume column and effect column portamento were executed at once
			if(version < 0x01200110 && m.volcmd === D.VOLCMD_TONEPORTAMENTO && m.command === D.CMD_TONEPORTAMENTO
				&& (m.vol !== 0 || compatPlay) && m.param !== 0) {
				m.volcmd = D.VOLCMD_NONE;
				m.param = Math.min(m.param + (m.vol << 4), 255);
			}
			// F00 stops the song in FT2, but was ignored
			if(version < 0x01220709 && m.command === D.CMD_SPEED && m.param === 0) m.command = D.CMD_NONE;
		}
		if(m.volcmd === D.VOLCMD_VIBRATODEPTH && version < 0x01270037 && version !== 0x01270000) {
			// Double vibrato was not implemented before OpenMPT 1.27
			if(m.command === D.CMD_VIBRATOVOL && m.vol > 0) {
				m.command = D.CMD_VOLUMESLIDE;
			} else if((m.command === D.CMD_VIBRATO || m.command === D.CMD_FINEVIBRATO) && (m.param & 0x0F) === 0) {
				m.command = D.CMD_VIBRATO;
				m.param |= m.vol & 0x0F;
				m.volcmd = D.VOLCMD_NONE;
			} else if(m.command === D.CMD_VIBRATO || m.command === D.CMD_VIBRATOVOL || m.command === D.CMD_FINEVIBRATO) {
				m.volcmd = D.VOLCMD_NONE;
			}
		}
		// Volume column offset in IT and XM is bogus, unless it can be replaced by a regular offset
		if(type !== D.MOD_TYPE_MPT && m.volcmd === D.VOLCMD_OFFSET && m.command === D.CMD_NONE) {
			m.setEffect(D.CMD_OFFSET, m.vol << 3);
			m.volcmd = D.VOLCMD_NONE;
		}
		if(m.volcmd === D.VOLCMD_OFFSET && m.command === D.CMD_OFFSET && version < 0x01300014) {
			// Before OpenMPT 1.30, only one of the two offsets was executed
			if(m.param !== 0 || m.vol === 0) m.volcmd = D.VOLCMD_NONE;
			else m.command = D.CMD_NONE;
		}
	};

	for(const pattern of snd.Patterns) {
		if(!pattern) continue;
		pattern.forEach((m, row, channel) => {
			// The pattern-wide fixes below run between the format-specific and the generic fixes, but do not interact with either.
			if(isPcNote(m.note)) return;
			upgrade(m);
			if(version >= 0x01200000) return;
			// Pattern delays used to override each other instead of adding up / the first one winning
			const clear = (matches: (c: ModCommand) => boolean): void => {
				for(let chn = 0; chn < channel; chn++) {
					const other = pattern.get(row, chn);
					if(matches(other)) {
						other.command = D.CMD_NONE;
						pattern.set(row, chn, other);
					}
				}
			};
			if(isParam(m, D.CMD_S3MCMDEX, 0x60) || (isParam(m, D.CMD_XFINEPORTAUPDOWN, 0x60) && xmPorta6)) {
				clear(c => isParam(c, D.CMD_S3MCMDEX, 0x60) || isParam(c, D.CMD_XFINEPORTAUPDOWN, 0x60));
			}
			if(isParam(m, D.CMD_S3MCMDEX, 0xE0)) clear(c => isParam(c, D.CMD_S3MCMDEX, 0xE0));
		});
	}
}

/** Fixes and compatibility settings for modules with plugins */
function upgradePlugins(snd: SoundFile): void {
	const version = snd.m_dwLastSavedWithVersion, behaviour = snd.m_playBehaviour;
	const plugins = snd.m_MixPlugins.filter(plugin => plugin !== null);
	if(version < 0x01220701) {
		// Plugin file names are UTF-8 since OpenMPT 1.22.07.01
		for(const plugin of plugins) {
			const name = new TextEncoder().encode(decodeText(plugin.libraryName, 'windows-1252'));
			plugin.libraryName = String.fromCharCode(...name.subarray(0, 63));
		}
	}
	for(const plugin of plugins) {
		if(plugin.pluginId1 !== PLUGIN_DMO) continue;
		if(version >= 0x01270042 && version < 0x01300046 && plugin.pluginId2 === DMO_FLANGER && plugin.pluginData.length === 32) {
			// The Flanger DMO plugin is almost identical to the Chorus... but only almost.
			// The effect implementation was the same in OpenMPT 1.27-1.29, now it isn't anymore.
			plugin.libraryName = 'Flanger (Legacy)';
		}
		if(version >= 0x01270000 && version < 0x01300600 && plugin.pluginId2 === DMO_ECHO && plugin.pluginData.length === 24) {
			// Fix off-by-one delay length in older Echo DMO emulation
			const view = new DataView(plugin.pluginData.buffer, plugin.pluginData.byteOffset);
			for(const pos of [12, 16]) {
				const delay = Math.fround(Math.fround(Math.fround(view.getFloat32(pos, true) * 2000) - 1) / 1999);
				view.setFloat32(pos, Number.isNaN(delay) ? 0 : clamp(delay, 0, 1), true);
			}
		}
	}
	// Currently active program and bank is assumed to be 1 when starting playback
	if(version < 0x01300054 && snd.Instruments.some(ins => ins && (ins.nMidiProgram === 1 || ins.wMidiBank === 1))) behaviour[D.kPluginDefaultProgramAndBank1] = 1;
	// Old-style plugin tone portamento
	if(version < 0x01310009) behaviour[D.kPluginIgnoreTonePortamento] = 1;
	if(plugins.some(plugin => plugin.pluginId1 === PLUGIN_VST)) {
		if(version >= 0x01170000 && version < 0x01320030) behaviour[D.kLegacyPPQpos] = 1;
		if(version < 0x01320038) behaviour[D.kLegacyPluginNNABehaviour] = 1;
	}
}

export function upgradeModule(snd: SoundFile): void {
	const version = snd.m_dwLastSavedWithVersion, behaviour = snd.m_playBehaviour;
	const isMPT = snd.m_nType === D.MOD_TYPE_MPT, isIT = snd.m_nType === D.MOD_TYPE_IT || isMPT;
	const isXM = snd.m_nType === D.MOD_TYPE_XM, isS3M = snd.m_nType === D.MOD_TYPE_S3M;
	const instruments = snd.Instruments.filter(ins => ins !== null);
	const samples = snd.Samples.slice(1, snd.m_nSamples + 1);

	// Compatible playback mode didn't exist in earlier versions, so definitely disable it.
	if(version < 0x01170246 && version !== 0x01170000) behaviour[D.MSF_COMPATIBLE_PLAY] = 0;
	const compatIT = behaviour[D.MSF_COMPATIBLE_PLAY] !== 0 && isIT, compatXM = behaviour[D.MSF_COMPATIBLE_PLAY] !== 0 && isXM;
	const halvePPS = (pps: number): number => Math.trunc((pps + (pps >= 0 ? 1 : -1)) / 2);

	if(version < 0x01200000) {
		for(const ins of instruments) {
			// Previously, volume swing values ranged from 0 to 64. They should reach from 0 to 100 instead.
			ins.nVolSwing = Math.min(Math.trunc((ins.nVolSwing * 100) / 64), 100);
			// Previously, Pitch/Pan Separation was only half depth.
			if(!compatIT || version < 0x01180000) ins.nPPS = halvePPS(ins.nPPS);
			// IT compatibility 24. Short envelope loops: previously, the pitch / filter envelope loop handling was broken, the loop was shortened by a tick (like in XM).
			if(!compatIT || version < 0x01170302) ins.PitchEnv.convert(D.MOD_TYPE_XM, snd.m_nType);
			// If there are any plugins that can receive volume commands, enable volume bug emulation.
			if(version >= 0x01170000 && version < 0x01170250 && ins.nMixPlug && ins.HasValidMIDIChannel()) behaviour[D.kMIDICCBugEmulation] = 1;
			if(version < 0x01170250 && (ins.nVolSwing | ins.nPanSwing | ins.nCutSwing | ins.nResSwing)) {
				// If there are any instruments with random variation, enable the old random variation behaviour.
				behaviour[D.kMPTOldSwingBehaviour] = 1;
				break;
			}
		}
		if(isIT && (version < 0x01170302 || !compatIT)) {
			// In the IT format, a sweep value of 0 shouldn't apply vibrato at all. Previously, a value of 0 was treated as "no sweep".
			for(const smp of samples) if(smp.nVibSweep === 0 && (smp.nVibDepth | smp.nVibRate)) smp.nVibSweep = 255;
		}
		// Fix old nasty broken (non-standard) MIDI configs in files.
		snd.m_MidiCfg.upgrade();
	}
	if(version < 0x01200210 && version !== 0x01200000 && (isIT || isXM)) {
		// Old pitch wheel commands were closest to sample pitch bend commands if the PWD is 13.
		for(const ins of instruments) {
			if(ins.nMidiChannel === D.MidiNoChannel) continue;
			ins.midiPWD = 13;
			behaviour[D.kOldMIDIPitchBends] = 1;
		}
	}
	if(version < 0x01220312 && version !== 0x01220000 && isIT && (behaviour[D.MSF_COMPATIBLE_PLAY] || behaviour[D.kMPTOldSwingBehaviour])) {
		// The "correct" pan swing implementation did nothing if the instrument also had a pan envelope.
		for(const ins of instruments) if(ins.nPanSwing !== 0 && (ins.PanEnv.dwFlags & D.ENV_ENABLED)) ins.nPanSwing = 0;
	}
	if(isXM && version >= 0x01220719 && version < 0x01230104 && snd.m_nMixLevels === D.MixLevels.Compatible) {
		// Between OpenMPT 1.22.07.19 and 1.23.01.04, the default mix levels of XM files were FT2-compatible.
		snd.SetMixLevels(D.MixLevels.CompatibleFT2);
	}
	if(version < 0x01250007 && version !== 0x01250000) {
		// Instrument plugins can now receive random volume variation.
		// For old instruments, disable volume swing in case there was no sample associated.
		for(const ins of instruments) {
			if(ins.nMidiChannel !== D.MidiNoChannel && ins.Keyboard.every(smp => smp === 0)) ins.nVolSwing = 0;
		}
	}
	if(version < 0x01260000) {
		for(const ins of instruments) {
			// Even after fixing it in OpenMPT 1.18, instrument PPS was only half the depth.
			ins.nPPS = halvePPS(ins.nPPS);
			// OpenMPT 1.18 fixed the depth of random pan in compatible mode, OpenMPT 1.26 in normal mode.
			if(!compatIT || version < 0x01180000) ins.nPanSwing = (ins.nPanSwing + 3) >> 2;
			// Before OpenMPT 1.26, it was possible to trigger MIDI notes using channel plugins if the instrument had a valid MIDI channel.
			if(!ins.nMixPlug && ins.HasValidMIDIChannel() && version >= 0x01170000) behaviour[D.kMIDINotesFromChannelPlugin] = 1;
		}
	}
	if(version < 0x01280012 && instruments.some(ins => ins.VolEnv.nReleaseNode !== D.ENV_RELEASE_NODE_UNSET)) behaviour[D.kLegacyReleaseNode] = 1;
	if(version < 0x01280304 && instruments.some(({ pluginVolumeHandling: v }) => v === D.PLUGIN_VOLUMEHANDLING_MIDI || v === D.PLUGIN_VOLUMEHANDLING_DRYWET)) behaviour[D.kMIDIVolumeOnNoteOffBug] = 1;
	if(version < 0x01300054 && samples.some(smp => smp.HasSampleData() && (smp.uFlags & (D.CHN_PINGPONGLOOP | D.CHN_PINGPONGSUSTAIN)))) behaviour[D.kImprecisePingPongLoops] = 1;

	upgradePatterns(snd);

	// Convert compatibility flags
	if(compatIT && version < 0x01260000) {
		for(const [b, v] of IT_COMPAT) behaviour[b] = version >= v || version === major(v) ? 1 : 0;
	} else if(compatXM && version < 0x01260000) {
		for(const [b, v] of XM_COMPAT) behaviour[b] = version >= v ? 1 : 0;
	}
	if(isIT) {
		for(const [b, v] of IT_BEHAVIOURS) {
			// Full version information available, i.e. not compatibility-exported?
			if(version < major(v) || (version > major(v) && version < v)) behaviour[b] = 0;
		}
	} else {
		for(const [b, v] of isXM ? XM_BEHAVIOURS : isS3M ? S3M_BEHAVIOURS : []) if(version < v) behaviour[b] = 0;
	}
	if(isXM && version < 0x01190000) {
		// This bug was introduced sometime between 1.18.03.00 and 1.19.01.00
		behaviour[D.kFT2NoteDelayWithoutInstr] = 1;
	}
	if(version >= 0x01270027 && version < 0x01270049) {
		// OpenMPT 1.27 inserted some IT/FT2 flags before the S3M flags that are never saved to files anyway, to keep the flag IDs a bit more compact.
		for(let i = 0; i < 5; i++) {
			behaviour[D.kFT2NoteOffFlags + i] = behaviour[D.kST3NoMutedChannels + i];
			behaviour[D.kST3NoMutedChannels + i] = 0;
		}
	}
	if(version < 0x01170000) {
		// MPT 1.16 has a maximum tempo of 255.
		behaviour[D.kTempoClamp] = 1;
	} else if(version <= 0x01200103 && version !== 0x01200000) {
		// OpenMPT introduced some "fixes" that execute regular portamentos also at speed 1.
		behaviour[D.kSlidesAtSpeed1] = 1;
	}
	if(snd.m_SongFlags & D.SONG_LINEARSLIDES) {
		if(version < 0x01240000) behaviour[D.kPeriodsAreHertz] = 0;
		// Frequency slides were always in Hz rather than periods in this version range.
		else if(version < 0x01260000 && isIT) behaviour[D.kPeriodsAreHertz] = 1;
	} else if(version < 0x01300036 && version !== 0x01300000) {
		// No frequency slides in Hz before OpenMPT 1.30
		behaviour[D.kPeriodsAreHertz] = 0;
	}
	if(behaviour[D.kITEnvelopePositionHandling] && version >= 0x01230102 && version < 0x01280043) {
		// Bug that effectively clamped the release node to the sustain end
		if(instruments.some(({ VolEnv: env }) => env.nReleaseNode !== D.ENV_RELEASE_NODE_UNSET && (env.dwFlags & D.ENV_SUSTAIN) && env.nReleaseNode > env.nSustainEnd)) {
			behaviour[D.kReleaseNodePastSustainBug] = 1;
		}
	}
	if((isMPT || isS3M) && samples.some(smp => smp.uFlags & D.CHN_ADLIB)) {
		if(isMPT && snd.m_nInstruments && version >= 0x01280020 && version <= 0x01290055) behaviour[D.kOPLNoResetAtEnvelopeEnd] = 1;
		if(version <= 0x01300034 && version !== 0x01300000) behaviour[D.kOPLNoteOffOnNoteChange] = 0;
		if(isS3M && version < 0x01290000) behaviour[D.kOPLRealRetrig] = 1;
		else if(!isS3M) behaviour[D.kOPLRealRetrig] = 0;
	}
	if((isIT || isXM) && snd.m_MixPlugins.some(plugin => plugin?.isValid())) upgradePlugins(snd);
}
