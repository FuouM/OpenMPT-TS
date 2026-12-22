// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of mptrack/ModConvert.cpp and the conversion functions of soundlib/ModSample.cpp,
// soundlib/ModInstrument.cpp and soundlib/ModSequence.cpp.

import { defaultPlayBehaviour, supportedPlayBehaviour } from '../behaviour.ts';
import * as D from '../defs.ts';
import { type InstrumentEnvelope, ModInstrument } from '../instrument.ts';
import { setupMODPanning } from '../loaders/modtools.ts';
import { ModCommand, type Pattern } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { RowVisitor } from '../rowvisitor.ts';
import type { ModSample } from '../sample.ts';
import type { ModSequence } from '../sequence.ts';
import { hasCommand, type ModSpecifications, specificationsOf } from '../specifications.ts';
import { clamp, muldivr, toInt8 } from '../util.ts';
import { convertCommand } from './commands.ts';

const { MOD_TYPE_MOD: MOD, MOD_TYPE_S3M: S3M, MOD_TYPE_XM: XM, MOD_TYPE_IT: IT, MOD_TYPE_MPT: MPT } = D;

const WARNINGS = {
	// Pattern warnings
	resizedPatterns: 'Some patterns have been resized to 64 rows.',
	restartPos: 'Restart position is not supported by the new format.',
	patternSignatures: 'Pattern-specific time signatures are not supported by the new format.',
	channelVolSurround: 'Channel volume and surround are not supported by the new format.',
	channelPanning: 'Channel panning is not supported by the new format.',
	orderListTrimmed: 'Order list has been trimmed.',
	sequenceTooLong: 'Some sequences could not be merged because they are too long.',
	sharedPatterns: 'Position jumps might be broken in patterns that have been used in several sequences.',
	// Sample warnings
	sampleBidiLoops: 'Sample bidi loops are not supported by the new format.',
	sampleSustainLoops: 'New format doesn\'t support sample sustain loops.',
	sampleAutoVibrato: 'New format doesn\'t support sample autovibrato.',
	modSampleFrequency: 'Sample C-5 frequencies will be lost.',
	mod31Samples: 'Samples above 31 will be lost when saving as MOD.',
	adlibInstruments: 'OPL instruments are not supported by this format.',
	// Instrument warnings
	instrumentsToSamples: 'All instruments have been converted to samples.',
	trimmedEnvelopes: 'Instrument envelopes have been shortened.',
	instrumentSustainLoops: 'Sustain loops were converted to sustain points.',
	instrumentTuning: 'Instrument tunings will be lost.',
	pitchToTempoLock: 'Pitch / Tempo Lock instrument property is not supported by the new format.',
	brokenNoteMap: 'Instrument Note Mapping is not supported by the new format.',
	releaseNode: 'Instrument envelope release nodes are not supported by the new format.',
	filterVariation: 'Random filter variation is not supported by the new format.',
	// General warnings
	modGlobalVars: 'Default speed, tempo and global volume will be lost.',
	linearSlides: 'Linear Frequency Slides not supported by the new format.',
	editHistory: 'Edit history will not be saved in the new format.',
	mixmode: 'The mix levels should be "Compatible" in legacy formats.',
	volRamp: 'Fasttracker 2 compatible super soft volume ramping gets lost when converting XM files to another type.',
	globalVolumeNotSupported: 'Default global volume is not supported by the new format.',
	resamplingMode: 'Song-specific resampling mode is not supported by the new format.',
	fractionalTempo: 'Fractional tempo is not supported by the new format.',
} as const;
type Warnings = Set<keyof typeof WARNINGS>;

/** Song position limit when searching the ends of the subsongs. */
const MAX_SUBSONG_SECONDS = 24 * 60 * 60;

/** Translates sample properties between two formats (ModSample::Convert). */
export function convertSample(smp: ModSample, fromType: number, toType: number): void {
	smp.setFlag(D.CHN_REVERSE, false);
	// Convert between frequency and transpose values if necessary. The middle C of MODs is PAL, while the conversion assumes NTSC like FT2.
	if(!(toType & (MOD | XM)) && fromType & (MOD | XM)) {
		smp.transposeToFrequency();
		smp.RelativeTone = smp.nFineTune = 0;
		if(fromType === MOD) smp.nC5Speed = muldivr(smp.nC5Speed, 8287, 8363);
	} else if(toType & (MOD | XM) && !(fromType & (MOD | XM))) {
		if(toType === MOD) smp.nC5Speed = muldivr(smp.nC5Speed, 8363, 8287);
		smp.frequencyToTranspose();
	}
	if(toType === MOD) {
		if(smp.RelativeTone === -1 && smp.nFineTune === 0) smp.nFineTune = -128;
		smp.RelativeTone = 0;
		smp.nFineTune &= ~0x0F;
	}

	if(toType & (MOD | S3M)) {
		smp.setFlag(D.CHN_PINGPONGLOOP | D.CHN_PANNING, false);
		smp.nVibDepth = smp.nVibRate = smp.nVibSweep = 0;
		smp.nVibType = D.VIB_SINE;
	}
	if(toType & (MOD | XM | S3M)) {
		smp.nGlobalVol = 64;
		if(smp.uFlags & D.CHN_SUSTAINLOOP) {
			// This may overwrite a normal loop, but sustain loops have precedence anyway.
			smp.nLoopStart = smp.nSustainStart;
			smp.nLoopEnd = smp.nSustainEnd;
			smp.setFlag(D.CHN_LOOP);
			smp.setFlag(D.CHN_PINGPONGLOOP, (smp.uFlags & D.CHN_PINGPONGSUSTAIN) !== 0);
		}
		smp.nSustainStart = smp.nSustainEnd = 0;
		smp.setFlag(D.CHN_SUSTAINLOOP | D.CHN_PINGPONGSUSTAIN, false);
	}

	// All XM samples have default panning, and XM's autovibrato settings are rather limited.
	if(toType & XM) {
		if(!(smp.uFlags & D.CHN_PANNING)) {
			smp.setFlag(D.CHN_PANNING);
			smp.nPan = 128;
		}
		smp.nVibDepth = Math.min(smp.nVibDepth, 15);
		smp.nVibRate = Math.min(smp.nVibRate, 63);
	}
	// Autovibrato sweep setting is inverse in XM (0 = "no sweep") and IT (0 = "no vibrato")
	if((fromType & XM && toType & (IT | MPT)) || (toType & XM && fromType & (IT | MPT))) {
		if(smp.nVibRate !== 0 && smp.nVibDepth !== 0) {
			smp.nVibSweep = smp.nVibSweep !== 0 ? Math.min(muldivr(smp.nVibDepth, 256, smp.nVibSweep), 255) : 255;
		}
	}
	if(toType === IT && smp.nVibType === D.VIB_RAMP_UP) smp.nVibType = D.VIB_RAMP_DOWN;
	else if(toType === XM && smp.nVibType === D.VIB_RANDOM) smp.nVibType = D.VIB_SINE;

	if(toType !== MPT) smp.setFlag(D.SMP_KEEPONDISK, false);

	if(smp.uFlags & D.CHN_ADLIB) {
		if(!(toType & (S3M | MPT))) {
			smp.SetAdlib(false);
		} else if(toType === S3M) {
			// No support for OPL3 waveforms in S3M
			smp.adlib[8] &= 0x03;
			smp.adlib[9] &= 0x03;
		}
	}
}

/** Translates instrument properties between two formats (ModInstrument::Convert). */
export function convertInstrument(ins: ModInstrument, fromType: number, toType: number): void {
	const { VolEnv } = ins;
	ins.synthScripts = [];
	if(toType & XM) {
		for(let i = 0; i < 128; i++) ins.NoteMap[i] = D.NOTE_MIN + i;
		ins.PitchEnv.setFlag(D.ENV_ENABLED | D.ENV_FILTER, false);
		ins.dwFlags &= ~D.INS_SETPANNING;
		ins.nIFC &= 0x7F;
		ins.nIFR &= 0x7F;
		ins.filterMode = D.FilterMode.Unchanged;
		ins.nCutSwing = ins.nPanSwing = ins.nResSwing = ins.nVolSwing = 0;
		ins.nPPC = D.NOTE_MIDDLEC - 1;
		ins.nPPS = 0;
		ins.nNNA = D.NewNoteAction.NoteCut;
		ins.nDCT = D.DuplicateCheckType.None;
		ins.nDNA = D.DuplicateNoteAction.NoteCut;
		if(ins.nMidiChannel === D.MidiMappedChannel) ins.nMidiChannel = D.MidiFirstChannel;
		// FT2 only has unsigned Pitch Wheel Depth, and its GUI limits it to 0...36.
		ins.midiPWD = clamp(toInt8(Math.abs(ins.midiPWD)), 0, 36);
		ins.nGlobalVol = 64;
		ins.nPan = 128;
		ins.nFadeOut = Math.min(ins.nFadeOut, 32767);
	}
	VolEnv.convert(fromType, toType);
	ins.PanEnv.convert(fromType, toType);
	ins.PitchEnv.convert(fromType, toType);

	if(fromType === XM && toType & (IT | MPT) && !(VolEnv.dwFlags & D.ENV_ENABLED)) {
		// Note-Off with no envelope cuts the note immediately in XM
		VolEnv.nodes = [{ tick: 0, value: D.ENVELOPE_MAX }, { tick: 1, value: 0 }];
		VolEnv.setFlag(D.ENV_ENABLED | D.ENV_SUSTAIN);
		VolEnv.setFlag(D.ENV_LOOP, false);
		VolEnv.nSustainStart = VolEnv.nSustainEnd = 0;
	}
	// Limited fadeout length and precision
	if(toType & IT) ins.nFadeOut = Math.trunc((Math.min(ins.nFadeOut, 8192) + 16) / 32) * 32;

	if(!(toType & MPT)) {
		ins.pTuning = null;
		ins.pitchToTempoLock = 0;
		ins.nCutSwing = ins.nResSwing = 0;
		ins.filterMode = D.FilterMode.Unchanged;
		ins.nVolRampUp = 0;
	}
}

/** Replaces a ping-pong loop by a forward loop of twice the length. Returns false if there was none or if the sample would get too long. */
export function convertPingPongLoop(smp: ModSample, sustainLoop: boolean): boolean {
	const flags = sustainLoop ? D.CHN_SUSTAINLOOP | D.CHN_PINGPONGSUSTAIN : D.CHN_LOOP | D.CHN_PINGPONGLOOP;
	const loopStart = sustainLoop ? smp.nSustainStart : smp.nLoopStart, loopEnd = sustainLoop ? smp.nSustainEnd : smp.nLoopEnd;
	const loopLength = loopEnd - loopStart;
	if(!smp.HasSampleData() || (smp.uFlags & flags) !== flags || loopLength <= 0) return false;
	if(smp.nLength > D.MAX_SAMPLE_LENGTH - loopLength || loopEnd > smp.nLength) return false;

	const chns = smp.numChannels;
	const old = smp.data!.subarray(smp.start, smp.start + smp.nLength * chns);
	smp.nLength += loopLength;
	smp.allocate();
	const data = smp.data!.subarray(smp.start), end = loopEnd * chns;
	data.set(old.subarray(0, end));
	data.set(old.subarray(end), end + loopLength * chns);
	for(let i = 0; i < loopLength; i++) {
		for(let c = 0; c < chns; c++) data[end + i * chns + c] = old[end - (i + 1) * chns + c];
	}

	const move = (point: number): number => (point >= loopEnd ? point + loopLength : point);
	smp.nLoopStart = move(smp.nLoopStart);
	smp.nLoopEnd = move(smp.nLoopEnd);
	smp.nSustainStart = move(smp.nSustainStart);
	smp.nSustainEnd = move(smp.nSustainEnd);
	smp.cues = smp.cues.map(move);
	smp.setFlag(sustainLoop ? D.CHN_PINGPONGSUSTAIN : D.CHN_PINGPONGLOOP, false);
	return true;
}

function limitEnvelope(env: InstrumentEnvelope, specs: ModSpecifications, warnings: Warnings): void {
	const max = specs.envelopePointsMax;
	const trim = (point: number): number => {
		if(point < max) return point;
		warnings.add('trimmedEnvelopes');
		return (max - 1) & 0xFF;
	};
	if(env.nodes.length > max) {
		env.nodes.length = max;
		warnings.add('trimmedEnvelopes');
	}
	env.nLoopStart = trim(env.nLoopStart);
	env.nLoopEnd = trim(env.nLoopEnd);
	env.nSustainStart = trim(env.nSustainStart);
	env.nSustainEnd = trim(env.nSustainEnd);
	if(env.nReleaseNode !== D.ENV_RELEASE_NODE_UNSET) {
		if(specs.hasReleaseNode) {
			env.nReleaseNode = trim(env.nReleaseNode);
		} else {
			env.nReleaseNode = D.ENV_RELEASE_NODE_UNSET;
			warnings.add('releaseNode');
		}
	}
}

// ---------------------------------------------------------------- Order lists

interface SubSong {
	startOrder: number;
	startRow: number;
	/** Last row before the song repeats, or -1 */
	endOrder: number;
	endRow: number;
}

class SubSongVisitor extends RowVisitor {
	readonly playedOrders = new Set<number>();
	lastOrder = -1;
	lastRow = -1;
	private readonly numChannels: number;
	private initialized = false;
	private rowsInLoops = 0;
	private maxRowsInLoops = 32768;

	constructor(snd: SoundFile) {
		super(snd);
		this.numChannels = snd.GetNumChannels();
	}
	override initialize(): void {
		if(this.initialized) return;
		super.initialize();
		this.initialized = true;
	}
	override visit(ord: number, row: number, channels: Parameters<RowVisitor['visit']>[2], ignoreRow: boolean): boolean {
		// Nested pattern loops can take almost forever, so give up at some point, and earlier in every further subsong.
		const tooComplex = this.rowsInLoops >= this.maxRowsInLoops;
		if(tooComplex) {
			if(this.maxRowsInLoops > 256) this.maxRowsInLoops >>= 1;
			this.rowsInLoops = 0;
		}
		if(super.visit(ord, row, channels, ignoreRow)) return true;
		if(ignoreRow || channels.some((chn, i) => i < this.numChannels && chn.nPatternLoopCount)) this.rowsInLoops++;
		this.playedOrders.add(ord);
		if(tooComplex) return true;
		this.lastOrder = ord;
		this.lastRow = row;
		return false;
	}
	/** Finds the order that is played after skipping separators. Returns false if the song ends there. */
	skipSeparators(snd: SoundFile, order: ModSequence): boolean {
		const state = snd.m_PlayState, restart = order.restartPos;
		for(let ord = state.m_nNextOrder;; ord++) {
			while(order.at(ord) >= snd.Patterns.length) {
				if(order.at(ord) === D.PATTERNINDEX_INVALID) {
					if(ord === restart) return false;
					ord = restart;
				} else {
					ord++;
				}
				if(!snd.isPattern(order.at(ord)) && super.visit(ord, 0, state.Chn, false)) return false;
			}
			if(snd.isPattern(order.at(ord))) {
				state.m_nNextOrder = ord;
				return true;
			}
			if(ord === restart) return false;
		}
	}
}

/** Plays all parts of a sequence. The next subsong always starts at the first pattern that has not been played yet. */
function findSubSongs(snd: SoundFile, sequence: ModSequence): SubSong[] {
	const result: SubSong[] = [], current = snd.currentSequence;
	snd.currentSequence = snd.Sequences.indexOf(sequence);
	snd.withFreshState(() => {
		const visitor = new SubSongVisitor(snd), length = sequence.lengthTailTrimmed();
		snd.m_visitedRows = visitor;
		for(let ord = 0; ord < length; ord++) {
			if(!snd.isPattern(sequence.at(ord)) || visitor.playedOrders.has(ord)) continue;
			snd.ResetPlayPos();
			snd.m_PlayState.m_nCurrentOrder = snd.m_PlayState.m_nNextOrder = ord;
			visitor.lastOrder = visitor.lastRow = -1;
			let remaining = MAX_SUBSONG_SECONDS * snd.m_nMixingFreq;
			while(remaining > 0) {
				const state = snd.m_PlayState;
				if(state.m_nTickCount + 1 >= state.TicksOnRow() && !visitor.skipSeparators(snd, sequence)) break;
				const frames = snd['processTickOnly']();
				if(!frames) break;
				remaining -= frames;
			}
			result.push({ startOrder: ord, startRow: 0, endOrder: visitor.lastOrder, endRow: visitor.lastRow });
		}
	});
	snd.currentSequence = current;
	return result;
}

/** Copies a pattern to the first free slot. Returns its index, or PATTERNINDEX_INVALID if `patternsMax` does not permit it. */
function duplicatePattern(snd: SoundFile, pat: number, patternsMax = D.PATTERNINDEX_INVALID): number {
	const free = snd.Patterns.indexOf(null);
	if((free < 0 ? snd.Patterns.length : free) >= patternsMax) return D.PATTERNINDEX_INVALID;
	const from = snd.Patterns[pat]!, index = snd.insertAnyPattern(from.numRows), to = snd.Patterns[index]!;
	from.forEach((m, row, chn) => to.set(row, chn, m));
	to.name = from.name;
	to.rowsPerBeat = from.rowsPerBeat;
	to.rowsPerMeasure = from.rowsPerMeasure;
	to.tempoSwing = from.tempoSwing.slice();
	return index;
}

/** Makes sure that the pattern of an order item is not used anywhere else, so that it can be modified. */
function ensureUnique(snd: SoundFile, order: ModSequence, ord: number): Pattern | null {
	const pat = order.at(ord);
	if(!snd.isPattern(pat)) return null;
	const isShared = snd.Sequences.some(seq => seq.orders.some((p, o) => p === pat && (o !== ord || seq !== order)));
	if(isShared) {
		const copy = duplicatePattern(snd, pat);
		if(copy !== D.PATTERNINDEX_INVALID) order.orders[ord] = copy;
	}
	return snd.Patterns[order.at(ord)];
}

/** Converts the restart position and optionally tempo and speed of a sequence to pattern commands. */
function writeGlobalsToPattern(snd: SoundFile, order: ModSequence, writeTempo: boolean): boolean {
	let result = true;
	const options = { retryRow: 'next', module: snd } as const;
	for(const { startOrder, startRow, endOrder, endRow } of findSubSongs(snd, order)) {
		if(endOrder >= 0) {
			result = order.restartPos <= 0xFF
				&& (ensureUnique(snd, order, endOrder)?.writeEffect(endRow, D.CMD_POSITIONJUMP, order.restartPos, options) ?? false)
				&& result;
		}
		if(writeTempo) {
			const pattern = ensureUnique(snd, order, startOrder);
			const tempo = Math.min(Math.round(order.defaultTempo / D.TEMPO_FRACT), 0xFF);
			result = (pattern?.writeEffect(startRow, D.CMD_TEMPO, tempo, options) ?? false) && result;
			result = (pattern?.writeEffect(startRow, D.CMD_SPEED, Math.min(order.defaultSpeed, 0xFF), options) ?? false) && result;
		}
	}
	order.restartPos = 0;
	return result;
}

/** Appends all other sequences to the first one. */
function mergeSequences(snd: SoundFile, specs: ModSpecifications, warnings: Warnings): void {
	const { Sequences } = snd, first = Sequences[0];
	first.shrink();
	/** Sequence that a pattern has been adapted to */
	const fixedFor = new Map<number, number>();
	for(const pat of first.orders) if(snd.isPattern(pat)) fixedFor.set(pat, 0);

	for(let seq = 1; seq < Sequences.length; seq++) {
		const source = Sequences[seq], length = source.lengthTailTrimmed();
		const firstOrder = first.length + 1;
		if(firstOrder + length > specs.ordersMax) {
			warnings.add('sequenceTooLong');
			continue;
		}
		first.orders.push(D.PATTERNINDEX_INVALID);
		writeGlobalsToPattern(snd, source, source.defaultTempo !== first.defaultTempo || source.defaultSpeed !== first.defaultSpeed);
		for(let ord = 0; ord < length; ord++) {
			let pat = source.at(ord);
			first.orders.push(pat);
			if(!snd.isPattern(pat)) continue;
			let pattern = snd.Patterns[pat]!;
			const m = new ModCommand();
			for(let row = 0; row < pattern.numRows; row++) {
				for(let chn = 0; chn < pattern.numChannels; chn++) {
					if(pattern.get(row, chn, m).command !== D.CMD_POSITIONJUMP) continue;
					if((fixedFor.get(pat) ?? seq) !== seq) {
						// Some other sequence uses this pattern already.
						const copy = duplicatePattern(snd, pat, specs.patternsMax);
						if(copy !== D.PATTERNINDEX_INVALID) {
							first.orders[firstOrder + ord] = pat = copy;
							pattern = snd.Patterns[pat]!;
						} else {
							warnings.add('sharedPatterns');
						}
					}
					m.param = (m.param + firstOrder) & 0xFF;
					pattern.set(row, chn, m);
					fixedFor.set(pat, seq);
				}
			}
		}
	}
	Sequences.length = 1;
	snd.currentSequence = 0;
	first.name = '';
}

function adjustSequences(snd: SoundFile, specs: ModSpecifications, warnings: Warnings): void {
	const current = snd.currentSequence;
	snd.Sequences.forEach((order, i) => {
		snd.currentSequence = i;
		if(!specs.hasIgnoreIndex) snd.removePatternFromOrder(D.PATTERNINDEX_SKIP);
		if(!specs.hasStopIndex) snd.removePatternFromOrder(D.PATTERNINDEX_INVALID);
		if(order.length <= specs.ordersMax) return;
		if(order.lengthTailTrimmed() > specs.ordersMax) {
			// Remove "unnecessary" order items first.
			const valid = order.orders.filter(pat => snd.isPattern(pat));
			order.orders.length = 0;
			for(const pat of valid) order.orders.push(pat);
			if(valid.length > specs.ordersMax) warnings.add('orderListTrimmed');
		}
		while(order.length < specs.ordersMax) order.orders.push(D.PATTERNINDEX_INVALID);
		order.orders.length = specs.ordersMax;
	});
	snd.currentSequence = current;
}

// ---------------------------------------------------------------- Patterns and instruments

/** Replaces the instruments in the patterns by their samples. */
export function convertInstrumentsToSamples(snd: SoundFile): void {
	for(const pattern of snd.Patterns) {
		pattern?.forEach(m => {
			if(!m.instr || m.note === D.NOTE_PC || m.note === D.NOTE_PCS) return;
			const ins = snd.Instruments[m.instr], isNote = m.isNote();
			const note = isNote ? m.note - D.NOTE_MIN : D.NOTE_MIDDLEC - D.NOTE_MIN;
			const smp = ins ? ins.Keyboard[note] : 0;
			m.instr = smp > 0xFF ? 0 : smp;
			if(isNote && ins) m.note = ins.NoteMap[note];
		});
	}
}

/** Creates an instrument for every sample, unless there are no samples with data. */
export function convertSamplesToInstruments(snd: SoundFile): void {
	const max = specificationsOf(snd.m_nType).instrumentsMax;
	if(snd.m_nInstruments || !max || !snd.Samples.slice(1, snd.m_nSamples + 1).some(smp => smp.HasSampleData())) return;
	snd.m_nInstruments = Math.min(snd.m_nSamples, max);
	for(let i = 1; i <= snd.m_nInstruments; i++) {
		const ins = snd.Instruments[i] = new ModInstrument(i);
		ins.name = snd.Samples[i].name;
	}
}

/** Converts all pattern commands. Returns whether all notes are in the range of the Amiga. */
function convertPatterns(snd: SoundFile, oldType: number, newType: number, specs: ModSpecifications): boolean {
	const numChannels = snd.GetNumChannels();
	const fromST3 = (oldType & (S3M | IT | MPT)) !== 0, toFT2 = (newType & (MOD | XM)) !== 0;
	let onlyAmigaNotes = true;
	const effMemory = Array.from({ length: numChannels }, () => new Uint8Array(D.MAX_EFFECTS));
	const volMemory = new Uint8Array(numChannels), instrMemory = new Uint8Array(numChannels);
	const other = new ModCommand();

	for(const pattern of snd.Patterns) {
		if(!pattern) continue;
		for(const memory of effMemory) memory.fill(0);
		volMemory.fill(0);
		instrMemory.fill(0);
		let addBreak = false;

		const recallParam = (m: ModCommand, chn: number): void => {
			if(m.param === 0) m.param = effMemory[chn][m.command];
			else effMemory[chn][m.command] = m.param;
		};
		const removeRowDelay = (row: number, chn: number): void => {
			pattern.get(row, chn, other);
			if(other.command !== D.CMD_S3MCMDEX || (other.param & 0xF0) !== 0xE0) return;
			other.command = D.CMD_NONE;
			pattern.set(row, chn, other);
		};

		const m = new ModCommand();
		for(let row = 0; row < pattern.numRows; row++) {
			for(let chn = 0; chn < numChannels; chn++) {
				pattern.get(row, chn, m);
				const instr = m.instr || instrMemory[chn];
				instrMemory[chn] = instr;

				// The memory of volume column slides is not shared with the effect column.
				if(oldType & (IT | MPT) && newType & (MOD | XM | S3M)) {
					switch(m.volcmd) {
					case D.VOLCMD_VOLSLIDEUP:
					case D.VOLCMD_VOLSLIDEDOWN:
					case D.VOLCMD_FINEVOLUP:
					case D.VOLCMD_FINEVOLDOWN:
						if(m.vol === 0) m.vol = volMemory[chn];
						else volMemory[chn] = m.vol;
						break;
					}
				}
				if(fromST3 && toFT2) {
					switch(m.command) {
					// No effect memory in XM / MOD
					case D.CMD_ARPEGGIO:
					case D.CMD_S3MCMDEX:
					case D.CMD_MODCMDEX:
					// Several commands have separate memory for fine and extra-fine slides in XM.
					case D.CMD_PORTAMENTOUP:
					case D.CMD_PORTAMENTODOWN:
					case D.CMD_VOLUMESLIDE:
						recallParam(m, chn);
						break;
					}
				}
				if(newType === MOD) {
					switch(m.command) {
					// No effect memory in ProTracker
					case D.CMD_PORTAMENTOUP:
					case D.CMD_PORTAMENTODOWN:
					case D.CMD_TONEPORTAVOL:
					case D.CMD_VIBRATOVOL:
					case D.CMD_VOLUMESLIDE:
						recallParam(m, chn);
						break;
					}
					// Compensate for loss of transpose information
					if(m.isNote() && instr && instr <= snd.m_nSamples) m.note = clamp(m.note + snd.Samples[instr].RelativeTone, specs.noteMin, specs.noteMax);
					if(m.isNote() && (m.note < D.NOTE_MIDDLEC - 12 || m.note >= D.NOTE_MIDDLEC + 24)) onlyAmigaNotes = false;
				}

				convertCommand(m, oldType, newType, snd);
				pattern.set(row, chn, m);

				// FT2 continues the next pattern at the row of an E60 command.
				if(newType === XM) {
					if(m.command === D.CMD_MODCMDEX && m.param === 0x60 && row > 0) addBreak = true;
					else if(m.command === D.CMD_POSITIONJUMP || m.command === D.CMD_PATTERNBREAK) addBreak = false;
				}

				// FT2 only considers the rightmost row delay command, ST3 / IT only the leftmost.
				if((m.param & 0xF0) !== 0xE0) continue;
				if(fromST3 && toFT2 && m.command === D.CMD_MODCMDEX) {
					// ST3 ignores SE0, IT doesn't.
					if(oldType !== S3M || m.param !== 0xE0) for(let c = chn + 1; c < numChannels; c++) removeRowDelay(row, c);
				} else if(oldType & (MOD | XM) && !toFT2 && m.command === D.CMD_S3MCMDEX) {
					for(let c = 0; c < chn; c++) removeRowDelay(row, c);
				}
			}
		}
		if(addBreak) pattern.writeEffect(pattern.numRows - 1, D.CMD_PATTERNBREAK, 0, { module: snd });
	}
	return onlyAmigaNotes;
}

function resizePatterns(snd: SoundFile, numRows: number, warnings: Warnings): void {
	snd.Patterns.forEach((pat, i) => {
		if(!pat || pat.numRows === numRows) return;
		const resized = snd.resizePattern(i, numRows);
		// Try to save short patterns by inserting a pattern break.
		if(pat.numRows < numRows) resized.writeEffect(pat.numRows - 1, D.CMD_PATTERNBREAK, 0, { retryRow: 'next', module: snd });
		warnings.add('resizedPatterns');
	});
}

function convertSamples(snd: SoundFile, oldType: number, newType: number, warnings: Warnings): void {
	const hasPingPong = !(newType & (MOD | S3M));
	for(let i = 1; i <= snd.m_nSamples; i++) {
		const smp = snd.Samples[i];
		if(newType === MOD && i > 31 && smp.nLength > 0) warnings.add('mod31Samples');
		if(!hasPingPong && (smp.nVibDepth | smp.nVibRate | smp.nVibSweep) !== 0) warnings.add('sampleAutoVibrato');
		// Sustain loops are converted to normal loops.
		const hasSustainLoop = newType & (MOD | XM | S3M) && smp.uFlags & D.CHN_SUSTAINLOOP;
		if(hasSustainLoop) warnings.add('sampleSustainLoops');
		if(!hasPingPong) {
			if(hasSustainLoop) {
				if(!convertPingPongLoop(smp, true) && smp.uFlags & D.CHN_PINGPONGSUSTAIN) warnings.add('sampleBidiLoops');
			} else if((smp.uFlags & (D.CHN_LOOP | D.CHN_PINGPONGLOOP)) === (D.CHN_LOOP | D.CHN_PINGPONGLOOP)) {
				if(!convertPingPongLoop(smp, false)) warnings.add('sampleBidiLoops');
			}
		}
		if(newType === MOD && smp.RelativeTone !== 0) warnings.add('modSampleFrequency');
		if(!(newType & (S3M | MPT)) && smp.uFlags & D.CHN_ADLIB) warnings.add('adlibInstruments');
		convertSample(smp, oldType, newType);
	}
}

function convertInstruments(snd: SoundFile, oldType: number, newType: number, warnings: Warnings): void {
	for(let i = 1; i <= snd.m_nInstruments; i++) {
		const ins = snd.Instruments[i];
		if(!ins) continue;
		if(newType === XM) {
			if(ins.NoteMap.some((note, key) => ins.Keyboard[key] && note && note !== key + D.NOTE_MIN)) warnings.add('brokenNoteMap');
			if(ins.VolEnv.nSustainStart !== ins.VolEnv.nSustainEnd || ins.PanEnv.nSustainStart !== ins.PanEnv.nSustainEnd) warnings.add('instrumentSustainLoops');
		}
		if(oldType === MPT) {
			if(ins.pTuning) warnings.add('instrumentTuning');
			if(ins.pitchToTempoLock) warnings.add('pitchToTempoLock');
			if(ins.nCutSwing | ins.nResSwing) warnings.add('filterVariation');
		}
		convertInstrument(ins, oldType, newType);
	}
}

/** MOD files always start with the same tempo, speed and global volume, so the song has to set its own. */
function convertGlobalsForMOD(snd: SoundFile, warnings: Warnings): void {
	const { Order } = snd, options = { retryRow: 'next', module: snd } as const;
	const first = Order.orders.find(pat => snd.isPattern(pat));
	const write = (command: number, param: number): void => {
		if(first !== undefined) snd.Patterns[first]!.writeEffect(0, command, param & 0xFF, options);
		warnings.add('modGlobalVars');
	};
	if(Order.defaultSpeed !== 6) {
		write(D.CMD_SPEED, Order.defaultSpeed);
		Order.setDefaultSpeed(6);
	}
	if(Order.defaultTempo !== 125 * D.TEMPO_FRACT) {
		write(D.CMD_TEMPO, Math.trunc(Order.defaultTempo / D.TEMPO_FRACT));
		Order.setDefaultTempoInt(125);
	}
	if(snd.m_nDefaultGlobalVolume !== D.MAX_GLOBAL_VOLUME || snd.m_nSamplePreAmp !== 48 || snd.m_nVSTiVolume !== 48) {
		snd.m_nDefaultGlobalVolume = D.MAX_GLOBAL_VOLUME;
		snd.m_nSamplePreAmp = snd.m_nVSTiVolume = 48;
		warnings.add('modGlobalVars');
	}
}

/** Keeps the playback quirks that both formats have in common. */
function convertPlayBehaviour(snd: SoundFile, oldType: number, newType: number): void {
	const oldAllowed = supportedPlayBehaviour(oldType), newAllowed = supportedPlayBehaviour(newType), newDefault = defaultPlayBehaviour(newType);
	snd.m_playBehaviour.forEach((on, i, behaviour) => {
		behaviour[i] = oldAllowed[i] ? on & newAllowed[i] : newDefault[i];
	});
	// Retain the note-off behaviour of S3M.
	if(oldType === S3M && newType === MPT && snd.m_opl) snd.m_playBehaviour[D.kOPLFlexibleNoteOff] = 0;
}

/** The global volume of XM files is set by a pattern command. */
function globalVolumeToPattern(snd: SoundFile, specs: ModSpecifications): boolean {
	const param = Math.min(Math.trunc((snd.m_nDefaultGlobalVolume * 64) / D.MAX_GLOBAL_VOLUME), 0xFF);
	snd.m_nDefaultGlobalVolume = D.MAX_GLOBAL_VOLUME;
	return hasCommand(specs, D.CMD_GLOBALVOLUME)
		&& snd.Order.orders.some(pat => snd.Patterns[pat]?.writeEffect(0, D.CMD_GLOBALVOLUME, param, { retryRow: 'next', module: snd }));
}

/**
 * Converts a module in place to MOD_TYPE_MOD, S3M, XM, IT or MPT, replacing features that the new format lacks as far as possible
 * (CModDoc::ChangeModType). Modules of any other type are first treated as the format that is closest to them.
 * Playback starts from the beginning afterwards. Returns warnings about features that got lost.
 */
export function convertModule(snd: SoundFile, newType: number): string[] {
	if(![MOD, S3M, XM, IT, MPT].includes(newType)) throw new RangeError('Modules cannot be converted to this format');
	const oldType = snd.GetBestSaveFormat();
	snd.resetPlayback();
	snd.m_nType = oldType;
	if(oldType === newType) return [];

	const specs = specificationsOf(newType), warnings: Warnings = new Set();
	if(newType & (MOD | S3M)) {
		if(snd.m_nInstruments) {
			convertInstrumentsToSamples(snd);
			snd.Instruments.length = 1;
			snd.m_nInstruments = 0;
			warnings.add('instrumentsToSamples');
		}
		resizePatterns(snd, 64, warnings);
	}
	// Get the new sample transpose setting early, so that the notes in the patterns can be adapted to it.
	if(newType === MOD && oldType !== XM) for(let i = 1; i <= snd.m_nSamples; i++) snd.Samples[i].frequencyToTranspose();

	const onlyAmigaNotes = convertPatterns(snd, oldType, newType, specs);
	convertSamples(snd, oldType, newType, warnings);
	convertInstruments(snd, oldType, newType, warnings);
	if(newType === MOD) convertGlobalsForMOD(snd, warnings);

	if(!specs.hasRestartPos) {
		for(const order of snd.Sequences) {
			// Try to fix it by placing a position jump command in the pattern.
			if(order.restartPos > 0 && !writeGlobalsToPattern(snd, order, false)) warnings.add('restartPos');
		}
	}
	for(const chn of snd.ChnSettings) {
		if(newType & (MOD | XM | S3M) && (chn.nVolume !== 64 || chn.dwFlags & D.CHN_SURROUND)) {
			chn.nVolume = 64;
			chn.dwFlags &= ~D.CHN_SURROUND;
			warnings.add('channelVolSurround');
		}
		if(newType === XM && chn.nPan !== 128) {
			chn.nPan = 128;
			warnings.add('channelPanning');
		}
	}
	if(oldType & (IT | MPT) && !(newType & (IT | MPT)) && snd.m_fileHistory.length) warnings.add('editHistory');
	if(oldType === XM && snd.m_playBehaviour[D.kFT2VolumeRamping]) warnings.add('volRamp');

	snd.m_nType = newType;
	snd.formatType = specs.fileExtension;
	if(newType === MOD) setupMODPanning(snd);
	convertPlayBehaviour(snd, oldType, newType);
	adjustSequences(snd, specs, warnings);
	if(snd.Sequences.length > 1 && specs.sequencesMax <= 1) mergeSequences(snd, specs, warnings);
	if(!specs.hasPatternSignatures) {
		for(const pattern of snd.Patterns) {
			if(!pattern) continue;
			if(pattern.rowsPerBeat || pattern.rowsPerMeasure) warnings.add('patternSignatures');
			pattern.rowsPerBeat = pattern.rowsPerMeasure = 0;
			pattern.tempoSwing = [];
		}
	}
	for(let i = 1; i <= snd.m_nSamples; i++) snd.Samples[i].precomputeLoops(snd.m_playBehaviour[D.kITPingPongMode] !== 0);

	if(snd.m_SongFlags & D.SONG_LINEARSLIDES && !(specs.songFlags & D.SONG_LINEARSLIDES)) warnings.add('linearSlides');
	if(oldType === XM && newType & (IT | MPT)) snd.setSongFlag(D.SONG_ITCOMPATGXX, true);
	else if(newType === MOD && snd.GetNumChannels() === 4 && onlyAmigaNotes) snd.setSongFlag(D.SONG_ISAMIGA, true);
	snd.m_SongFlags &= specs.songFlags;

	if(newType & (MOD | S3M)) snd.SetMixLevels(D.MixLevels.Compatible);
	if(oldType === MPT && snd.m_nMixLevels !== D.MixLevels.Compatible && snd.m_nMixLevels !== D.MixLevels.CompatibleFT2) warnings.add('mixmode');

	for(const order of snd.Sequences) {
		if(!specs.hasFractionalTempo && order.defaultTempo % D.TEMPO_FRACT !== 0) {
			order.setDefaultTempoInt(Math.trunc(order.defaultTempo / D.TEMPO_FRACT));
			warnings.add('fractionalTempo');
		}
		// The specifications of IT allow tempos up to 512 for the sake of old files.
		order.setDefaultTempo(clamp(order.defaultTempo, specs.tempoMin * D.TEMPO_FRACT, (newType === IT ? 255 : specs.tempoMax) * D.TEMPO_FRACT));
		order.setDefaultSpeed(clamp(order.defaultSpeed, specs.speedMin, specs.speedMax));
	}
	for(let i = 1; i <= snd.m_nInstruments; i++) {
		const ins = snd.Instruments[i];
		if(ins) for(const env of [ins.VolEnv, ins.PanEnv, ins.PitchEnv]) limitEnvelope(env, specs, warnings);
	}

	if(newType === XM) {
		// Samples can only be used through instruments.
		convertSamplesToInstruments(snd);
		if(snd.m_nDefaultGlobalVolume !== D.MAX_GLOBAL_VOLUME && !globalVolumeToPattern(snd, specs)) warnings.add('globalVolumeNotSupported');
	}
	// Only saved in MPTM
	if(newType !== MPT && snd.m_nResampling !== D.SRCMODE_DEFAULT) {
		snd.m_nResampling = D.SRCMODE_DEFAULT;
		warnings.add('resamplingMode');
	}
	snd.resetPlayback();
	snd.InitAmigaResampler();
	return [...warnings].map(key => WARNINGS[key]);
}
