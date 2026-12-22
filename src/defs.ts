// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE. TypeScript port of soundlib/Snd_defs.h and soundlib/modcommand.h.

/** Tick count that makes the player advance to the next row */
export const TICKS_ROW_FINISHED = 0xFFFFFFFE;
export const ROWINDEX_INVALID = 0xFFFFFFFF;
export const CHANNELINDEX_INVALID = 0xFFFF;
export const ORDERINDEX_INVALID = 0xFFFF;
export const ORDERINDEX_MAX = 0xFFFF - 1;
export const PATTERNINDEX_INVALID = 0xFFFF;
export const PATTERNINDEX_SKIP = 0xFFFF - 1;
export const PLUGINDEX_INVALID = 0xFF;
export const SAMPLEINDEX_INVALID = 0xFFFF;
export const INSTRUMENTINDEX_INVALID = 0xFFFF;
export const SEQUENCEINDEX_INVALID = 0xFF;
export const MAX_SAMPLE_LENGTH = 0x10000000;
export const MAX_ROWS_PER_MEASURE = 65536;
export const MAX_ROWS_PER_BEAT = 65536;
export const DEFAULT_ROWS_PER_BEAT = 4;
export const DEFAULT_ROWS_PER_MEASURE = 16;
export const MAX_PATTERN_ROWS = 4096;
export const MAX_ORDERS = ORDERINDEX_MAX + 1;
export const MAX_PATTERNS = 4000;
export const MAX_SAMPLES = 4000;
export const MAX_INSTRUMENTS = 256;
export const MAX_MIXPLUGINS = 250;
export const MAX_SEQUENCES = 50;
export const MAX_BASECHANNELS = 192;
export const MAX_CHANNELS = 256;
export const ENVELOPE_MIN = 0;
export const ENVELOPE_MID = 32;
export const ENVELOPE_MAX = 64;
export const MAX_ENVPOINTS = 240;
export const MAX_GLOBAL_VOLUME = 256;
export const MAX_PREAMP = 2000;

// Constants
export const FREQ_FRACBITS = 4;

// Constants
export const MAX_SAMPLENAME = 32;
export const MAX_SAMPLEFILENAME = 22;
export const MAX_INSTRUMENTNAME = 32;
export const MAX_INSTRUMENTFILENAME = 32;
export const MAX_PATTERNNAME = 32;
export const MAX_CHANNELNAME = 20;

// MODTYPE
export const MOD_TYPE_NONE = 0x00;
export const MOD_TYPE_MOD = 0x01;
export const MOD_TYPE_S3M = 0x02;
export const MOD_TYPE_XM = 0x04;
export const MOD_TYPE_MED = 0x08;
export const MOD_TYPE_MTM = 0x10;
export const MOD_TYPE_IT = 0x20;
export const MOD_TYPE_669 = 0x40;
export const MOD_TYPE_ULT = 0x80;
export const MOD_TYPE_STM = 0x100;
export const MOD_TYPE_FAR = 0x200;
export const MOD_TYPE_DTM = 0x400;
export const MOD_TYPE_AMF = 0x800;
export const MOD_TYPE_AMS = 0x1000;
export const MOD_TYPE_DSM = 0x2000;
export const MOD_TYPE_MDL = 0x4000;
export const MOD_TYPE_OKT = 0x8000;
export const MOD_TYPE_MID = 0x10000;
export const MOD_TYPE_DMF = 0x20000;
export const MOD_TYPE_PTM = 0x40000;
export const MOD_TYPE_DBM = 0x80000;
export const MOD_TYPE_MT2 = 0x100000;
export const MOD_TYPE_AMF0 = 0x200000;
export const MOD_TYPE_PSM = 0x400000;
export const MOD_TYPE_J2B = 0x800000;
export const MOD_TYPE_MPT = 0x1000000;
export const MOD_TYPE_IMF = 0x2000000;
export const MOD_TYPE_DIGI = 0x4000000;
export const MOD_TYPE_STP = 0x8000000;
export const MOD_TYPE_PLM = 0x10000000;
export const MOD_TYPE_SFX = 0x20000000;
export const MOD_TYPE_MOD_PC = MOD_TYPE_MOD | MOD_TYPE_XM;

export const ModContainerType = {
	None: 0,
	UMX: 1,
	XPK: 2,
	PP20: 3,
	MMCMP: 4,
	WAV: 5,
	UAX: 6,
	Generic: 7,
} as const;
export type ModContainerType = (typeof ModContainerType)[keyof typeof ModContainerType];

export const AutoSlideCommand = {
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
	NumCommands: 15,
} as const;
export type AutoSlideCommand = (typeof AutoSlideCommand)[keyof typeof AutoSlideCommand];

// ChannelFlags
export const CHN_16BIT = 0x01;
export const CHN_LOOP = 0x02;
export const CHN_PINGPONGLOOP = 0x04;
export const CHN_SUSTAINLOOP = 0x08;
export const CHN_PINGPONGSUSTAIN = 0x10;
export const CHN_PANNING = 0x20;
export const CHN_STEREO = 0x40;
export const CHN_REVERSE = 0x80;
export const CHN_SURROUND = 0x100;
export const CHN_ADLIB = 0x200;
export const CHN_PINGPONGFLAG = 0x80;
export const CHN_MUTE = 0x400;
export const CHN_KEYOFF = 0x800;
export const CHN_NOTEFADE = 0x1000;
export const CHN_WRAPPED_LOOP = 0x2000;
export const CHN_AMIGAFILTER = 0x4000;
export const CHN_FILTER = 0x8000;
export const CHN_VOLUMERAMP = 0x10000;
export const CHN_VIBRATO = 0x20000;
export const CHN_TREMOLO = 0x40000;
export const CHN_PORTAMENTO = 0x80000;
export const CHN_GLISSANDO = 0x100000;
export const CHN_FASTVOLRAMP = 0x200000;
export const CHN_EXTRALOUD = 0x400000;
export const CHN_REVERB = 0x800000;
export const CHN_NOREVERB = 0x1000000;
export const CHN_NOFX = 0x2000000;
export const CHN_SYNCMUTE = 0x4000000;
export const SMP_MODIFIED = 0x2000;
export const SMP_KEEPONDISK = 0x4000;
export const SMP_NODEFAULTVOLUME = 0x8000;

// EnvelopeFlags
export const ENV_ENABLED = 0x01;
export const ENV_LOOP = 0x02;
export const ENV_SUSTAIN = 0x04;
export const ENV_CARRY = 0x08;
export const ENV_FILTER = 0x10;

// InstrumentFlags
export const INS_SETPANNING = 0x01;
export const INS_MUTE = 0x02;

// EnvelopeType
export const ENV_VOLUME = 0;
export const ENV_PANNING = 1;
export const ENV_PITCH = 2;
export const ENV_MAXTYPES = 3;

export const FilterMode = {
	Unchanged: 0xFF,
	LowPass: 0,
	HighPass: 1,
} as const;
export type FilterMode = (typeof FilterMode)[keyof typeof FilterMode];

export const NewNoteAction = {
	NoteCut: 0,
	Continue: 1,
	NoteOff: 2,
	NoteFade: 3,
} as const;
export type NewNoteAction = (typeof NewNoteAction)[keyof typeof NewNoteAction];

export const DuplicateCheckType = {
	None: 0,
	Note: 1,
	Sample: 2,
	Instrument: 3,
	Plugin: 4,
} as const;
export type DuplicateCheckType = (typeof DuplicateCheckType)[keyof typeof DuplicateCheckType];

export const DuplicateNoteAction = {
	NoteCut: 0,
	NoteOff: 1,
	NoteFade: 2,
} as const;
export type DuplicateNoteAction = (typeof DuplicateNoteAction)[keyof typeof DuplicateNoteAction];

// PlayFlags
export const SONG_PATTERNLOOP = 0x01;
export const SONG_STEP = 0x02;
export const SONG_PAUSED = 0x04;
export const SONG_FADINGSONG = 0x08;
export const SONG_ENDREACHED = 0x10;
export const SONG_FIRSTTICK = 0x20;
export const SONG_MPTFILTERMODE = 0x40;
export const SONG_SURROUNDPAN = 0x80;
export const SONG_POSJUMP = 0x100;
export const SONG_BREAKTOROW = 0x200;
export const SONG_POSITIONCHANGED = 0x400;

// SongFlags
export const SONG_FASTPORTAS = 0x01;
export const SONG_FASTVOLSLIDES = 0x02;
export const SONG_ITOLDEFFECTS = 0x04;
export const SONG_ITCOMPATGXX = 0x08;
export const SONG_LINEARSLIDES = 0x10;
export const SONG_EXFILTERRANGE = 0x20;
export const SONG_AMIGALIMITS = 0x40;
export const SONG_S3MOLDVIBRATO = 0x80;
export const SONG_PT_MODE = 0x100;
export const SONG_ISAMIGA = 0x200;
export const SONG_IMPORTED = 0x400;
export const SONG_PLAYALLSONGS = 0x800;
export const SONG_AUTO_TONEPORTA = 0x1000;
export const SONG_AUTO_TONEPORTA_CONT = 0x2000;
export const SONG_AUTO_GLOBALVOL = 0x4000;
export const SONG_AUTO_VIBRATO = 0x8000;
export const SONG_AUTO_TREMOLO = 0x18000;
export const SONG_AUTO_VOLSLIDE_STK = 0x20000;
export const SONG_FORMAT_NO_VOLCOL = 0x40000;

export const OrderTransitionMode = {
	AtPatternEnd: 0,
	AtMeasureEnd: 1,
	AtBeatEnd: 2,
	AtRowEnd: 3,
} as const;
export type OrderTransitionMode = (typeof OrderTransitionMode)[keyof typeof OrderTransitionMode];

// ResamplingMode
export const SRCMODE_NEAREST = 0;
export const SRCMODE_LINEAR = 1;
export const SRCMODE_CUBIC = 2;
export const SRCMODE_SINC8 = 4;
export const SRCMODE_SINC8LP = 3;
export const SRCMODE_DEFAULT = 5;
export const SRCMODE_AMIGA = 0xFF;

// PlugVelocityHandling
export const PLUGIN_VELOCITYHANDLING_CHANNEL = 0;
export const PLUGIN_VELOCITYHANDLING_VOLUME = 1;

// PlugVolumeHandling
export const PLUGIN_VOLUMEHANDLING_MIDI = 0;
export const PLUGIN_VOLUMEHANDLING_DRYWET = 1;
export const PLUGIN_VOLUMEHANDLING_IGNORE = 2;
export const PLUGIN_VOLUMEHANDLING_CUSTOM = 3;
export const PLUGIN_VOLUMEHANDLING_MAX = 4;

// MidiChannel
export const MidiNoChannel = 0;
export const MidiFirstChannel = 1;
export const MidiLastChannel = 16;
export const MidiMappedChannel = 17;

// VibratoType
export const VIB_SINE = 0;
export const VIB_SQUARE = 1;
export const VIB_RAMP_UP = 2;
export const VIB_RAMP_DOWN = 3;
export const VIB_RANDOM = 4;

// PlayBehaviour
export const MSF_COMPATIBLE_PLAY = 0;
export const kMPTOldSwingBehaviour = 1;
export const kMIDICCBugEmulation = 2;
export const kOldMIDIPitchBends = 3;
export const kFT2VolumeRamping = 4;
export const kMODVBlankTiming = 5;
export const kSlidesAtSpeed1 = 6;
export const kPeriodsAreHertz = 7;
export const kTempoClamp = 8;
export const kPerChannelGlobalVolSlide = 9;
export const kPanOverride = 10;
export const kITInstrWithoutNote = 11;
export const kITVolColFinePortamento = 12;
export const kITArpeggio = 13;
export const kITOutOfRangeDelay = 14;
export const kITPortaMemoryShare = 15;
export const kITPatternLoopTargetReset = 16;
export const kITFT2PatternLoop = 17;
export const kITPingPongNoReset = 18;
export const kITEnvelopeReset = 19;
export const kITClearOldNoteAfterCut = 20;
export const kITVibratoTremoloPanbrello = 21;
export const kITTremor = 22;
export const kITRetrigger = 23;
export const kITMultiSampleBehaviour = 24;
export const kITPortaTargetReached = 25;
export const kITPatternLoopBreak = 26;
export const kITOffset = 27;
export const kITSwingBehaviour = 28;
export const kITNNAReset = 29;
export const kITSCxStopsSample = 30;
export const kITEnvelopePositionHandling = 31;
export const kITPortamentoInstrument = 32;
export const kITPingPongMode = 33;
export const kITRealNoteMapping = 34;
export const kITHighOffsetNoRetrig = 35;
export const kITFilterBehaviour = 36;
export const kITNoSurroundPan = 37;
export const kITShortSampleRetrig = 38;
export const kITPortaNoNote = 39;
export const kITFT2DontResetNoteOffOnPorta = 40;
export const kITVolColMemory = 41;
export const kITPortamentoSwapResetsPos = 42;
export const kITEmptyNoteMapSlot = 43;
export const kITFirstTickHandling = 44;
export const kITSampleAndHoldPanbrello = 45;
export const kITClearPortaTarget = 46;
export const kITPanbrelloHold = 47;
export const kITPanningReset = 48;
export const kITPatternLoopWithJumpsOld = 49;
export const kITInstrWithNoteOff = 50;
export const kFT2Arpeggio = 51;
export const kFT2Retrigger = 52;
export const kFT2VolColVibrato = 53;
export const kFT2PortaNoNote = 54;
export const kFT2KeyOff = 55;
export const kFT2PanSlide = 56;
export const kFT2ST3OffsetOutOfRange = 57;
export const kFT2RestrictXCommand = 58;
export const kFT2RetrigWithNoteDelay = 59;
export const kFT2SetPanEnvPos = 60;
export const kFT2PortaIgnoreInstr = 61;
export const kFT2VolColMemory = 62;
export const kFT2LoopE60Restart = 63;
export const kFT2ProcessSilentChannels = 64;
export const kFT2ReloadSampleSettings = 65;
export const kFT2PortaDelay = 66;
export const kFT2Transpose = 67;
export const kFT2PatternLoopWithJumps = 68;
export const kFT2PortaTargetNoReset = 69;
export const kFT2EnvelopeEscape = 70;
export const kFT2Tremor = 71;
export const kFT2OutOfRangeDelay = 72;
export const kFT2Periods = 73;
export const kFT2PanWithDelayedNoteOff = 74;
export const kFT2VolColDelay = 75;
export const kFT2FinetunePrecision = 76;
export const kST3NoMutedChannels = 77;
export const kST3EffectMemory = 78;
export const kST3PortaSampleChange = 79;
export const kST3VibratoMemory = 80;
export const kST3LimitPeriod = 81;
export const KST3PortaAfterArpeggio = 82;
export const kMODOneShotLoops = 83;
export const kMODIgnorePanning = 84;
export const kMODSampleSwap = 85;
export const kFT2NoteOffFlags = 86;
export const kITMultiSampleInstrumentNumber = 87;
export const kRowDelayWithNoteDelay = 88;
export const kFT2MODTremoloRampWaveform = 89;
export const kFT2PortaUpDownMemory = 90;
export const kMODOutOfRangeNoteDelay = 91;
export const kMODTempoOnSecondTick = 92;
export const kFT2PanSustainRelease = 93;
export const kLegacyReleaseNode = 94;
export const kOPLBeatingOscillators = 95;
export const kST3OffsetWithoutInstrument = 96;
export const kReleaseNodePastSustainBug = 97;
export const kFT2NoteDelayWithoutInstr = 98;
export const kOPLFlexibleNoteOff = 99;
export const kITInstrWithNoteOffOldEffects = 100;
export const kMIDIVolumeOnNoteOffBug = 101;
export const kITDoNotOverrideChannelPan = 102;
export const kITPatternLoopWithJumps = 103;
export const kITDCTBehaviour = 104;
export const kOPLwithNNA = 105;
export const kST3RetrigAfterNoteCut = 106;
export const kST3SampleSwap = 107;
export const kOPLRealRetrig = 108;
export const kOPLNoResetAtEnvelopeEnd = 109;
export const kOPLNoteStopWith0Hz = 110;
export const kOPLNoteOffOnNoteChange = 111;
export const kFT2PortaResetDirection = 112;
export const kApplyUpperPeriodLimit = 113;
export const kApplyOffsetWithoutNote = 114;
export const kITPitchPanSeparation = 115;
export const kImprecisePingPongLoops = 116;
export const kPluginIgnoreTonePortamento = 117;
export const kST3TonePortaWithAdlibNote = 118;
export const kITResetFilterOnPortaSmpChange = 119;
export const kITInitialNoteMemory = 120;
export const kPluginDefaultProgramAndBank1 = 121;
export const kITNoSustainOnPortamento = 122;
export const kITEmptyNoteMapSlotIgnoreCell = 123;
export const kITOffsetWithInstrNumber = 124;
export const kContinueSampleWithoutInstr = 125;
export const kMIDINotesFromChannelPlugin = 126;
export const kITDoublePortamentoSlides = 127;
export const kS3MIgnoreCombinedFineSlides = 128;
export const kFT2AutoVibratoAbortSweep = 129;
export const kLegacyPPQpos = 130;
export const kLegacyPluginNNABehaviour = 131;
export const kITCarryAfterNoteOff = 132;
export const kFT2OffsetMemoryRequiresNote = 133;
export const kITNoteCutWithPorta = 134;
export const kITVolColNoSlidePropagation = 135;
export const kITStoppedFilterEnvAtStart = 136;
export const kITCompatGxxCarryPortaWithIns = 137;
export const kITUpdateSampleGlobalVol = 138;
export const kMaxPlayBehaviours = 139;

export const MAX_TICKS_PER_ROW = 65536;


// Constants
export const NOTE_NONE = 0;
export const NOTE_MIN = 1;
export const NOTE_MAX = 128;
export const NOTE_MIDDLEC = (5 * 12 + NOTE_MIN);
export const NOTE_KEYOFF = 0xFF;
export const NOTE_NOTECUT = 0xFE;
export const NOTE_FADE = 0xFD;
export const NOTE_PC = 0xFC;
export const NOTE_PCS = 0xFB;
export const NOTE_MIN_SPECIAL = NOTE_PCS;
export const NOTE_MAX_SPECIAL = NOTE_KEYOFF;

// VolumeCommand
export const VOLCMD_NONE = 0;
export const VOLCMD_VOLUME = 1;
export const VOLCMD_PANNING = 2;
export const VOLCMD_VOLSLIDEUP = 3;
export const VOLCMD_VOLSLIDEDOWN = 4;
export const VOLCMD_FINEVOLUP = 5;
export const VOLCMD_FINEVOLDOWN = 6;
export const VOLCMD_VIBRATOSPEED = 7;
export const VOLCMD_VIBRATODEPTH = 8;
export const VOLCMD_PANSLIDELEFT = 9;
export const VOLCMD_PANSLIDERIGHT = 10;
export const VOLCMD_TONEPORTAMENTO = 11;
export const VOLCMD_PORTAUP = 12;
export const VOLCMD_PORTADOWN = 13;
export const VOLCMD_PLAYCONTROL = 14;
export const VOLCMD_OFFSET = 15;
export const MAX_VOLCMDS = 16;

// EffectCommand
export const CMD_NONE = 0;
export const CMD_ARPEGGIO = 1;
export const CMD_PORTAMENTOUP = 2;
export const CMD_PORTAMENTODOWN = 3;
export const CMD_TONEPORTAMENTO = 4;
export const CMD_VIBRATO = 5;
export const CMD_TONEPORTAVOL = 6;
export const CMD_VIBRATOVOL = 7;
export const CMD_TREMOLO = 8;
export const CMD_PANNING8 = 9;
export const CMD_OFFSET = 10;
export const CMD_VOLUMESLIDE = 11;
export const CMD_POSITIONJUMP = 12;
export const CMD_VOLUME = 13;
export const CMD_PATTERNBREAK = 14;
export const CMD_RETRIG = 15;
export const CMD_SPEED = 16;
export const CMD_TEMPO = 17;
export const CMD_TREMOR = 18;
export const CMD_MODCMDEX = 19;
export const CMD_S3MCMDEX = 20;
export const CMD_CHANNELVOLUME = 21;
export const CMD_CHANNELVOLSLIDE = 22;
export const CMD_GLOBALVOLUME = 23;
export const CMD_GLOBALVOLSLIDE = 24;
export const CMD_KEYOFF = 25;
export const CMD_FINEVIBRATO = 26;
export const CMD_PANBRELLO = 27;
export const CMD_XFINEPORTAUPDOWN = 28;
export const CMD_PANNINGSLIDE = 29;
export const CMD_SETENVPOSITION = 30;
export const CMD_MIDI = 31;
export const CMD_SMOOTHMIDI = 32;
export const CMD_DELAYCUT = 33;
export const CMD_XPARAM = 34;
export const CMD_FINETUNE = 35;
export const CMD_FINETUNE_SMOOTH = 36;
export const CMD_DUMMY = 37;
export const CMD_NOTESLIDEUP = 38;
export const CMD_NOTESLIDEDOWN = 39;
export const CMD_NOTESLIDEUPRETRIG = 40;
export const CMD_NOTESLIDEDOWNRETRIG = 41;
export const CMD_REVERSEOFFSET = 42;
export const CMD_DBMECHO = 43;
export const CMD_OFFSETPERCENTAGE = 44;
export const CMD_DIGIREVERSESAMPLE = 45;
export const CMD_VOLUME8 = 46;
export const CMD_HMN_MEGA_ARP = 47;
export const CMD_MED_SYNTH_JUMP = 48;
export const CMD_AUTO_VOLUMESLIDE = 49;
export const CMD_AUTO_PORTAUP = 50;
export const CMD_AUTO_PORTADOWN = 51;
export const CMD_AUTO_PORTAUP_FINE = 52;
export const CMD_AUTO_PORTADOWN_FINE = 53;
export const CMD_AUTO_PORTAMENTO_FC = 54;
export const CMD_TONEPORTA_DURATION = 55;
export const CMD_VOLUMEDOWN_DURATION = 56;
export const CMD_VOLUMEDOWN_ETX = 57;
export const MAX_EFFECTS = 58;

export const EffectType = {
	Normal: 0,
	Global: 1,
	Volume: 2,
	Panning: 3,
	Pitch: 4,
	NumTypes: 5,
} as const;
export type EffectType = (typeof EffectType)[keyof typeof EffectType];

export const CHN_SAMPLEFLAGS = CHN_16BIT | CHN_LOOP | CHN_PINGPONGLOOP | CHN_SUSTAINLOOP | CHN_PINGPONGSUSTAIN | CHN_PANNING | CHN_STEREO | CHN_PINGPONGFLAG | CHN_REVERSE | CHN_SURROUND | CHN_ADLIB;
export const CHN_CHANNELFLAGS = ~CHN_SAMPLEFLAGS | CHN_SURROUND;
export const ENV_RELEASE_NODE_UNSET = 0xFF;
export const NOT_YET_RELEASED = -1;
export const TEMPO_FRACT = 10000;

// Mixer.h
export const MIXBUFFERSIZE = 512;
export const VOLUMERAMPPRECISION = 12;
export const MIXING_ATTENUATION = 4;
export const MIXING_FILTER_PRECISION = 24;
export const MIXING_SCALEF = 134217728;
export const MIXING_CLIP = 0x7FFFFFF;

// SoundFilePlayConfig.h
export const MixLevels = {
	Original: 0,
	v1_17RC1: 1,
	v1_17RC2: 2,
	v1_17RC3: 3,
	Compatible: 4,
	CompatibleFT2: 5,
} as const;
export const PanningMode = {
	Undetermined: 0,
	SoftPanning: 1,
	NoSoftPanning: 2,
	FT2Panning: 3,
} as const;
export const TempoMode = {
	Classic: 0,
	Alternative: 1,
	Modern: 2,
} as const;
