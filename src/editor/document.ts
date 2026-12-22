// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of the song related parts of mptrack/Moddoc.cpp, mptrack/Modedit.cpp, mptrack/Ctrl_seq.cpp and mptrack/Ctrl_pat.cpp.

import { ModChannel, type ModChannelSettings, defaultChannelSettings, ResetFlags } from '../channel.ts';
import * as D from '../defs.ts';
import { ModInstrument } from '../instrument.ts';
import { setupMODPanning } from '../loaders/modtools.ts';
import { type ModCommand, type Pattern } from '../modcommand.ts';
import { Module, type ModuleOptions, SoundFile } from '../module.ts';
import { MixPluginSlot } from '../mixplugin.ts';
import { LFOPlugin } from '../plugins/lfo.ts';
import type { PluginType } from '../plugins/manager.ts';
import type { MixPlugin } from '../plugins/plugin.ts';
import { ModSample } from '../sample.ts';
import { convertInstrumentsToSamples, convertModule, convertSamplesToInstruments, saveModule, type SaveOptions } from '../savers/index.ts';
import { type ModSpecifications, ModSpecs, specificationsOf } from '../specifications.ts';
import { ModSequence } from '../sequence.ts';
import { resizeTempoSwing } from '../temposwing.ts';
import { clamp } from '../util.ts';
import { savedCharset, withCharset } from './encoding.ts';
import {
	ALL_PARTS, cloneInstrument, clonePattern, cloneSample, cloneSequence, copyPatternProperties, copySample,
	type EditOptions, type Part, stopNotes, UndoHistory, type UndoScope,
} from './undo.ts';

const { MOD_TYPE_MOD: MOD, MOD_TYPE_S3M: S3M, MOD_TYPE_XM: XM, MOD_TYPE_IT: IT, MOD_TYPE_MPT: MPT } = D;

/** An operation is not possible, for example because of a limit of the module format. The message can be shown to the user. */
export class EditError extends Error {}
export const fail = (message: string): never => { throw new EditError(message); };

/** `mod-pc` has the panning and playback behaviour of PC trackers instead of the Amiga. */
export type NewSongType = 'mod' | 'mod-pc' | 's3m' | 'xm' | 'it' | 'mptm';

const NEW_SONG_CHANNELS: Readonly<Record<NewSongType, number>> = { mod: 4, 'mod-pc': 8, s3m: 16, xm: 32, it: 32, mptm: 32 };

/** Creates an empty module with the default settings of the tracker (CModDoc::InitializeMod). */
export function createSong(format: NewSongType, numChannels = NEW_SONG_CHANNELS[format]): SoundFile {
	const specs = format === 'mod-pc' ? ModSpecs.mod : specificationsOf(ModSpecs[format].type);
	const { type } = specs;
	const snd = new SoundFile(type, clamp(numChannels, specs.channelsMin, specs.channelsMax));
	snd.formatType = specs.fileExtension;
	snd.trackerName = 'OpenMPT';
	snd.charset = savedCharset(type);
	snd.m_SongFlags = D.SONG_LINEARSLIDES & specs.songFlags;
	if(type === MPT) {
		snd.m_nTempoMode = D.TempoMode.Modern;
		snd.m_SongFlags |= D.SONG_EXFILTERRANGE;
	}
	snd.SetMixLevels(specs.defaultMixLevels);
	if(type === MOD) {
		const isAmiga = format === 'mod';
		snd.m_SongFlags |= D.SONG_FORMAT_NO_VOLCOL | (isAmiga ? D.SONG_ISAMIGA | D.SONG_AMIGALIMITS | D.SONG_PT_MODE : 0);
		for(const behaviour of [D.kMODOneShotLoops, D.kMODSampleSwap, D.kMODOutOfRangeNoteDelay, D.kMODTempoOnSecondTick]) {
			snd.m_playBehaviour[behaviour] = isAmiga ? 1 : 0;
		}
		snd.m_playBehaviour[D.kFT2MODTremoloRampWaveform] = 1;
		setupMODPanning(snd);
	}
	snd.insertPattern(0, 64);
	snd.Order.orders.push(0);
	snd.setNumSamples(type === MOD ? 31 : 1);
	snd.Samples[1].name = 'untitled';
	if(type === XM) {
		snd.m_nInstruments = 1;
		snd.Instruments[1] = new ModInstrument(1);
	}
	snd.ResetPlayPos();
	return snd;
}

/** Global properties that can be changed by {@link SongDocument.setSongProperties}. */
export interface SongProperties {
	title: string;
	artist: string;
	message: string;
	/** 0 to 256 */
	globalVolume: number;
	samplePreAmp: number;
	/** Volume of AdLib instruments and plugins */
	synthVolume: number;
	rowsPerBeat: number;
	rowsPerMeasure: number;
	/** One of D.TempoMode */
	tempoMode: number;
	/** One of D.MixLevels */
	mixLevels: number;
	/** One of D.SRCMODE_* */
	resampling: number;
	/** Relative length of each row in a beat (1 << 24 = 100%), or empty */
	tempoSwing: number[];
	/** SONG_* flags to be set and cleared */
	setFlags: number;
	clearFlags: number;
	/** Playback behaviours (D.k*) to be changed */
	playBehaviour: Readonly<Record<number, boolean>>;
}

export interface SequenceProperties {
	name: string;
	/** BPM; may only be fractional if the format allows it */
	tempo: number;
	speed: number;
	restartPos: number;
}

export interface PluginProperties {
	/** Display name */
	name: string;
	isMasterEffect: boolean;
	isBypassed: boolean;
	isDryMix: boolean;
	isExpandedMix: boolean;
	/** 0 = only the output of the plugin, 1 = only the unprocessed signal */
	dryRatio: number;
	/** 1 to 80; 10 = unchanged */
	gain: number;
	/** One of PluginMixMode */
	mixMode: number;
	/** Slot of the plugin that receives the output (starting at 0), or null for the master output */
	outputPlugin: number | null;
}

export type ChangeListener = (changed: readonly Part[]) => void;

/**
 * A module that is being edited, with undo history. All methods that change the module create an undo step and throw an {@link EditError}
 * without any effect if the change is not possible. Samples and instruments are numbered from 1, everything else from 0.
 */
export class SongDocument {
	readonly snd: SoundFile;
	readonly history: UndoHistory;
	/** Whether there are changes since the last call of {@link markSaved}. */
	modified = false;
	private readonly listeners = new Set<ChangeListener>();

	constructor(snd: SoundFile) {
		this.snd = snd;
		this.history = new UndoHistory(snd);
	}
	static create(format: NewSongType = 'mptm', numChannels?: number): SongDocument {
		return new SongDocument(createSong(format, numChannels));
	}
	/** Opens a file of any supported format. Formats that cannot be written are converted to the closest one that can. */
	static load(data: Uint8Array | ArrayBuffer, options?: ModuleOptions): SongDocument {
		const { soundFile } = new Module(data, options);
		const type = soundFile.GetBestSaveFormat();
		if(type !== soundFile.m_nType) {
			convertModule(soundFile, type);
			soundFile.setSongFlag(D.SONG_IMPORTED, true);
		}
		return new SongDocument(soundFile);
	}

	get specs(): ModSpecifications { return specificationsOf(this.snd.m_nType); }
	get order(): ModSequence { return this.snd.Order; }

	save(options?: SaveOptions): Uint8Array {
		return withCharset(this.snd, savedCharset(this.snd.GetBestSaveFormat()), () => saveModule(this.snd, options));
	}
	markSaved(): void { this.modified = false; }

	// ---------------------------------------------------------------- Changes

	/** Registers a function that is called with all changed parts after every edit, undo and redo. Returns a function to remove it. */
	onChange(listener: ChangeListener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
	private notify(changed: readonly Part[], isModified = true): void {
		if(!changed.length) return;
		if(isModified) this.modified = true;
		if(changed.some(part => part === 'orders' || part === 'pattern:count')) this.snd.m_visitedRows.initialize();
		for(const listener of this.listeners) listener(changed);
	}
	/**
	 * Runs a function that changes the given parts of the module, creates an undo step and informs the listeners.
	 * This is also the way to change anything that has no method of its own.
	 */
	edit<T>(description: string, parts: Part | readonly Part[], fn: () => T, options?: EditOptions): T {
		const { result, changed } = this.history.edit(description, typeof parts === 'string' ? [parts] : parts, fn, options);
		this.notify(changed);
		return result;
	}
	/** Returns the description of the step that has been undone, or null if there is nothing to undo. */
	undo(scope?: UndoScope): string | null {
		const step = this.history.undo(scope);
		if(step) this.notify([...step.parts.keys()]);
		return step?.description ?? null;
	}
	redo(scope?: UndoScope): string | null {
		const step = this.history.redo(scope);
		if(step) this.notify([...step.parts.keys()]);
		return step?.description ?? null;
	}

	/** Converts the module to another format. Returns warnings about lost features. */
	convert(format: Exclude<NewSongType, 'mod-pc'>): string[] {
		return this.edit(`Convert to ${format.toUpperCase()}`, ALL_PARTS, () => convertModule(this.snd, ModSpecs[format].type));
	}

	// ---------------------------------------------------------------- Song properties

	setSongProperties(props: Partial<SongProperties>, options?: EditOptions): void {
		const { snd, specs } = this;
		this.edit('Song Properties', 'song', () => {
			if(props.title !== undefined) snd.m_songName = props.title.slice(0, specs.modNameLengthMax);
			if(props.artist !== undefined && specs.hasArtistName) snd.m_songArtist = props.artist;
			if(props.message !== undefined && specs.hasComments) snd.m_songMessage = props.message.replace(/\r\n?/g, '\n');
			if(props.globalVolume !== undefined) snd.m_nDefaultGlobalVolume = clamp(Math.round(props.globalVolume), 0, D.MAX_GLOBAL_VOLUME);
			if(props.samplePreAmp !== undefined) snd.m_nSamplePreAmp = clamp(Math.round(props.samplePreAmp), 0, D.MAX_PREAMP);
			if(props.synthVolume !== undefined) snd.m_nVSTiVolume = clamp(Math.round(props.synthVolume), 0, D.MAX_PREAMP);
			if(props.rowsPerBeat !== undefined) snd.m_nDefaultRowsPerBeat = clamp(props.rowsPerBeat, 1, D.MAX_ROWS_PER_BEAT);
			if(props.rowsPerMeasure !== undefined) snd.m_nDefaultRowsPerMeasure = props.rowsPerMeasure;
			snd.m_nDefaultRowsPerMeasure = clamp(snd.m_nDefaultRowsPerMeasure, snd.m_nDefaultRowsPerBeat, D.MAX_ROWS_PER_MEASURE);
			if(props.tempoMode !== undefined) snd.m_nTempoMode = props.tempoMode;
			if(props.mixLevels !== undefined) snd.SetMixLevels(props.mixLevels);
			if(props.resampling !== undefined && specs.hasDefaultResampling) snd.m_nResampling = props.resampling;
			if(props.tempoSwing) snd.m_tempoSwing = props.tempoSwing;
			if(snd.m_tempoSwing.length) snd.m_tempoSwing = resizeTempoSwing(snd.m_tempoSwing, snd.m_nDefaultRowsPerBeat);
			snd.m_SongFlags = (snd.m_SongFlags | ((props.setFlags ?? 0) & specs.songFlags)) & ~(props.clearFlags ?? 0);
			for(const [i, on] of Object.entries(props.playBehaviour ?? {})) snd.m_playBehaviour[Number(i)] = on ? 1 : 0;
		}, options);
		const s = snd.m_PlayState;
		s.m_nCurrentRowsPerBeat = snd.m_nDefaultRowsPerBeat;
		s.m_nCurrentRowsPerMeasure = snd.m_nDefaultRowsPerMeasure;
		if(props.globalVolume !== undefined) s.m_nGlobalVolume = snd.m_nDefaultGlobalVolume;
	}

	setSequenceProperties(props: Partial<SequenceProperties>, sequence = this.snd.currentSequence, options?: EditOptions): void {
		const { snd, specs } = this;
		this.edit('Sequence Properties', 'orders', () => {
			const seq = snd.Sequences[sequence];
			if(props.name !== undefined) seq.name = props.name;
			if(props.tempo !== undefined) {
				const tempo = specs.hasFractionalTempo ? props.tempo : Math.round(props.tempo);
				seq.setDefaultTempo(Math.round(clamp(tempo, specs.tempoMin, specs.tempoMax) * D.TEMPO_FRACT));
			}
			if(props.speed !== undefined) seq.setDefaultSpeed(clamp(Math.round(props.speed), specs.speedMin, specs.speedMax));
			if(props.restartPos !== undefined && (specs.hasRestartPos || !props.restartPos)) {
				seq.restartPos = clamp(props.restartPos, 0, Math.max(0, seq.length - 1));
			}
		}, options);
	}

	// ---------------------------------------------------------------- Patterns

	/** Index of the pattern slot that will be used next. */
	private nextFreePattern(): number {
		const free = this.snd.Patterns.indexOf(null), index = free < 0 ? this.snd.Patterns.length : free;
		if(index >= this.specs.patternsMax) fail(`The ${this.formatName} format only allows ${this.specs.patternsMax} patterns.`);
		return index;
	}
	get formatName(): string { return this.specs.fileExtension.toUpperCase(); }

	private addPattern(create: () => Pattern): number {
		const index = this.nextFreePattern();
		return this.edit('Insert Pattern', ['pattern:count', `pattern:${index}`], () => {
			while(this.snd.Patterns.length <= index) this.snd.Patterns.push(null);
			this.snd.Patterns[index] = create();
			return index;
		});
	}
	/** Adds an empty pattern, and inserts it at an order position if one is given. Returns its index. */
	insertPattern(numRows = 64, orderPos?: number): number {
		const { snd, specs } = this;
		numRows = clamp(numRows, specs.patternRowsMin, specs.patternRowsMax);
		return this.edit('Insert Pattern', orderPos === undefined ? [] : ['orders'], () => {
			const index = this.addPattern(() => {
				const probe = snd.insertPattern(snd.Patterns.length, numRows);
				snd.Patterns.length--;
				return probe;
			});
			if(orderPos !== undefined) this.insertOrders(orderPos, [index]);
			return index;
		});
	}
	/** Copies a pattern to a new slot and returns its index. */
	duplicatePattern(pat: number): number {
		const src = this.getPattern(pat);
		return this.addPattern(() => clonePattern(src));
	}
	getPattern(pat: number): Pattern { return this.snd.Patterns[pat] ?? fail(`Pattern ${pat} does not exist.`); }

	/** Deletes a pattern. The order list keeps its references to it, as in the tracker. */
	removePattern(pat: number): void {
		this.getPattern(pat);
		this.edit('Remove Pattern', ['pattern:count', `pattern:${pat}`], () => {
			this.snd.Patterns[pat] = null;
			const { Patterns } = this.snd;
			while(Patterns.length && Patterns[Patterns.length - 1] === null) Patterns.pop();
		});
	}
	/** Changes the number of rows. With `atStart`, rows are added or removed at the beginning. */
	resizePattern(pat: number, numRows: number, atStart = false): void {
		const old = this.getPattern(pat), { specs, snd } = this;
		if(numRows < specs.patternRowsMin || numRows > specs.patternRowsMax) {
			fail(`Patterns must have ${specs.patternRowsMin} to ${specs.patternRowsMax} rows in the ${this.formatName} format.`);
		}
		this.edit('Resize Pattern', `pattern:${pat}`, () => {
			const cells = old.cells, resized = copyPatternProperties(snd.insertPattern(pat, numRows), old);
			const difference = resized.cells.length - cells.length;
			if(!atStart) resized.cells.set(difference < 0 ? cells.subarray(0, resized.cells.length) : cells);
			else resized.cells.set(difference < 0 ? cells.subarray(-difference) : cells, Math.max(0, difference));
		});
	}
	setPatternProperties(pat: number, props: { name?: string; rowsPerBeat?: number; rowsPerMeasure?: number; tempoSwing?: number[] }, options?: EditOptions): void {
		const pattern = this.getPattern(pat), { specs } = this;
		this.edit('Pattern Properties', `pattern:${pat}`, () => {
			if(props.name !== undefined && specs.hasPatternNames) pattern.name = props.name.slice(0, D.MAX_PATTERNNAME - 1);
			if(!specs.hasPatternSignatures) return;
			if(props.rowsPerBeat === 0 || props.rowsPerMeasure === 0) {
				pattern.rowsPerBeat = pattern.rowsPerMeasure = 0;
				pattern.tempoSwing = [];
			} else if(props.rowsPerBeat || props.rowsPerMeasure) {
				const rpb = props.rowsPerBeat ?? pattern.rowsPerBeat, rpm = props.rowsPerMeasure ?? pattern.rowsPerMeasure;
				if(!pattern.setSignature(rpb, rpm)) fail('Invalid time signature.');
			}
			if(props.tempoSwing) pattern.tempoSwing = props.tempoSwing;
			if(pattern.tempoSwing.length) pattern.tempoSwing = resizeTempoSwing(pattern.tempoSwing, pattern.rowsPerBeat || this.snd.m_nDefaultRowsPerBeat);
		}, options);
	}

	/**
	 * Moves patterns to new slots and adjusts all order lists. `newOrder` contains the old index of the pattern for each new slot.
	 * Patterns that are missing in it are removed.
	 */
	rearrangePatterns(newOrder: readonly number[]): void {
		const { snd } = this;
		if(newOrder.length > this.specs.patternsMax) fail(`The ${this.formatName} format only allows ${this.specs.patternsMax} patterns.`);
		this.edit('Rearrange Patterns', ['orders', 'pattern:*'], () => {
			const old = snd.Patterns.slice(), used = new Set<number>();
			snd.Patterns.splice(0, snd.Patterns.length, ...newOrder.map(i => {
				const pat = old[i] ?? null, copy = pat && used.has(i) ? clonePattern(pat) : pat;
				used.add(i);
				return copy;
			}));
			for(const seq of snd.Sequences) {
				seq.orders.forEach((pat, ord) => {
					if(pat >= old.length) return;
					const index = newOrder.indexOf(pat);
					seq.orders[ord] = index < 0 ? D.PATTERNINDEX_INVALID : index;
				});
			}
		});
	}

	// ---------------------------------------------------------------- Order list

	private get ordersLeft(): number { return Math.max(0, this.specs.ordersMax - this.order.lengthTailTrimmed()); }

	/** Inserts order items and returns how many of them have been inserted, which is less than requested if the format does not allow more. */
	insertOrders(position: number, patterns: readonly number[]): number {
		const { order, specs, snd } = this;
		const count = Math.min(patterns.length, position >= specs.ordersMax ? 0 : Math.min(this.ordersLeft, specs.ordersMax - position));
		if(!count) fail(`The ${this.formatName} format only allows ${specs.ordersMax} order items.`);
		return this.edit('Insert Orders', 'orders', () => {
			while(order.length < position) order.orders.push(D.PATTERNINDEX_INVALID);
			order.orders.splice(position, 0, ...patterns.slice(0, count));
			if(order.length > specs.ordersMax) order.orders.length = specs.ordersMax;
			const s = snd.m_PlayState;
			if(s.m_nNextOrder >= position) s.m_nNextOrder += count;
			return count;
		});
	}
	setOrder(position: number, pattern: number): void {
		const { order, specs } = this;
		if(position >= specs.ordersMax) fail(`The ${this.formatName} format only allows ${specs.ordersMax} order items.`);
		if(pattern === D.PATTERNINDEX_SKIP && !specs.hasIgnoreIndex) fail(`The ${this.formatName} format does not support separator patterns.`);
		this.edit('Change Order', 'orders', () => {
			while(order.length <= position) order.orders.push(D.PATTERNINDEX_INVALID);
			order.orders[position] = pattern;
		});
	}
	removeOrders(first: number, last = first): void {
		const { order, snd } = this;
		this.edit('Remove Orders', 'orders', () => {
			const count = order.orders.splice(first, last - first + 1).length, s = snd.m_PlayState;
			if(s.m_nNextOrder > last) s.m_nNextOrder -= count;
			else if(s.m_nNextOrder > first) s.m_nNextOrder = first;
			order.restartPos = Math.min(order.restartPos, Math.max(0, order.length - 1));
		});
	}
	/** Moves or copies an order item, optionally between sequences. */
	moveOrder(from: number, to: number, { copy = false, fromSequence = this.snd.currentSequence, toSequence = this.snd.currentSequence } = {}): void {
		const { ordersMax } = this.specs, source = this.snd.Sequences[fromSequence], target = this.snd.Sequences[toSequence];
		if(!source || !target || to > ordersMax || ((copy || source !== target) && Math.max(to, target.lengthTailTrimmed()) >= ordersMax)) {
			fail(`The ${this.formatName} format only allows ${ordersMax} order items.`);
		}
		this.edit(copy ? 'Copy Order' : 'Move Order', 'orders', () => {
			const pat = source.at(from);
			if(!copy) {
				source.orders.splice(from, 1);
				if(from < to && source === target) to--;
			}
			while(target.length < to) target.orders.push(D.PATTERNINDEX_INVALID);
			target.orders.splice(to, 0, pat);
			if(target.length > ordersMax) target.orders.length = ordersMax;
		});
	}
	/** Changes an order item by typing a digit, or by going to the next (`+`) or previous (`-`) pattern (COrderList::EnterPatternNum). */
	static enterOrderKey(snd: SoundFile, pattern: number, key: number | '+' | '-'): number {
		const numPatterns = snd.Patterns.length, max = Math.max(1, numPatterns) - 1;
		const firstInvalid = specificationsOf(snd.m_nType).hasIgnoreIndex ? D.PATTERNINDEX_SKIP : D.PATTERNINDEX_INVALID;
		if(typeof key === 'number') {
			let index = (pattern >= numPatterns ? 0 : pattern) * 10 + key;
			for(const limit of [1000, 100, 10]) if(index >= limit && index > max) index %= limit;
			return index;
		}
		if(key === '-') {
			if(pattern === 0) return D.PATTERNINDEX_INVALID;
			if(pattern > max && pattern <= firstInvalid) return max;
			do pattern--; while(pattern > 0 && pattern < firstInvalid && !snd.isPattern(pattern));
			return pattern;
		}
		if(pattern >= D.PATTERNINDEX_INVALID) return 0;
		if(pattern >= max && pattern < firstInvalid) return firstInvalid;
		do pattern++; while(pattern <= max && !snd.isPattern(pattern));
		return pattern;
	}

	/** Copies the patterns in a range of the order list and inserts them after it. Returns the number of inserted order items. */
	duplicateOrders(first: number, last = first): number {
		const { order, snd } = this;
		return this.edit('Duplicate Patterns', 'orders', () => {
			const copies = new Map<number, number>();
			const items = order.orders.slice(first, last + 1).map(pat => {
				if(!snd.isPattern(pat)) return pat;
				if(!copies.has(pat)) copies.set(pat, this.duplicatePattern(pat));
				return copies.get(pat)!;
			});
			return this.insertOrders(last + 1, items);
		});
	}
	/** Replaces the pattern at an order position by a copy if it is also used elsewhere. Returns the index of the pattern. */
	makeUnique(position: number): number {
		const { order, snd } = this, pat = order.at(position);
		if(!snd.isPattern(pat)) return pat;
		const uses = snd.Sequences.reduce((sum, seq) => sum + seq.orders.filter(p => p === pat).length, 0);
		if(uses < 2) return pat;
		return this.edit('Make Pattern Unique', 'orders', () => (order.orders[position] = this.duplicatePattern(pat)));
	}
	/** Replaces the patterns in a range of the order list by new ones with a different length, but the same content. Returns the number of new patterns. */
	mergePatterns(first: number, last: number, patternSize?: number): number {
		const { order, snd, specs } = this;
		const patterns = order.orders.slice(first, last + 1).flatMap(pat => snd.Patterns[pat] ?? []);
		const numRows = patterns.reduce((sum, pat) => sum + pat.numRows, 0);
		if(!numRows) fail('There are no patterns to be merged.');
		const size = patternSize ?? Math.min(numRows, specs.patternRowsMax);
		if(size < 1 || size > specs.patternRowsMax) fail(`The ${this.formatName} format only allows ${specs.patternRowsMax} rows per pattern.`);
		return this.edit('Merge Patterns', 'orders', () => {
			const cells = new Uint8Array(patterns.reduce((sum, pat) => sum + pat.cells.length, 0));
			let offset = 0;
			for(const pat of patterns) {
				cells.set(pat.cells, offset);
				offset += pat.cells.length;
			}
			const rowSize = cells.length / numRows, items: number[] = [];
			for(let row = 0; row < numRows; row += size) {
				const count = Math.min(size, numRows - row);
				const index = this.insertPattern(Math.max(count, specs.patternRowsMin)), pattern = snd.Patterns[index]!;
				pattern.cells.set(cells.subarray(row * rowSize, (row + count) * rowSize));
				if(pattern.numRows > count) pattern.writeEffect(count - 1, D.CMD_PATTERNBREAK, 0, { retryRow: 'next', module: snd });
				items.push(index);
			}
			this.removeOrders(first, last);
			if(this.insertOrders(first, items) < items.length) fail('There are not enough empty orders left to merge the selected patterns into.');
			return items.length;
		});
	}

	// ---------------------------------------------------------------- Sequences

	/** Selects the sequence that is edited and played. */
	selectSequence(index: number): void {
		if(index === this.snd.currentSequence || !this.snd.Sequences[index]) return;
		this.snd.currentSequence = index;
		this.snd.m_visitedRows.initialize();
	}
	/** Inserts a new sequence after the current one and selects it. */
	addSequence(duplicate = false): number {
		const { snd, specs } = this, index = snd.currentSequence + 1;
		if(snd.Sequences.length >= specs.sequencesMax) fail(`The ${this.formatName} format only allows ${specs.sequencesMax} sequences.`);
		return this.edit('Add Sequence', 'orders', () => {
			const seq = duplicate ? cloneSequence(snd.Order) : new ModSequence();
			if(duplicate && seq.name) seq.name += ' (Copy)';
			snd.Sequences.splice(index, 0, seq);
			return (snd.currentSequence = index);
		});
	}
	removeSequence(index = this.snd.currentSequence): void {
		const { snd } = this;
		if(snd.Sequences.length <= 1) fail('The only sequence cannot be removed.');
		this.edit('Remove Sequence', 'orders', () => {
			snd.Sequences.splice(index, 1);
			if(index < snd.currentSequence || snd.currentSequence >= snd.Sequences.length) snd.currentSequence--;
		});
	}
	/** `newOrder` contains the old index of each sequence; sequences that are missing are removed. */
	rearrangeSequences(newOrder: readonly number[]): void {
		const { snd } = this;
		if(!newOrder.length || newOrder.length > this.specs.sequencesMax) fail('Invalid number of sequences.');
		this.edit('Rearrange Sequences', 'orders', () => {
			const old = snd.Sequences.slice();
			snd.Sequences.splice(0, old.length, ...newOrder.map(i => (old[i] ? cloneSequence(old[i]) : new ModSequence())));
			snd.currentSequence = Math.min(snd.currentSequence, snd.Sequences.length - 1);
		});
	}
	/** Moves every subsong, separated by stop items (---), to a sequence of its own (ModSequenceSet::SplitSubsongsToMultipleSequences). */
	splitSubsongs(): boolean {
		const { snd, specs } = this, first = snd.Sequences[0], length = first.lengthTailTrimmed();
		const isEnd = (pat: number): boolean => pat !== D.PATTERNINDEX_SKIP && !snd.isPattern(pat);
		if(snd.Sequences.length !== 1 || specs.sequencesMax <= 1 || !first.orders.slice(0, length).some(isEnd)) return false;
		this.edit('Split Subsongs', ['orders', 'pattern:*'], () => {
			for(let ord = first.orders.findIndex(isEnd); ord < length;) {
				while(ord < length && !snd.isPattern(first.orders[ord])) first.orders[ord++] = D.PATTERNINDEX_INVALID;
				if(ord >= length || snd.Sequences.length >= specs.sequencesMax) break;
				const start = ord, seq = new ModSequence();
				snd.Sequences.push(seq);
				for(; ord < length && !isEnd(first.orders[ord]); ord++) {
					const pat = first.orders[ord];
					seq.orders.push(pat);
					first.orders[ord] = D.PATTERNINDEX_INVALID;
					snd.Patterns[pat]?.forEach(m => {
						if(m.command === D.CMD_POSITIONJUMP && m.param >= start) m.param -= start;
					});
				}
			}
			snd.currentSequence = 0;
		});
		return true;
	}

	// ---------------------------------------------------------------- Channels

	/**
	 * Base operation for adding, removing, moving and duplicating channels: `newOrder` contains the old index of every
	 * channel, or null for a new one. Channels that are missing are removed.
	 */
	rearrangeChannels(newOrder: readonly (number | null)[]): void {
		const { snd, specs } = this, oldCount = snd.GetNumChannels();
		if(newOrder.length < specs.channelsMin || newOrder.length > specs.channelsMax) {
			fail(`The number of channels must be between ${specs.channelsMin} and ${specs.channelsMax}.`);
		}
		this.edit('Rearrange Channels', ['channels', 'pattern:*'], () => {
			const settings = snd.ChnSettings.slice();
			const isOld = (chn: number | null): chn is number => chn !== null && chn < oldCount;
			snd.ChnSettings.splice(0, oldCount, ...newOrder.map(chn => (isOld(chn) ? { ...settings[chn] } : defaultChannelSettings())));
			snd.Patterns.forEach((old, i) => {
				if(!old) return;
				const pat = copyPatternProperties(snd.insertPattern(i, old.numRows), old);
				for(let chn = 0; chn < newOrder.length; chn++) {
					const from = newOrder[chn];
					if(isOld(from)) for(let row = 0; row < old.numRows; row++) pat.set(row, chn, old.get(row, from));
				}
			});
			// Reset MOD panning (won't affect other module formats)
			if(snd.m_nType === MOD) setupMODPanning(snd);
			this.rearrangePlayingChannels(newOrder, oldCount);
		});
	}
	private rearrangePlayingChannels(newOrder: readonly (number | null)[], oldCount: number): void {
		const { snd } = this, { Chn } = snd.m_PlayState;
		// Reassign NNA channels (note: if we increase the number of channels, the lowest-indexed NNA channels will still be lost)
		for(let i = oldCount; i < Chn.length; i++) {
			const master = Chn[i].nMasterChn, index = master ? newOrder.lastIndexOf(master - 1) : -1;
			if(index >= 0) Chn[i].nMasterChn = index + 1;
			else Chn[i].Reset(ResetFlags.Total, snd, i, D.CHN_SYNCMUTE);
		}
		const old = newOrder.map(from => {
			if(from === null || from >= oldCount) return null;
			const chn = new ModChannel();
			chn.assign(Chn[from]);
			return chn;
		});
		for(let i = 0; i < Math.max(newOrder.length, oldCount); i++) {
			const src = old[i];
			if(src) Chn[i].assign(src);
			else Chn[i].Reset(ResetFlags.Total, snd, i, D.CHN_SYNCMUTE);
			if(newOrder[i] !== i) snd.m_opl?.NoteCut(i);
		}
		snd.InitAmigaResampler();
	}
	private channelIndices(): number[] { return this.snd.ChnSettings.map((_, i) => i); }

	/** Adds empty channels, by default at the end. */
	insertChannels(count = 1, position = this.snd.GetNumChannels()): void {
		const order: (number | null)[] = this.channelIndices();
		order.splice(position, 0, ...new Array<null>(count).fill(null));
		this.rearrangeChannels(order);
	}
	/** Inserts a copy of the channels after the last one of them. */
	duplicateChannels(channels: readonly number[]): void {
		const order = this.channelIndices();
		order.splice(Math.max(...channels) + 1, 0, ...channels);
		this.rearrangeChannels(order);
	}
	removeChannels(channels: readonly number[]): void { this.rearrangeChannels(this.channelIndices().filter(chn => !channels.includes(chn))); }
	/** Moves a channel so that it ends up at the given index. */
	moveChannel(from: number, to: number): void {
		const order = this.channelIndices();
		order.splice(to, 0, ...order.splice(from, 1));
		this.rearrangeChannels(order);
	}
	/** Channels that contain no notes or effects, see CModDoc::CheckUsedChannels. */
	unusedChannels(): number[] {
		const used = new Set<number>();
		for(const pat of this.snd.Patterns) {
			pat?.forEach((m, _row, chn) => {
				if(m.note || m.instr || m.volcmd || m.command) used.add(chn);
			});
		}
		return this.channelIndices().filter(chn => !used.has(chn));
	}

	/** Whether channel colors are saved in the current format */
	get hasChannelColors(): boolean { return (this.snd.m_nType & (XM | IT | MPT)) !== 0; }
	/** Changes the given properties. The color is removed if it is null. */
	setChannelProperties(chn: number, props: Omit<Partial<ModChannelSettings>, 'color'> & { color?: number | null }, options?: EditOptions): void {
		const { snd } = this, settings = snd.ChnSettings[chn] ?? fail(`Channel ${chn + 1} does not exist.`);
		this.edit('Channel Properties', 'channels', () => {
			if(props.szName !== undefined) settings.szName = props.szName.slice(0, D.MAX_CHANNELNAME - 1);
			if(props.nPan !== undefined) {
				settings.nPan = clamp(Math.round(props.nPan), 0, 256);
				settings.dwFlags &= ~D.CHN_SURROUND;
			}
			if(props.nVolume !== undefined) settings.nVolume = clamp(Math.round(props.nVolume), 0, 64);
			if(props.nMixPlugin !== undefined) settings.nMixPlugin = clamp(props.nMixPlugin, 0, D.MAX_MIXPLUGINS);
			if(props.dwFlags !== undefined) settings.dwFlags = props.dwFlags;
			if(props.color === null) delete settings.color;
			else if(props.color !== undefined) settings.color = props.color & 0xFFFFFF;
		}, options);
		const playing = snd.m_PlayState.Chn[chn];
		if(props.nVolume !== undefined) playing.nGlobalVol = settings.nVolume;
		if(props.nPan !== undefined || props.dwFlags !== undefined) {
			playing.nPan = settings.nPan;
			playing.nRestorePanOnNewNote = 0;
			playing.setFlag(D.CHN_SURROUND, settings.dwFlags & D.CHN_SURROUND);
		}
		if(props.dwFlags !== undefined) this.applyMute(chn);
	}
	isChannelMuted(chn: number): boolean { return (this.snd.ChnSettings[chn].dwFlags & D.CHN_MUTE) !== 0; }
	/** Muting is not part of the undo history. */
	muteChannel(chn: number, mute: boolean): void { this.muteChannels(i => (i === chn ? mute : this.isChannelMuted(i))); }
	/** Mutes the channels for which the function returns true, and unmutes all others. */
	muteChannels(isMuted: (chn: number) => boolean): void {
		const changed = this.channelIndices().filter(chn => this.isChannelMuted(chn) !== isMuted(chn));
		if(!changed.length) return;
		for(const chn of changed) {
			this.snd.ChnSettings[chn].dwFlags ^= D.CHN_MUTE;
			this.applyMute(chn);
		}
		// The other formats don't save the state.
		this.notify(['channels'], (this.snd.m_nType & (S3M | IT | MPT)) !== 0);
	}
	private applyMute(chn: number): void {
		const mute = this.isChannelMuted(chn);
		this.snd.m_PlayState.Chn.forEach((c, i) => {
			if(i === chn || (i >= this.snd.GetNumChannels() && c.nMasterChn === chn + 1)) {
				c.setFlag(D.CHN_MUTE, false);
				c.setFlag(D.CHN_SYNCMUTE, mute);
			}
		});
	}
	/** Mutes all other channels, or unmutes everything if this is already the case. */
	soloChannel(chn: number): void {
		const isSolo = this.channelIndices().every(i => this.isChannelMuted(i) === (i !== chn));
		this.muteChannels(i => !isSolo && i !== chn);
	}

	// ---------------------------------------------------------------- Samples

	/** Finds a sample slot without data that no instrument other than `targetInstrument` refers to (CSoundFile::GetNextFreeSample). */
	nextFreeSample(targetInstrument = 0): number {
		const { snd, specs } = this;
		const isUsedBy = (smp: number, ins: number): boolean => snd.Instruments[ins]?.Keyboard.subarray(0, 120).includes(smp) ?? false;
		for(const anyName of [false, true]) {
			for(let i = 1; i <= specs.samplesMax; i++) {
				const smp = snd.Samples[i], exists = i <= snd.m_nSamples;
				const isOwn = targetInstrument > 0 && isUsedBy(i, targetInstrument);
				if(exists && smp.uFlags & D.CHN_ADLIB && !isOwn) continue;
				if(!isOwn && exists && (smp.HasSampleData() || (smp.name && !anyName && !targetInstrument))) continue;
				if(!snd.Instruments.some((_, ins) => ins !== targetInstrument && isUsedBy(i, ins))) return i;
			}
		}
		return fail(`The ${this.formatName} format only allows ${specs.samplesMax} samples.`);
	}
	/** Adds an empty sample, or a copy of another one, and returns its index. */
	insertSample(duplicate = 0): number {
		const { snd } = this, index = this.nextFreeSample();
		if(index > 255 && !snd.m_nInstruments) fail('Only 255 samples can be used without instruments.');
		return this.edit(duplicate ? 'Duplicate Sample' : 'Insert Sample', ['sample:count', `sample:${index}`], () => {
			const isNew = index > snd.m_nSamples;
			if(isNew) snd.setNumSamples(index);
			const smp = snd.Samples[index], name = smp.name;
			if(duplicate) {
				copySample(smp, snd.Samples[duplicate]);
			} else {
				copySample(smp, new ModSample(snd.m_nType));
				smp.name = isNew || !name ? 'untitled' : name;
			}
			return index;
		});
	}
	/** Removes the content of a sample slot. Unused slots at the end are removed. */
	removeSample(index: number): void {
		const { snd } = this;
		if(index < 1 || index > snd.m_nSamples) fail(`Sample ${index} does not exist.`);
		this.edit('Remove Sample', 'sample:*', () => {
			copySample(snd.Samples[index], new ModSample(snd.m_nType));
			stopNotes(snd, snd.Samples[index]);
			const min = snd.m_nType === MOD ? 31 : 1;
			while(snd.m_nSamples > min && !snd.Samples[snd.m_nSamples].name && !snd.Samples[snd.m_nSamples].HasSampleData()) snd.m_nSamples--;
		});
	}
	/**
	 * Base operation for adding, removing, moving and duplicating samples. `newOrder` contains the old number of every sample, starting with
	 * that of the first one, or 0 for an empty one. All references in the instruments or patterns are adjusted.
	 */
	rearrangeSamples(newOrder: readonly number[]): void {
		const { snd, specs } = this;
		if(newOrder.length > specs.samplesMax) fail(`The ${this.formatName} format only allows ${specs.samplesMax} samples.`);
		const parts: Part[] = ['sample:*', snd.m_nInstruments ? 'instrument:*' : 'pattern:*'];
		this.edit('Rearrange Samples', parts, () => {
			const oldCount = snd.m_nSamples, old = snd.Samples.slice(0, oldCount + 1), used = new Set<ModSample>();
			// Moving the objects instead of their content keeps notes playing.
			const samples = newOrder.map(i => {
				if(i < 1 || i > oldCount) return new ModSample(snd.m_nType);
				const smp = used.has(old[i]) ? cloneSample(old[i]) : old[i];
				used.add(smp);
				return smp;
			});
			for(const smp of old) if(!used.has(smp) && smp !== snd.Samples[0]) stopNotes(snd, smp);
			snd.Samples.splice(1, snd.Samples.length - 1, ...samples);
			snd.m_nSamples = samples.length;
			const newIndex = (i: number): number => (i > oldCount || i < 1 ? 0 : newOrder.indexOf(i) + 1);
			if(snd.m_nInstruments) {
				for(const ins of snd.Instruments) if(ins) for(let i = 0; i < ins.Keyboard.length; i++) ins.Keyboard[i] = newIndex(ins.Keyboard[i]);
			} else {
				this.remapInstruments(newIndex, oldCount);
			}
		});
	}
	private remapInstruments(newIndex: (instr: number) => number, count: number): void {
		const remap = (m: ModCommand): void => {
			if(m.instr && m.instr <= count && m.note !== D.NOTE_PC && m.note !== D.NOTE_PCS) m.instr = newIndex(m.instr);
		};
		for(const pat of this.snd.Patterns) pat?.forEach(remap);
	}

	// ---------------------------------------------------------------- Instruments

	/** The first call in a module without instruments creates one for every existing sample (CModDoc::ConvertSamplesToInstruments). */
	convertSamplesToInstruments(): void {
		if(!this.specs.instrumentsMax) fail(`The ${this.formatName} format does not support instruments.`);
		this.edit('Convert Samples to Instruments', ['instrument:*'], () => convertSamplesToInstruments(this.snd));
	}
	/** Removes all instruments. The notes in the patterns are adjusted so that they play the right samples. */
	convertInstrumentsToSamples(): void {
		const { snd } = this;
		if(!snd.m_nInstruments) return;
		if(snd.m_nType === XM) fail('Samples can only be used through instruments in the XM format.');
		this.edit('Convert Instruments to Samples', ['instrument:*', 'pattern:*'], () => {
			convertInstrumentsToSamples(snd);
			for(const ins of snd.Instruments) if(ins) stopNotes(snd, ins);
			snd.Instruments.length = 1;
			snd.m_nInstruments = 0;
		});
	}
	/**
	 * Adds an instrument and returns its index. It uses the given sample (0 = none), by default a free one.
	 * If there have only been samples before, they are converted to instruments first.
	 */
	insertInstrument({ sample, duplicate = 0 }: { sample?: number; duplicate?: number } = {}): number {
		const { snd, specs } = this;
		if(!specs.instrumentsMax) fail(`The ${this.formatName} format does not support instruments.`);
		return this.edit(duplicate ? 'Duplicate Instrument' : 'Insert Instrument', ['instrument:*'], () => {
			if(!snd.m_nInstruments && snd.Samples.slice(1, snd.m_nSamples + 1).some(smp => smp.HasSampleData())) convertSamplesToInstruments(snd);
			let index = 1;
			while(snd.Instruments[index]) index++;
			if(index > specs.instrumentsMax) fail(`The ${this.formatName} format only allows ${specs.instrumentsMax} instruments.`);
			while(snd.Instruments.length <= index) snd.Instruments.push(null);
			snd.m_nInstruments = Math.max(snd.m_nInstruments, index);
			const source = snd.Instruments[duplicate];
			if(source) {
				snd.Instruments[index] = cloneInstrument(source);
			} else {
				if(sample === undefined) {
					sample = this.nextFreeSample();
					if(sample > snd.m_nSamples) sample = this.insertSample();
				}
				snd.Instruments[index] = new ModInstrument(sample);
			}
			return index;
		});
	}
	/** Removes an instrument, and optionally the samples that only it uses. */
	removeInstrument(index: number, removeSamples = false): void {
		const { snd } = this, ins = snd.Instruments[index] ?? fail(`Instrument ${index} does not exist.`);
		this.edit('Remove Instrument', removeSamples ? ['instrument:*', 'sample:*'] : ['instrument:*'], () => {
			const samples = new Set(ins.Keyboard.subarray(0, 120));
			stopNotes(snd, ins);
			snd.Instruments[index] = null;
			if(removeSamples) {
				for(const other of snd.Instruments) for(const smp of other?.Keyboard.subarray(0, 120) ?? []) samples.delete(smp);
				for(const smp of samples) if(smp > 0 && smp <= snd.m_nSamples) this.removeSampleData(smp);
			}
			while(snd.m_nInstruments && !snd.Instruments[snd.m_nInstruments]) snd.m_nInstruments--;
			snd.Instruments.length = snd.m_nInstruments + 1;
		});
	}
	private removeSampleData(index: number): void {
		copySample(this.snd.Samples[index], new ModSample(this.snd.m_nType));
		stopNotes(this.snd, this.snd.Samples[index]);
	}
	/** Like {@link rearrangeSamples}, but for instruments. */
	rearrangeInstruments(newOrder: readonly number[]): void {
		const { snd, specs } = this;
		if(!snd.m_nInstruments) fail('The module has no instruments.');
		if(newOrder.length > specs.instrumentsMax) fail(`The ${this.formatName} format only allows ${specs.instrumentsMax} instruments.`);
		this.edit('Rearrange Instruments', ['instrument:*', 'pattern:*'], () => {
			const oldCount = snd.m_nInstruments, old = snd.Instruments.slice(), used = new Set<ModInstrument>();
			const instruments = newOrder.map(i => {
				const src = i > 0 ? old[i] : null;
				if(!src) return i > 0 ? null : new ModInstrument();
				const ins = used.has(src) ? cloneInstrument(src) : src;
				used.add(ins);
				return ins;
			});
			for(const ins of old) if(ins && !used.has(ins)) stopNotes(snd, ins);
			snd.Instruments.splice(1, snd.Instruments.length - 1, ...instruments);
			snd.m_nInstruments = instruments.length;
			this.remapInstruments(i => newOrder.indexOf(i) + 1, oldCount);
		});
	}

	// ---------------------------------------------------------------- Plugins

	/** Puts a plugin into a slot (starting at 0). The routing of a previous one is kept. */
	setPlugin(slot: number, type: PluginType): void {
		const { snd, specs } = this;
		if(!specs.supportsPlugins) fail(`The ${this.formatName} format does not support plugins.`);
		if(!(slot >= 0 && slot < D.MAX_MIXPLUGINS)) fail(`Plugin slots must be between 1 and ${D.MAX_MIXPLUGINS}.`);
		this.edit('Insert Plugin', 'song', () => {
			while(snd.m_MixPlugins.length <= slot) snd.m_MixPlugins.push(null);
			const old = snd.m_MixPlugins[slot], plug = new MixPluginSlot();
			if(old) Object.assign(plug, { routingFlags: old.routingFlags, outputRouting: old.outputRouting, mixMode: old.mixMode, dryRatio: old.dryRatio });
			Object.assign(plug, { pluginId1: type.id1, pluginId2: type.id2, name: type.name, libraryName: type.name, gain: old?.gain || 10 });
			snd.m_MixPlugins[slot] = plug;
			snd.createPlugins();
			plug.pluginData = snd.m_plugins[slot]!.saveParameters();
		});
	}
	setPluginProperties(slot: number, props: Partial<PluginProperties>, options?: EditOptions): void {
		const { snd } = this, plug = snd.m_MixPlugins[slot] ?? fail(`There is no plugin in slot ${slot + 1}.`);
		const { outputPlugin: output } = props;
		if(output !== undefined && output !== null && (output <= slot || output >= D.MAX_MIXPLUGINS)) fail('The output can only be sent to a plugin in a later slot.');
		this.edit('Plugin Properties', 'song', () => {
			Object.assign(plug, props);
			plug.name = plug.name.slice(0, 31);
			plug.gain = clamp(Math.round(plug.gain), 1, 80);
			plug.dryRatio = clamp(plug.dryRatio, 0, 1);
			const plugin = snd.m_plugins[slot];
			if(props.dryRatio !== undefined) plugin?.setDryRatio(plug.dryRatio);
			plugin?.recalculateGain();
		}, options);
	}
	/** Runs a function that changes a plugin, and stores its parameters in the module. */
	private editPlugin(slot: number, fn: (plugin: MixPlugin) => void, options?: EditOptions): void {
		const plugin = this.snd.m_plugins[slot] ?? fail(`There is no known plugin in slot ${slot + 1}.`);
		this.edit('Plugin Parameter', 'song', () => {
			fn(plugin);
			this.snd.m_MixPlugins[slot]!.pluginData = plugin.saveParameters();
		}, options);
	}
	/** `value` is between 0 and 1. */
	setPluginParameter(slot: number, index: number, value: number, options?: EditOptions): void {
		this.editPlugin(slot, plugin => plugin.setParameter(index, value), options);
	}
	/** Selects the parameter of the output plugin that is controlled by an LFO; null = none. */
	setLfoTarget(slot: number, index: number | null): void {
		if(!(this.snd.m_plugins[slot] instanceof LFOPlugin)) fail(`There is no LFO in slot ${slot + 1}.`);
		this.editPlugin(slot, plugin => { (plugin as LFOPlugin).targetParameter = index; });
	}

	/** Removes plugins and redirects everything that has been sent to them to the master output. */
	removePlugins(slots: readonly number[]): void {
		const { snd } = this;
		this.edit('Remove Plugins', 'song', () => {
			for(const slot of slots) {
				snd.m_MixPlugins[slot] = null;
				for(const plug of snd.m_MixPlugins) if(plug?.outputPlugin === slot) plug.outputPlugin = null;
			}
			while(snd.m_MixPlugins.length && !snd.m_MixPlugins[snd.m_MixPlugins.length - 1]) snd.m_MixPlugins.pop();
			snd.createPlugins();
		});
	}
}
