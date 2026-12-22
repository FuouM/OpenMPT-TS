// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// Compatibility flags of the original trackers, from soundlib/Sndfile.cpp.

import * as D from './defs.ts';

const IT_BEHAVIOUR: readonly number[] = [
	D.MSF_COMPATIBLE_PLAY,
	D.kPeriodsAreHertz,
	D.kTempoClamp,
	D.kPerChannelGlobalVolSlide,
	D.kPanOverride,
	D.kITInstrWithoutNote,
	D.kITVolColFinePortamento,
	D.kITArpeggio,
	D.kITOutOfRangeDelay,
	D.kITPortaMemoryShare,
	D.kITPatternLoopTargetReset,
	D.kITFT2PatternLoop,
	D.kITPingPongNoReset,
	D.kITEnvelopeReset,
	D.kITClearOldNoteAfterCut,
	D.kITVibratoTremoloPanbrello,
	D.kITTremor,
	D.kITRetrigger,
	D.kITMultiSampleBehaviour,
	D.kITPortaTargetReached,
	D.kITPatternLoopBreak,
	D.kITOffset,
	D.kITSwingBehaviour,
	D.kITNNAReset,
	D.kITSCxStopsSample,
	D.kITEnvelopePositionHandling,
	D.kITPortamentoInstrument,
	D.kITPingPongMode,
	D.kITRealNoteMapping,
	D.kITHighOffsetNoRetrig,
	D.kITFilterBehaviour,
	D.kITNoSurroundPan,
	D.kITShortSampleRetrig,
	D.kITPortaNoNote,
	D.kITFT2DontResetNoteOffOnPorta,
	D.kITVolColMemory,
	D.kITPortamentoSwapResetsPos,
	D.kITEmptyNoteMapSlot,
	D.kITFirstTickHandling,
	D.kITSampleAndHoldPanbrello,
	D.kITClearPortaTarget,
	D.kITPanbrelloHold,
	D.kITPanningReset,
	D.kITPatternLoopWithJumps,
	D.kITInstrWithNoteOff,
	D.kITMultiSampleInstrumentNumber,
	D.kRowDelayWithNoteDelay,
	D.kITInstrWithNoteOffOldEffects,
	D.kITDoNotOverrideChannelPan,
	D.kITDCTBehaviour,
	D.kITPitchPanSeparation,
	D.kITResetFilterOnPortaSmpChange,
	D.kITInitialNoteMemory,
	D.kITNoSustainOnPortamento,
	D.kITEmptyNoteMapSlotIgnoreCell,
	D.kITOffsetWithInstrNumber,
	D.kITDoublePortamentoSlides,
	D.kITCarryAfterNoteOff,
	D.kITNoteCutWithPorta,
	D.kITVolColNoSlidePropagation,
	D.kITStoppedFilterEnvAtStart,
	D.kITCompatGxxCarryPortaWithIns,
	D.kITUpdateSampleGlobalVol,
];

/** Active by default in modules made with OpenMPT itself. */
const MPT_DEFAULT_BEHAVIOUR: readonly number[] = [
	D.kPeriodsAreHertz,
	D.kPerChannelGlobalVolSlide,
	D.kPanOverride,
	D.kITArpeggio,
	D.kITPortaMemoryShare,
	D.kITPatternLoopTargetReset,
	D.kITFT2PatternLoop,
	D.kITPingPongNoReset,
	D.kITClearOldNoteAfterCut,
	D.kITVibratoTremoloPanbrello,
	D.kITMultiSampleBehaviour,
	D.kITPortaTargetReached,
	D.kITPatternLoopBreak,
	D.kITSwingBehaviour,
	D.kITSCxStopsSample,
	D.kITEnvelopePositionHandling,
	D.kITPingPongMode,
	D.kITRealNoteMapping,
	D.kITPortaNoNote,
	D.kITVolColMemory,
	D.kITFirstTickHandling,
	D.kITClearPortaTarget,
	D.kITSampleAndHoldPanbrello,
	D.kITPanbrelloHold,
	D.kITPanningReset,
	D.kITInstrWithNoteOff,
	D.kOPLFlexibleNoteOff,
	D.kITDoNotOverrideChannelPan,
	D.kITDCTBehaviour,
	D.kOPLwithNNA,
	D.kITPitchPanSeparation,
];

const XM_BEHAVIOUR: readonly number[] = [
	D.MSF_COMPATIBLE_PLAY,
	D.kFT2VolumeRamping,
	D.kTempoClamp,
	D.kPerChannelGlobalVolSlide,
	D.kPanOverride,
	D.kITFT2PatternLoop,
	D.kITFT2DontResetNoteOffOnPorta,
	D.kFT2Arpeggio,
	D.kFT2Retrigger,
	D.kFT2VolColVibrato,
	D.kFT2PortaNoNote,
	D.kFT2KeyOff,
	D.kFT2PanSlide,
	D.kFT2ST3OffsetOutOfRange,
	D.kFT2RestrictXCommand,
	D.kFT2RetrigWithNoteDelay,
	D.kFT2SetPanEnvPos,
	D.kFT2PortaIgnoreInstr,
	D.kFT2VolColMemory,
	D.kFT2LoopE60Restart,
	D.kFT2ProcessSilentChannels,
	D.kFT2ReloadSampleSettings,
	D.kFT2PortaDelay,
	D.kFT2Transpose,
	D.kFT2PatternLoopWithJumps,
	D.kFT2PortaTargetNoReset,
	D.kFT2EnvelopeEscape,
	D.kFT2Tremor,
	D.kFT2OutOfRangeDelay,
	D.kFT2Periods,
	D.kFT2PanWithDelayedNoteOff,
	D.kFT2VolColDelay,
	D.kFT2FinetunePrecision,
	D.kFT2NoteOffFlags,
	D.kRowDelayWithNoteDelay,
	D.kFT2MODTremoloRampWaveform,
	D.kFT2PortaUpDownMemory,
	D.kFT2PanSustainRelease,
	D.kFT2NoteDelayWithoutInstr,
	D.kFT2PortaResetDirection,
	D.kFT2AutoVibratoAbortSweep,
	D.kFT2OffsetMemoryRequiresNote,
];

const S3M_BEHAVIOUR: readonly number[] = [
	D.MSF_COMPATIBLE_PLAY,
	D.kTempoClamp,
	D.kPanOverride,
	D.kITPanbrelloHold,
	D.kFT2ST3OffsetOutOfRange,
	D.kST3NoMutedChannels,
	D.kST3PortaSampleChange,
	D.kST3EffectMemory,
	D.kST3VibratoMemory,
	D.KST3PortaAfterArpeggio,
	D.kRowDelayWithNoteDelay,
	D.kST3OffsetWithoutInstrument,
	D.kST3RetrigAfterNoteCut,
	D.kST3SampleSwap,
	D.kOPLNoteOffOnNoteChange,
	D.kApplyUpperPeriodLimit,
	D.kST3TonePortaWithAdlibNote,
	D.kS3MIgnoreCombinedFineSlides,
];

const MOD_BEHAVIOUR: readonly number[] = [
	D.kMODVBlankTiming,
	D.kMODOneShotLoops,
	D.kMODIgnorePanning,
	D.kMODSampleSwap,
	D.kMODOutOfRangeNoteDelay,
	D.kMODTempoOnSecondTick,
	D.kRowDelayWithNoteDelay,
	D.kFT2MODTremoloRampWaveform,
];

/** All quirks that a format can have; switched on if the module was made with the original tracker. */
export function supportedPlayBehaviour(type: number): Uint8Array {
	const set = new Uint8Array(D.kMaxPlayBehaviours);
	const list = type & (D.MOD_TYPE_IT | D.MOD_TYPE_MPT) ? IT_BEHAVIOUR : type === D.MOD_TYPE_XM ? XM_BEHAVIOUR
		: type === D.MOD_TYPE_S3M ? S3M_BEHAVIOUR : MOD_BEHAVIOUR;
	for(const b of list) set[b] = 1;
	if(type === D.MOD_TYPE_MPT) set[D.kOPLFlexibleNoteOff] = set[D.kOPLwithNNA] = set[D.kOPLNoteOffOnNoteChange] = 1;
	return set;
}

/** Quirks that are active unless a loader decides otherwise. */
export function defaultPlayBehaviour(type: number): Uint8Array {
	const set = supportedPlayBehaviour(type);
	if(type === D.MOD_TYPE_S3M) {
		set[D.kST3SampleSwap] = 0;
		set[D.kS3MIgnoreCombinedFineSlides] = 0;
	} else if(type === D.MOD_TYPE_XM) {
		set[D.kFT2VolumeRamping] = 0;
	} else if(type === D.MOD_TYPE_MOD) {
		set.fill(0);
		set[D.kRowDelayWithNoteDelay] = 1;
	} else if(type === D.MOD_TYPE_MPT) {
		set.fill(0);
		for(const b of MPT_DEFAULT_BEHAVIOUR) set[b] = 1;
	}
	return set;
}
