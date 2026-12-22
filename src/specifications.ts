// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/mod_specifications.cpp.

import * as D from './defs.ts';

/** Limits and features of a module format that can be written. */
export interface ModSpecifications {
	readonly type: number;
	readonly fileExtension: string;
	readonly noteMin: number;
	readonly noteMax: number;
	readonly patternsMax: number;
	readonly ordersMax: number;
	readonly sequencesMax: number;
	readonly channelsMin: number;
	readonly channelsMax: number;
	/** Tempo limits in BPM */
	readonly tempoMin: number;
	readonly tempoMax: number;
	readonly speedMin: number;
	readonly speedMax: number;
	readonly patternRowsMin: number;
	readonly patternRowsMax: number;
	readonly modNameLengthMax: number;
	readonly sampleNameLengthMax: number;
	readonly sampleFilenameLengthMax: number;
	readonly instrNameLengthMax: number;
	readonly instrFilenameLengthMax: number;
	/** 0 = unlimited or no comments */
	readonly commentLineLengthMax: number;
	readonly samplesMax: number;
	readonly instrumentsMax: number;
	readonly defaultMixLevels: number;
	/** Supported SONG_* flags */
	readonly songFlags: number;
	readonly MIDIMappingDirectivesMax: number;
	/** 0 = no envelopes */
	readonly envelopePointsMax: number;
	readonly hasNoteCut: boolean;
	readonly hasNoteOff: boolean;
	readonly hasNoteFade: boolean;
	readonly hasReleaseNode: boolean;
	readonly hasComments: boolean;
	/** "+++" order items */
	readonly hasIgnoreIndex: boolean;
	/** "---" order items */
	readonly hasStopIndex: boolean;
	readonly hasRestartPos: boolean;
	readonly supportsPlugins: boolean;
	readonly hasPatternSignatures: boolean;
	readonly hasPatternNames: boolean;
	readonly hasArtistName: boolean;
	readonly hasDefaultResampling: boolean;
	readonly hasFractionalTempo: boolean;
	/** Effect letter of every command, '?' if it is not supported */
	readonly commands: string;
	/** Letter of every volume column command, '?' if it is not supported */
	readonly volcommands: string;
}

const MOD: ModSpecifications = {
	type: D.MOD_TYPE_MOD,
	fileExtension: 'mod',
	noteMin: 25,
	noteMax: 108,
	patternsMax: 128,
	ordersMax: 128,
	sequencesMax: 1,
	channelsMin: 1,
	channelsMax: 99,
	tempoMin: 32,
	tempoMax: 255,
	speedMin: 1,
	speedMax: 31,
	patternRowsMin: 64,
	patternRowsMax: 64,
	modNameLengthMax: 20,
	sampleNameLengthMax: 22,
	sampleFilenameLengthMax: 0,
	instrNameLengthMax: 0,
	instrFilenameLengthMax: 0,
	commentLineLengthMax: 0,
	samplesMax: 31,
	instrumentsMax: 0,
	defaultMixLevels: D.MixLevels.Compatible,
	songFlags: D.SONG_PT_MODE | D.SONG_AMIGALIMITS | D.SONG_ISAMIGA | D.SONG_FORMAT_NO_VOLCOL,
	MIDIMappingDirectivesMax: 0,
	envelopePointsMax: 0,
	hasNoteCut: false,
	hasNoteOff: false,
	hasNoteFade: false,
	hasReleaseNode: false,
	hasComments: false,
	hasIgnoreIndex: false,
	hasStopIndex: false,
	hasRestartPos: true,
	supportsPlugins: false,
	hasPatternSignatures: false,
	hasPatternNames: false,
	hasArtistName: false,
	hasDefaultResampling: false,
	hasFractionalTempo: false,
	commands: ' 0123456789ABCD?FF?E??????????????????????????????????????',
	volcommands: ' ???????????????',
};

const S3M: ModSpecifications = {
	...MOD,
	type: D.MOD_TYPE_S3M,
	fileExtension: 's3m',
	noteMin: 13,
	patternsMax: 100,
	ordersMax: 255,
	channelsMax: 32,
	tempoMin: 33,
	speedMax: 255,
	modNameLengthMax: 27,
	sampleNameLengthMax: 27,
	sampleFilenameLengthMax: 12,
	samplesMax: 99,
	songFlags: D.SONG_FASTVOLSLIDES | D.SONG_AMIGALIMITS | D.SONG_S3MOLDVIBRATO,
	hasNoteCut: true,
	hasIgnoreIndex: true,
	hasStopIndex: true,
	hasRestartPos: false,
	commands: ' JFEGHLKRXODB?CQATI?SMNVW?U?????????? ????????????????????',
	volcommands: ' vp?????????????',
};

const XM: ModSpecifications = {
	...MOD,
	type: D.MOD_TYPE_XM,
	fileExtension: 'xm',
	noteMin: 13,
	patternsMax: 256,
	ordersMax: 255,
	channelsMax: 32,
	tempoMax: 1000,
	patternRowsMin: 1,
	patternRowsMax: 256,
	instrNameLengthMax: 22,
	samplesMax: 128 * 16, // 16 per instrument
	instrumentsMax: 128,
	defaultMixLevels: D.MixLevels.CompatibleFT2,
	songFlags: D.SONG_LINEARSLIDES,
	envelopePointsMax: 12,
	hasNoteOff: true,
	commands: ' 0123456789ABCDRFFTE???GHK??XPL??????W????????????????????',
	volcommands: ' vpcdabuhlrg????',
};

const IT: ModSpecifications = {
	...MOD,
	type: D.MOD_TYPE_IT,
	fileExtension: 'it',
	noteMin: 1,
	noteMax: 120,
	patternsMax: 200,
	ordersMax: 256,
	channelsMax: 64,
	speedMax: 255,
	patternRowsMin: 32,
	patternRowsMax: 200,
	modNameLengthMax: 25,
	sampleNameLengthMax: 25,
	sampleFilenameLengthMax: 12,
	instrNameLengthMax: 25,
	instrFilenameLengthMax: 12,
	commentLineLengthMax: 75,
	samplesMax: 99,
	instrumentsMax: 99,
	songFlags: D.SONG_LINEARSLIDES | D.SONG_ITOLDEFFECTS | D.SONG_ITCOMPATGXX,
	envelopePointsMax: 25,
	hasNoteCut: true,
	hasNoteOff: true,
	hasNoteFade: true,
	hasComments: true,
	hasIgnoreIndex: true,
	hasStopIndex: true,
	hasRestartPos: false,
	commands: ' JFEGHLKRXODB?CQATI?SMNVW?UY?P?Z????? ????????????????????',
	volcommands: ' vpcdab?h??gfe??',
};

/** Specifications of all formats that can be written. The `Ex` variants use the extensions of OpenMPT. */
export const ModSpecs = {
	mod: MOD,
	s3m: S3M,
	s3mEx: {
		...S3M,
		songFlags: D.SONG_FASTVOLSLIDES | D.SONG_AMIGALIMITS,
		commands: ' JFEGHLKRXODB?CQATI?SMNVW?UY?P?Z????? ????????????????????',
	} as ModSpecifications,
	xm: XM,
	xmEx: {
		...XM,
		channelsMax: 128,
		patternRowsMax: 1024,
		samplesMax: D.MAX_SAMPLES - 1,
		instrumentsMax: 255,
		songFlags: D.SONG_LINEARSLIDES | D.SONG_EXFILTERRANGE,
		MIDIMappingDirectivesMax: 200,
		hasComments: true,
		supportsPlugins: true,
		hasPatternNames: true,
		hasArtistName: true,
		commands: ' 0123456789ABCDRFFTE???GHK?YXPLZ\\?#??W????????????????????',
	} as ModSpecifications,
	it: IT,
	itEx: {
		...IT,
		patternsMax: 240,
		channelsMax: 127,
		tempoMax: 512,
		patternRowsMin: 1,
		patternRowsMax: 1024,
		samplesMax: 3999,
		instrumentsMax: 255,
		songFlags: D.SONG_LINEARSLIDES | D.SONG_EXFILTERRANGE | D.SONG_ITOLDEFFECTS | D.SONG_ITCOMPATGXX,
		MIDIMappingDirectivesMax: 200,
		supportsPlugins: true,
		hasPatternNames: true,
		hasArtistName: true,
		commands: ' JFEGHLKRXODB?CQATI?SMNVW?UY?P?Z\\?#?? ????????????????????',
	} as ModSpecifications,
	mptm: {
		...IT,
		type: D.MOD_TYPE_MPT,
		fileExtension: 'mptm',
		patternsMax: 4000,
		ordersMax: 4000,
		sequencesMax: D.MAX_SEQUENCES,
		channelsMax: 127,
		tempoMax: 1000,
		patternRowsMin: 1,
		patternRowsMax: 1024,
		commentLineLengthMax: 0,
		samplesMax: 3999,
		instrumentsMax: 255,
		defaultMixLevels: D.MixLevels.v1_17RC3,
		songFlags: D.SONG_LINEARSLIDES | D.SONG_EXFILTERRANGE | D.SONG_ITOLDEFFECTS | D.SONG_ITCOMPATGXX,
		MIDIMappingDirectivesMax: 200,
		envelopePointsMax: D.MAX_ENVPOINTS,
		hasReleaseNode: true,
		hasRestartPos: true,
		supportsPlugins: true,
		hasPatternSignatures: true,
		hasPatternNames: true,
		hasArtistName: true,
		hasDefaultResampling: true,
		hasFractionalTempo: true,
		commands: ' JFEGHLKRXODB?CQATI?SMNVW?UY?P?Z\\:#+*?????????????????????',
		volcommands: ' vpcdabuh??gfe?o',
	} as ModSpecifications,
} as const;

/** Specifications for a module type, using the extended variants (CSoundFile::GetModSpecifications). */
export function specificationsOf(type: number): ModSpecifications {
	switch(type) {
	case D.MOD_TYPE_MPT: return ModSpecs.mptm;
	case D.MOD_TYPE_IT: return ModSpecs.itEx;
	case D.MOD_TYPE_XM: return ModSpecs.xmEx;
	case D.MOD_TYPE_S3M: return ModSpecs.s3mEx;
	default: return ModSpecs.mod;
	}
}

/** Finds the module type of a file extension, with or without a leading dot. */
export function extensionToType(ext: string): number {
	ext = ext.replace(/^\./, '').toLowerCase();
	return Object.values(ModSpecs).find(spec => spec.fileExtension === ext)?.type ?? D.MOD_TYPE_NONE;
}

export function hasNote(specs: ModSpecifications, note: number): boolean {
	if(note === D.NOTE_NONE || (note >= specs.noteMin && note <= specs.noteMax)) return true;
	switch(note) {
	case D.NOTE_NOTECUT: return specs.hasNoteCut;
	case D.NOTE_KEYOFF: return specs.hasNoteOff;
	case D.NOTE_FADE: return specs.hasNoteFade;
	case D.NOTE_PC:
	case D.NOTE_PCS: return specs.type === D.MOD_TYPE_MPT;
	default: return false;
	}
}

/** Letter of an effect in the pattern editor of the format, or '?' if the effect is not supported. */
export const effectLetter = (specs: ModSpecifications, command: number): string => specs.commands[command] ?? '?';
export const volEffectLetter = (specs: ModSpecifications, volcmd: number): string => specs.volcommands[volcmd] ?? '?';
/** Letter of a volume column command, regardless of the format. */
export const genericVolEffectLetter = (volcmd: number): string => ' vpcdabuhlrgfe:o'[volcmd] ?? '?';
export const hasCommand = (specs: ModSpecifications, command: number): boolean => effectLetter(specs, command) !== '?';
export const hasVolCommand = (specs: ModSpecifications, volcmd: number): boolean => volEffectLetter(specs, volcmd) !== '?';
