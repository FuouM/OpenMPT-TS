// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of mptrack/CleanupSong.cpp and mptrack/SampleTrimmer.cpp.

import { defaultPlayBehaviour } from '../behaviour.ts';
import { defaultChannelSettings } from '../channel.ts';
import * as D from '../defs.ts';
import type { Pattern } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { LOOKAHEAD, type ModSample } from '../sample.ts';
import { mergeSequences } from '../savers/convert.ts';
import { ModSequence } from '../sequence.ts';
import type { SongDocument } from './document.ts';
import { analyzeSampleUsage, usedInstruments } from './render.ts';
import { convertToMono, resetSamples, resizeSample, waveform } from './sampleedit.ts';
import { ALL_PARTS } from './undo.ts';

const isPcm = (smp: ModSample): boolean => smp.HasSampleData() && !(smp.uFlags & D.CHN_ADLIB);
const sampleNumbers = ({ snd }: SongDocument): number[] => Array.from({ length: snd.m_nSamples }, (_, i) => i + 1);

// ---------------------------------------------------------------- Patterns and orders

/** Removes patterns that are in no order list. Returns their number. */
export function removeUnusedPatterns(doc: SongDocument): number {
	const { snd } = doc, used = new Set(snd.Sequences.flatMap(seq => seq.orders));
	const unused = snd.Patterns.flatMap((pat, i) => (pat && !used.has(i) ? [i] : []));
	if(unused.length) {
		doc.edit('Remove Unused Patterns', 'pattern:*', () => {
			for(const pat of unused) snd.Patterns[pat] = null;
			while(snd.Patterns.length && !snd.Patterns.at(-1)) snd.Patterns.pop();
		});
	}
	return unused.length;
}

const samePattern = (a: Pattern, b: Pattern): boolean => a.numRows === b.numRows && a.rowsPerBeat === b.rowsPerBeat && a.rowsPerMeasure === b.rowsPerMeasure
	&& a.tempoSwing.join() === b.tempoSwing.join() && a.cells.length === b.cells.length && a.cells.every((v, i) => v === b.cells[i]);

/** Merges patterns with the same content. Returns the number of patterns that have been removed. */
export function removeDuplicatePatterns(doc: SongDocument): number {
	const { Patterns, Sequences } = doc.snd, replacement = new Map<number, number>();
	Patterns.forEach((pat, i) => {
		if(!pat) return;
		const first = Patterns.findIndex((other, j) => j < i && other && !replacement.has(j) && samePattern(other, pat));
		if(first >= 0) replacement.set(i, first);
	});
	if(replacement.size) {
		doc.edit('Remove Duplicate Patterns', ['pattern:*', 'orders'], () => {
			for(const pat of replacement.keys()) Patterns[pat] = null;
			for(const seq of Sequences) seq.orders.forEach((pat, ord) => { seq.orders[ord] = replacement.get(pat) ?? pat; });
		});
	}
	return replacement.size;
}

/** Numbers the patterns by their first position in the order lists; unused patterns are moved to the end. */
export function sortPatterns(doc: SongDocument): boolean {
	const { Patterns, Sequences } = doc.snd, valid = (pat: number): boolean => !!Patterns[pat];
	const order = [...new Set([...Sequences.flatMap(seq => seq.orders.filter(valid)), ...Patterns.keys()].filter(valid))];
	if(order.length === Patterns.length && order.every((pat, i) => pat === i)) return false;
	doc.rearrangePatterns(order);
	return true;
}

/** Appends all sequences to the first one. Returns whether there was more than one. */
export function mergeAllSequences(doc: SongDocument): boolean {
	const { snd } = doc;
	if(snd.Sequences.length < 2) return false;
	doc.edit('Merge Sequences', ['orders', 'pattern:*'], () => mergeSequences(snd, doc.specs, new Set()));
	return true;
}

// ---------------------------------------------------------------- Samples

export interface UnusedSamples {
	/** No instrument (or, in modules without instruments, no pattern) uses them. */
	unreferenced: number[];
	/** Instruments use them, but they are not played in the song. */
	unplayed: number[];
}

/** Finds samples that are not needed. In modules with instruments, the song has to be played for this, which takes a while. */
export function findUnusedSamples(doc: SongDocument, progress?: (part: number) => void): UnusedSamples {
	const { snd } = doc, candidates = sampleNumbers(doc).filter(i => snd.Samples[i].HasSampleData());
	const used = snd.m_nInstruments ? new Set(snd.Instruments.flatMap(ins => (ins ? [...ins.Keyboard.subarray(0, 120)] : []))) : usedInstruments(snd);
	const unreferenced = candidates.filter(i => !used.has(i)), remaining = candidates.filter(i => used.has(i));
	if(!snd.m_nInstruments || !remaining.length) return { unreferenced, unplayed: [] };

	const { playedLength, unplayedPatterns } = analyzeSampleUsage(snd, progress), played = new Set<number>();
	playedLength.forEach((length, i) => { if(length) played.add(i); });
	// Only basic checks for patterns that are not played
	for(const pat of unplayedPatterns) {
		const lastInstrument: number[] = [];
		snd.Patterns[pat]!.forEach((m, _row, chn) => {
			if(m.note === D.NOTE_PC || m.note === D.NOTE_PCS) return;
			if(m.instr) lastInstrument[chn] = m.instr;
			if(m.isNote()) played.add(snd.Instruments[m.instr || lastInstrument[chn]]?.Keyboard[m.note - D.NOTE_MIN] ?? 0);
		});
	}
	return { unreferenced, unplayed: remaining.filter(i => !played.has(i)) };
}

/** Removes the content of samples; the slots remain. */
export function removeSamples(doc: SongDocument, samples: readonly number[]): void {
	if(!samples.length) return;
	doc.edit('Remove Samples', 'sample:*', () => { for(const i of samples) if(i <= doc.snd.m_nSamples) doc.removeSample(i); });
}

/** Removes empty sample slots by moving the following samples. */
export function removeEmptySamples(doc: SongDocument): boolean {
	const { snd } = doc, used = sampleNumbers(doc).filter(i => snd.Samples[i].HasSampleData());
	if(!used.length || used.length === snd.m_nSamples) return false;
	doc.rearrangeSamples(used);
	return true;
}

/** Number of frames that can be played, considering the loops. */
function usedLength(snd: SoundFile, smp: ModSample): number {
	if(!(smp.uFlags & D.CHN_LOOP)) return smp.nLength;
	// ProTracker plays the whole sample once before a loop from the start.
	if(!smp.nLoopStart && snd.m_playBehaviour[D.kMODOneShotLoops]) return smp.nLength;
	return smp.uFlags & D.CHN_SUSTAINLOOP ? Math.max(smp.nLoopEnd, smp.nSustainEnd) : smp.nLoopEnd;
}

/** Samples with unused data behind their loop, and stereo samples with identical channels. */
export function findOptimizableSamples({ snd }: SongDocument): { trim: number[]; mono: number[] } {
	const trim: number[] = [], mono: number[] = [];
	for(let i = 1; i <= snd.m_nSamples; i++) {
		const smp = snd.Samples[i], length = usedLength(snd, smp);
		if(!isPcm(smp)) continue;
		if(smp.nLength > length && length >= 2) trim.push(i);
		if(smp.numChannels === 2) {
			const data = waveform(smp);
			let pos = 0;
			while(pos < length * 2 && data[pos] === data[pos + 1]) pos += 2;
			if(pos >= length * 2) mono.push(i);
		}
	}
	return { trim, mono };
}
/** Removes unnecessary sample data. Returns the number of changed samples. */
export function optimizeSamples(doc: SongDocument): number {
	const { trim, mono } = findOptimizableSamples(doc), samples = new Set([...trim, ...mono]);
	if(samples.size) {
		doc.edit('Optimize Samples', [...samples].map(i => `sample:${i}` as const), () => {
			for(const i of trim) resizeSample(doc, i, usedLength(doc.snd, doc.snd.Samples[i]));
			for(const i of mono) convertToMono(doc, i, 'left');
		});
	}
	return samples.size;
}

/**
 * Finds the length of all samples that are not played completely, by playing the song at the current sample rate.
 * Returns the number of frames that are needed by sample. Notes that are only played by hand are not considered.
 */
export function findTrimmableSamples(doc: SongDocument, progress?: (part: number) => void): Map<number, number> {
	const { snd } = doc, result = new Map<number, number>();
	analyzeSampleUsage(snd, progress).playedLength.forEach((length, i) => {
		const smp = snd.Samples[i];
		if(!length || !isPcm(smp)) return;
		// Interpolation looks ahead unless the sample is looped.
		const atLoopEnd = (smp.uFlags & D.CHN_LOOP && length === smp.nLoopEnd) || (smp.uFlags & D.CHN_SUSTAINLOOP && length === smp.nSustainEnd);
		if(!atLoopEnd) length += LOOKAHEAD;
		if(length < smp.nLength) result.set(i, length);
	});
	return result;
}
/** Shortens samples to the given lengths. */
export function trimSamples(doc: SongDocument, lengths: ReadonlyMap<number, number>): void {
	if(!lengths.size) return;
	doc.edit('Automatic Sample Trimming', [...lengths.keys()].map(i => `sample:${i}` as const), () => {
		for(const [i, length] of lengths) resizeSample(doc, i, length);
	});
}

// ---------------------------------------------------------------- Instruments, plugins, channels

/** Removes instruments that are not used by any pattern. Returns their number. */
export function removeUnusedInstruments(doc: SongDocument, { removeSamples: withSamples = false, rearrange = false } = {}): number {
	const { snd } = doc, used = usedInstruments(snd), unused: number[] = [];
	for(let i = 1; i <= snd.m_nInstruments; i++) if(snd.Instruments[i] && !used.has(i)) unused.push(i);
	// Without any instrument, the module would play the samples directly.
	if(!unused.length || unused.length === snd.Instruments.filter(Boolean).length) return 0;
	doc.edit('Remove Unused Instruments', ['instrument:*', 'instrument:count', 'sample:*', 'pattern:*'], () => {
		for(const i of unused) doc.removeInstrument(i, withSamples);
		if(rearrange) {
			const remaining = snd.Instruments.flatMap((ins, i) => (ins ? [i] : []));
			if(remaining.length !== snd.m_nInstruments) doc.rearrangeInstruments(remaining);
		}
	});
	return unused.length;
}

/** Removes plugins that no channel, instrument or other plugin uses and that do not process the whole mix. Returns their number. */
export function removeUnusedPlugins(doc: SongDocument): number {
	const { snd } = doc, used = new Set<number>();
	for(const chn of snd.ChnSettings) used.add(chn.nMixPlugin - 1);
	for(const ins of snd.Instruments) if(ins) used.add(ins.nMixPlug - 1);
	snd.m_MixPlugins.forEach((plug, i) => { if(plug?.isMasterEffect) used.add(i); });
	// Outputs always have a higher index.
	snd.m_MixPlugins.forEach((plug, i) => { if(plug && used.has(i) && plug.outputPlugin !== null) used.add(plug.outputPlugin); });
	const unused = snd.m_MixPlugins.flatMap((plug, i) => (plug?.isValid() && !used.has(i) ? [i] : []));
	if(unused.length) doc.removePlugins(unused);
	return unused.length;
}

/** Removes channels without any pattern data, as far as the format allows it. Returns their number. */
export function removeUnusedChannels(doc: SongDocument): number {
	const { snd, specs } = doc, numChannels = snd.GetNumChannels();
	// ProTracker modules should stay compatible.
	if(snd.m_nType === D.MOD_TYPE_MOD && numChannels === 4) return 0;
	const unused = doc.unusedChannels().slice(0, numChannels - specs.channelsMin);
	if(unused.length) doc.removeChannels(unused);
	return unused.length;
}

// ---------------------------------------------------------------- Reset

/** Converts the module to the IT format and resets all properties of the song, instruments and samples, for making sample packs. */
export function resetVariables(doc: SongDocument): void {
	const { snd } = doc;
	doc.edit('Reset Variables', ALL_PARTS, () => {
		if(snd.m_nType !== D.MOD_TYPE_IT) doc.convert('it');
		snd.m_playBehaviour = defaultPlayBehaviour(D.MOD_TYPE_IT);
		snd.SetMixLevels(D.MixLevels.Compatible);
		snd.m_songArtist = '';
		snd.m_nTempoMode = D.TempoMode.Classic;
		snd.m_SongFlags = D.SONG_LINEARSLIDES;
		snd.m_MidiCfg.reset();
		snd.m_nDefaultGlobalVolume = D.MAX_GLOBAL_VOLUME;
		snd.m_nSamplePreAmp = snd.m_nVSTiVolume = 48;
		doc.setSequenceProperties({ tempo: 125, speed: 6, restartPos: 0 });
		if(!snd.Order.length) doc.insertPattern(64, 0);
		for(const ins of snd.Instruments) {
			if(!ins) continue;
			Object.assign(ins, { nFadeOut: 256, nGlobalVol: 64, nPan: 128, nMixPlug: 0, nVolSwing: 0, nPanSwing: 0, nCutSwing: 0, nResSwing: 0 });
			ins.dwFlags &= ~D.INS_SETPANNING;
		}
		for(const chn of snd.ChnSettings) {
			Object.assign(chn, defaultChannelSettings());
			delete chn.color;
		}
		resetSamples(doc, 'compo');
	});
}

/** Removes all patterns and leaves an empty one. */
export function removeAllPatterns(doc: SongDocument): void {
	doc.edit('Remove All Patterns', ['pattern:*', 'orders'], () => {
		doc.snd.Patterns.length = 0;
		doc.insertPattern(64);
	});
}
/** Resets the order lists to a single sequence that plays the first pattern. */
export function resetOrders(doc: SongDocument): void {
	const { snd } = doc;
	doc.edit('Remove All Orders', 'orders', () => {
		const sequence = new ModSequence();
		if(snd.isPattern(0)) sequence.orders.push(0);
		snd.Sequences.splice(0, snd.Sequences.length, sequence);
		snd.currentSequence = 0;
	});
}

// ---------------------------------------------------------------- Everything at once

export interface CleanupOptions {
	mergeSequences?: boolean;
	resetOrders?: boolean;
	removeAllPatterns?: boolean;
	unusedPatterns?: boolean;
	duplicatePatterns?: boolean;
	sortPatterns?: boolean;
	/** Converts all instruments to samples */
	removeAllInstruments?: boolean;
	/** `withSamples` also removes the samples that only these instruments use. */
	unusedInstruments?: boolean | 'withSamples';
	removeAllSamples?: boolean;
	/** `unplayed` also removes samples of instruments that are never played. */
	unusedSamples?: boolean | 'unplayed';
	optimizeSamples?: boolean;
	emptySamples?: boolean;
	resetVariables?: boolean;
	unusedChannels?: boolean;
	removeAllPlugins?: boolean;
	unusedPlugins?: boolean;
}

export const CLEANUP_PRESETS = {
	/** Removes everything that is not needed for playing the song. */
	song: {
		unusedPatterns: true, duplicatePatterns: true, sortPatterns: true, unusedSamples: true, optimizeSamples: true,
		unusedInstruments: true, unusedPlugins: true, unusedChannels: true,
	},
	/** Turns the module into a pack of samples for composing competitions. */
	compo: {
		removeAllPatterns: true, resetOrders: true, emptySamples: true, removeAllInstruments: true, removeAllPlugins: true, resetVariables: true, unusedChannels: true,
	},
} as const satisfies Record<string, CleanupOptions>;

/** Performs several operations as a single undo step and returns messages about what has been done. */
export function cleanupSong(doc: SongDocument, options: CleanupOptions): string[] {
	const { snd } = doc, log: string[] = [];
	const count = (n: number, what: string, done = 'removed'): void => { if(n) log.push(`${n} ${what}${n === 1 ? '' : 's'} ${done}`); };
	doc.edit('Cleanup', ALL_PARTS, () => {
		if(options.mergeSequences && mergeAllSequences(doc)) log.push('Sequences merged');
		if(options.removeAllPatterns) removeAllPatterns(doc);
		if(options.resetOrders) resetOrders(doc);
		if(options.unusedPatterns) count(removeUnusedPatterns(doc), 'unused pattern');
		if(options.duplicatePatterns) count(removeDuplicatePatterns(doc), 'duplicate pattern', 'merged');
		if(options.sortPatterns && sortPatterns(doc)) log.push('Patterns sorted');
		// XM modules need instruments; resetting the variables converts them to another format.
		if(options.removeAllInstruments && options.resetVariables && snd.m_nType === D.MOD_TYPE_XM) doc.convert('it');
		if(options.removeAllInstruments && snd.m_nInstruments) {
			count(snd.m_nInstruments, 'instrument');
			doc.convertInstrumentsToSamples();
		}
		if(options.unusedInstruments) count(removeUnusedInstruments(doc, { removeSamples: options.unusedInstruments === 'withSamples' }), 'unused instrument');
		if(options.removeAllSamples) removeSamples(doc, sampleNumbers(doc).reverse());
		if(options.unusedSamples) {
			const { unreferenced, unplayed } = options.unusedSamples === 'unplayed' || !snd.m_nInstruments ? findUnusedSamples(doc) : {
				unreferenced: sampleNumbers(doc).filter(i => snd.Samples[i].HasSampleData() && !snd.Instruments.some(ins => ins?.Keyboard.subarray(0, 120).includes(i))), unplayed: [],
			};
			const unused = [...unreferenced, ...unplayed].sort((a, b) => b - a);
			removeSamples(doc, unused);
			count(unused.length, 'unused sample');
		}
		if(options.optimizeSamples) count(optimizeSamples(doc), 'sample', 'optimized');
		if(options.emptySamples && removeEmptySamples(doc)) log.push('Empty samples removed');
		if(options.resetVariables) resetVariables(doc);
		if(options.unusedChannels) count(removeUnusedChannels(doc), 'unused channel');
		if(options.removeAllPlugins) doc.removePlugins([...snd.m_MixPlugins.keys()]);
		if(options.unusedPlugins) count(removeUnusedPlugins(doc), 'unused plugin');
	});
	return log;
}
