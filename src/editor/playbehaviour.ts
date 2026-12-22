// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// Compatibility settings of the playback, from CLegacyPlaybackSettingsDlg in mptrack/dlg_misc.cpp.

import { defaultPlayBehaviour, supportedPlayBehaviour } from '../behaviour.ts';
import * as D from '../defs.ts';
import type { SongDocument } from './document.ts';

/** What the switches do, by their number. Some have a different meaning in XM files. */
const DESCRIPTIONS: Readonly<Record<number, string | ((type: number) => string)>> = {
	[D.kMPTOldSwingBehaviour]: 'OpenMPT 1.17 compatible random variation behaviour for instruments',
	[D.kMIDICCBugEmulation]: 'Plugin volume MIDI CC bug emulation',
	[D.kOldMIDIPitchBends]: 'Old Pitch Wheel behaviour for instrument plugins',
	[D.kFT2VolumeRamping]: 'Use smooth Fasttracker 2 volume ramping',
	[D.kMODVBlankTiming]: 'VBlank timing: F20 and above sets speed instead of tempo',
	[D.kSlidesAtSpeed1]: 'Execute regular portamento slides at speed 1',
	[D.kPeriodsAreHertz]: 'Compute note frequency in Hertz rather than periods',
	[D.kTempoClamp]: 'Clamp tempo to 32-255 range',
	[D.kPerChannelGlobalVolSlide]: 'Global volume slide memory is per-channel',
	[D.kPanOverride]: 'Panning commands override surround and random pan variation',
	[D.kITInstrWithoutNote]: 'Retrigger instrument envelopes on instrument change',
	[D.kITVolColFinePortamento]: 'Volume column portamento never does fine portamento',
	[D.kITArpeggio]: 'IT arpeggio algorithm',
	[D.kITOutOfRangeDelay]: 'Out-of-range delay commands queue new instrument',
	[D.kITPortaMemoryShare]: 'Gxx shares memory with Exx and Fxx',
	[D.kITPatternLoopTargetReset]: 'After finishing a pattern loop, set the pattern loop target to the next row',
	[D.kITFT2PatternLoop]: 'Nested pattern loop behaviour',
	[D.kITPingPongNoReset]: 'Do not reset ping pong direction with instrument numbers',
	[D.kITEnvelopeReset]: 'IT envelope reset behaviour',
	[D.kITClearOldNoteAfterCut]: 'Forget the previous note after cutting it',
	[D.kITVibratoTremoloPanbrello]: 'More IT-like Vibrato, Tremolo and Panbrello handling',
	[D.kITTremor]: 'Ixx behaves like in IT',
	[D.kITRetrigger]: 'Qxx behaves like in IT',
	[D.kITMultiSampleBehaviour]: 'Properly update C-5 frequency when changing note in multisampled instrument',
	[D.kITPortaTargetReached]: 'Clear portamento target after it has been reached',
	[D.kITPatternLoopBreak]: 'Do not reset loop count on pattern break',
	[D.kITOffset]: 'Offset after sample end is treated like in IT',
	[D.kITSwingBehaviour]: 'Volume and panning random variation work more like in IT',
	[D.kITNNAReset]: 'NNA is reset on every note change, not every instrument change',
	[D.kITSCxStopsSample]: 'SCx really stops the sample and does not just mute it',
	[D.kITEnvelopePositionHandling]: 'IT-style envelope position advance + enable/disable behaviour',
	[D.kITPortamentoInstrument]: 'More compatible instrument change + portamento',
	[D.kITPingPongMode]: 'Do not repeat last sample point in ping pong loop, like IT\'s software mixer',
	[D.kITRealNoteMapping]: 'Use triggered note rather than translated note for PPS and DNA note check',
	[D.kITHighOffsetNoRetrig]: 'SAx does not apply an offset effect to a note next to it',
	[D.kITFilterBehaviour]: 'Use IT\'s filter coefficients (unless extended filter range is used) and behaviour',
	[D.kITNoSurroundPan]: 'Panning modulation is disabled on surround channels',
	[D.kITShortSampleRetrig]: 'Do not retrigger already stopped channels',
	[D.kITPortaNoNote]: 'Do not apply any portamento if no previous note is playing',
	[D.kITFT2DontResetNoteOffOnPorta]: type => (type === D.MOD_TYPE_XM ? 'Reset note-off on portamento if there is an instrument number'
		: 'Reset note-off on portamento if there is an instrument number in Compatible Gxx mode'),
	[D.kITVolColMemory]: 'Volume column effects share their memory with the effect column',
	[D.kITPortamentoSwapResetsPos]: 'Portamento with sample swap plays the new sample from the beginning',
	[D.kITEmptyNoteMapSlot]: 'Ignore instrument note map entries with no note completely',
	[D.kITFirstTickHandling]: 'IT-style first tick handling',
	[D.kITSampleAndHoldPanbrello]: 'IT-style sample&hold panbrello waveform',
	[D.kITClearPortaTarget]: 'New notes reset portamento target in IT',
	[D.kITPanbrelloHold]: 'Do not reset panbrello effect until next note or panning effect',
	[D.kITPanningReset]: 'Sample and instrument panning is only applied on note change, not instrument change',
	[D.kITPatternLoopWithJumpsOld]: 'Bxx on the same row as SBx terminates the loop in IT',
	[D.kITInstrWithNoteOff]: 'Instrument number with note-off recalls default volume',
	[D.kFT2Arpeggio]: 'FT2 arpeggio algorithm',
	[D.kFT2Retrigger]: 'Rxx behaves like in FT2',
	[D.kFT2VolColVibrato]: 'Vibrato speed in volume column does not actually execute the vibrato effect',
	[D.kFT2PortaNoNote]: 'Do not play portamento-ed note if no previous note is playing',
	[D.kFT2KeyOff]: 'FT2-style Kxx handling',
	[D.kFT2PanSlide]: 'Volume-column pan slides are finer',
	[D.kFT2ST3OffsetOutOfRange]: 'Offset past sample end stops the note',
	[D.kFT2RestrictXCommand]: 'Do not allow ModPlug extensions to X command',
	[D.kFT2RetrigWithNoteDelay]: 'Retrigger envelopes if there is a note delay with no note',
	[D.kFT2SetPanEnvPos]: 'Lxx only sets the pan envelope position if the volume envelope\'s sustain flag is set',
	[D.kFT2PortaIgnoreInstr]: 'Portamento with instrument number applies volume settings of new sample, but not the new sample itself',
	[D.kFT2VolColMemory]: 'No volume column memory',
	[D.kFT2LoopE60Restart]: 'Next pattern starts on the same row as the last E60 command',
	[D.kFT2ProcessSilentChannels]: 'Keep processing faded channels for later portamento pickup',
	[D.kFT2ReloadSampleSettings]: 'Reload sample settings even if a note-off is placed next to an instrument number',
	[D.kFT2PortaDelay]: 'Portamento with note delay next to it is ignored',
	[D.kFT2Transpose]: 'Ignore out-of-range transposed notes',
	[D.kFT2PatternLoopWithJumps]: 'Bxx or Dxx on the same row as E6x terminates the loop',
	[D.kFT2PortaTargetNoReset]: 'Portamento target is not reset with new notes',
	[D.kFT2EnvelopeEscape]: 'Sustain point at end of envelope loop stops the loop after release',
	[D.kFT2Tremor]: 'Txx behaves like in FT2',
	[D.kFT2OutOfRangeDelay]: 'Do not trigger notes with out-of-range note delay',
	[D.kFT2Periods]: 'Use FT2\'s broken period handling',
	[D.kFT2PanWithDelayedNoteOff]: 'Panning command with delayed note-off is ignored',
	[D.kFT2VolColDelay]: 'FT2-style volume column handling if there is a note delay',
	[D.kFT2FinetunePrecision]: 'Round sample finetune to multiples of 8',
	[D.kFT2NoteOffFlags]: 'Fade instrument on note-off when there is no volume envelope; instrument numbers reset note-off status',
	[D.kITMultiSampleInstrumentNumber]: 'Lone instrument number after portamento within multi-sampled instrument sets the target sample\'s settings',
	[D.kRowDelayWithNoteDelay]: 'Note delays next to a row delay are repeated on every row repetition',
	[D.kFT2MODTremoloRampWaveform]: 'Emulate FT2/ProTracker tremolo ramp down / triangle waveform',
	[D.kFT2PortaUpDownMemory]: 'Portamento Up and Down have separate effect memory',
	[D.kST3NoMutedChannels]: 'Do not process any effects on muted S3M channels',
	[D.kST3EffectMemory]: 'Most effects share the same memory',
	[D.kST3PortaSampleChange]: 'Portamento with instrument number applies volume settings of new sample, but not the new sample itself (GUS)',
	[D.kST3VibratoMemory]: 'Do not remember vibrato type in effect memory',
	[D.kST3LimitPeriod]: 'Stop note when reaching the format\'s maximum note frequency',
	[D.KST3PortaAfterArpeggio]: 'Portamento immediately following an arpeggio effect continues at the last arpeggiated note',
	[D.kMODOneShotLoops]: 'ProTracker one-shot loops',
	[D.kMODIgnorePanning]: 'Ignore panning commands',
	[D.kMODSampleSwap]: 'Enable on-the-fly sample swapping',
	[D.kMODOutOfRangeNoteDelay]: 'Out-of-range note delay is played on next row',
	[D.kMODTempoOnSecondTick]: 'Tempo changes are handled on second tick instead of first',
	[D.kFT2PanSustainRelease]: 'If the sustain point of the panning envelope is reached before key-off, it is never released',
	[D.kLegacyReleaseNode]: 'Old volume envelope release node scaling behaviour',
	[D.kOPLBeatingOscillators]: 'Beating OPL oscillators',
	[D.kST3OffsetWithoutInstrument]: 'Notes without instrument use the previous note\'s sample offset',
	[D.kReleaseNodePastSustainBug]: 'Broken release node after sustain end behaviour',
	[D.kFT2NoteDelayWithoutInstr]: 'Delayed instrument-less notes should not recall volume and panning',
	[D.kOPLFlexibleNoteOff]: 'Full control over OPL notes after note-off',
	[D.kITInstrWithNoteOffOldEffects]: 'Instrument number with note-off retriggers envelopes with Old Effects enabled',
	[D.kMIDIVolumeOnNoteOffBug]: 'Reset VST volume on note-off',
	[D.kITDoNotOverrideChannelPan]: 'Instruments / samples with forced panning do not override channel panning for following instruments / samples',
	[D.kITPatternLoopWithJumps]: 'Bxx right of SBx terminates the loop in IT',
	[D.kITDCTBehaviour]: 'Duplicate Sample Check requires same instrument, Duplicate Note Check uses pattern notes for comparison',
	[D.kOPLwithNNA]: 'New Note Action / Duplicate Note Action set to Note Off and Note Fade affect OPL notes like samples',
	[D.kST3RetrigAfterNoteCut]: 'Notes cannot be retriggered after they have been cut',
	[D.kST3SampleSwap]: 'Enable on-the-fly sample swapping (SoundBlaster driver)',
	[D.kOPLRealRetrig]: 'Retrigger (Qxy) affects OPL notes',
	[D.kOPLNoResetAtEnvelopeEnd]: 'Do not reset OPL channel status at end of envelopes',
	[D.kOPLNoteStopWith0Hz]: 'OPL key-off sets note frequency to 0 Hz',
	[D.kOPLNoteOffOnNoteChange]: 'Send OPL key-off when triggering notes',
	[D.kFT2PortaResetDirection]: 'Tone Portamento direction resets after reaching portamento target from below',
	[D.kApplyUpperPeriodLimit]: 'Apply lower frequency limit',
	[D.kApplyOffsetWithoutNote]: 'Offset commands work without a note next to them',
	[D.kITPitchPanSeparation]: 'Pitch / Pan Separation can be overridden by panning commands',
	[D.kImprecisePingPongLoops]: 'Use old imprecise ping-pong loop end calculation',
	[D.kPluginIgnoreTonePortamento]: type => (type === D.MOD_TYPE_XM ? 'Ignore tone portamento and fine pitch slides for instrument plugins'
		: 'Ignore tone portamento for instrument plugins'),
	[D.kST3TonePortaWithAdlibNote]: 'OPL notes with Tone Portamento are delayed until the next row',
	[D.kITResetFilterOnPortaSmpChange]: 'Reset filter on portamento if new note plays a different sample',
	[D.kITInitialNoteMemory]: 'Initial Last Note Memory of each channel is C-0 instead of No Note',
	[D.kPluginDefaultProgramAndBank1]: 'Assume initial plugin MIDI program and bank number is 1',
	[D.kITNoSustainOnPortamento]: 'Portamento after note-off does not re-enable sample sustain loop',
	[D.kITEmptyNoteMapSlotIgnoreCell]: 'Ignore pattern cell completely when trying to play unmapped instrument note',
	[D.kITOffsetWithInstrNumber]: 'Offset command with instrument number recalls offset with last note',
	[D.kContinueSampleWithoutInstr]: 'New note without instrument number does not play looped samples from the start',
	[D.kMIDINotesFromChannelPlugin]: 'MIDI notes can be sent to channel plugins',
	[D.kITDoublePortamentoSlides]: 'Parameters of conflicting volume and effect column portamento commands may overwrite each other',
	[D.kS3MIgnoreCombinedFineSlides]: 'Ignore combined fine slides (Kxy / Lxy)',
	[D.kFT2AutoVibratoAbortSweep]: 'Key-off before auto-vibrato sweep-in is complete resets auto-vibrato depth',
	[D.kLegacyPPQpos]: 'Report inaccurate PPQ position to VST plugins (like OpenMPT 1.31 and older)',
	[D.kLegacyPluginNNABehaviour]: 'Plugin notes with New Note Action set to Continue are affected by note-offs (like OpenMPT 1.31 and older)',
	[D.kITCarryAfterNoteOff]: 'Note-Off status does not influence Envelope Carry behaviour',
	[D.kFT2OffsetMemoryRequiresNote]: 'Offset effect memory is only updated when the command is next to a note',
	[D.kITNoteCutWithPorta]: 'Note Cut (SCx) resets note pitch and interacts with tone portamento + row delay',
	[D.kITVolColNoSlidePropagation]: 'Do not propagate volume column volume slide memory to regular effect column',
	[D.kITStoppedFilterEnvAtStart]: 'Stopped filter envelope is still applied even if its first tick has not been processed yet',
	[D.kITCompatGxxCarryPortaWithIns]: 'Envelope Carry quirk in Compatible Gxx mode with portamento and instrument number',
	[D.kITUpdateSampleGlobalVol]: 'Sample global volume update is also applied on instrument-less notes',
};

export interface PlayBehaviourInfo {
	/** One of D.k*, for {@link SongDocument.setSongProperties} */
	index: number;
	description: string;
	enabled: boolean;
	isDefault: boolean;
	/** False for active switches that the format cannot save. They can only be turned off. */
	isSupported: boolean;
}

/** All switches that matter for the format of a song. */
export function playBehaviours({ snd }: SongDocument): PlayBehaviourInfo[] {
	const type = snd.m_nType, supported = supportedPlayBehaviour(type), defaults = defaultPlayBehaviour(type);
	return Object.entries(DESCRIPTIONS).flatMap(([key, text]) => {
		const index = Number(key), enabled = snd.m_playBehaviour[index] !== 0;
		if(!enabled && !supported[index]) return [];
		return [{
			index, description: typeof text === 'string' ? text : text(type), enabled, isDefault: enabled === Boolean(defaults[index]), isSupported: Boolean(supported[index]),
		}];
	});
}
/** Values that make a song play like a new one of the same format. */
export function defaultPlayBehaviours({ snd }: SongDocument): Record<number, boolean> {
	const defaults = defaultPlayBehaviour(snd.m_nType);
	return Object.fromEntries(Object.keys(DESCRIPTIONS).map(key => [key, Boolean(defaults[Number(key)])]));
}
