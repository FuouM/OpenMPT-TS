// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of mptrack/Undo.cpp, based on snapshots of the modified parts of the module.

import type { ModChannelSettings } from '../channel.ts';
import * as D from '../defs.ts';
import { InstrumentEnvelope, ModInstrument } from '../instrument.ts';
import { MixPluginSlot } from '../mixplugin.ts';
import { Pattern } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { OPL } from '../opl.ts';
import { ModSample } from '../sample.ts';
import { ModSequence } from '../sequence.ts';
import { muldivr } from '../util.ts';

/**
 * A part of the module that can be restored independently:
 * `song` covers all global properties including plugins, macros and tunings, `orders` all sequences and
 * `channels` the channel settings. Samples and instruments are numbered from 1.
 * `pattern:*`, `sample:*` and `instrument:*` stand for all items including their number.
 */
export type Part = 'song' | 'orders' | 'channels' | `pattern:${number}` | `sample:${number}` | `instrument:${number}`
	| 'pattern:*' | 'sample:*' | 'instrument:*' | 'pattern:count' | 'sample:count' | 'instrument:count';

/** Everything, for operations that may change any part of the module. */
export const ALL_PARTS: readonly Part[] = ['song', 'orders', 'channels', 'pattern:*', 'sample:*', 'instrument:*'];

/** Kind of parts that a scoped undo is limited to, or a single part such as `sample:3`. */
export type UndoScope = 'song' | 'orders' | 'channels' | 'pattern' | 'sample' | 'instrument' | Part;

export interface UndoStep {
	readonly description: string;
	readonly parts: ReadonlyMap<Part, Snapshot>;
	/** Steps after which the older ones cannot be undone independently, such as format changes. */
	readonly barrier: boolean;
	readonly mergeKey: string | undefined;
	readonly size: number;
}

/** State of a part. `null` if the item does not exist. */
type Snapshot = unknown;

type Waveform = ModSample['data'];
interface SampleSnapshot {
	readonly fields: Record<string, unknown>;
	readonly data: Waveform;
	readonly start: number;
}

const SONG_FIELDS = [
	'm_nType', 'm_globalScript', 'm_songName', 'm_songMessage', 'm_songArtist', 'charset', 'formatType', 'formatName', 'trackerName',
	'originalFormatType', 'originalFormatName', 'containerType', 'm_SongFlags', 'm_playBehaviour', 'm_nTempoMode', 'm_nMixLevels', 'm_nResampling',
	'm_nDefaultGlobalVolume', 'm_nSamplePreAmp', 'm_nVSTiVolume', 'm_nDefaultRowsPerBeat', 'm_nDefaultRowsPerMeasure', 'm_nMinPeriod', 'm_nMaxPeriod',
	'm_dwLastSavedWithVersion', 'm_dwCreatedWithVersion', 'm_fileHistory', 'm_tempoSwing',
] as const;

// ---------------------------------------------------------------- Generic helpers

const isTyped = (v: unknown): v is Uint8Array => ArrayBuffer.isView(v);
const isPlain = (v: object): boolean => Object.getPrototypeOf(v) === Object.prototype;

/** Copies arrays, typed arrays and plain objects. Instances of classes are shared. */
function cloneValue<T>(v: T): T {
	if(typeof v !== 'object' || v === null) return v;
	if(isTyped(v)) return v.slice() as T;
	if(Array.isArray(v)) return v.map(cloneValue) as T;
	if(v instanceof InstrumentEnvelope) return Object.assign(new InstrumentEnvelope(), cloneFields(v)) as T;
	return isPlain(v) ? cloneFields(v) as T : v;
}
const cloneFields = (v: object): Record<string, unknown> => Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cloneValue(x)]));

function equal(a: unknown, b: unknown): boolean {
	if(Object.is(a, b)) return true;
	if(typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
	if(Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
	if(isTyped(a) || Array.isArray(a)) {
		const x = a as ArrayLike<unknown>, y = b as ArrayLike<unknown>;
		if(x.length !== y.length) return false;
		const typed = isTyped(a);
		for(let i = 0; i < x.length; i++) if(x[i] !== y[i] && (typed || !equal(x[i], y[i]))) return false;
		return true;
	}
	if(!isPlain(a) && !(a instanceof InstrumentEnvelope)) return false;
	const keys = Object.keys(a);
	return keys.length === Object.keys(b).length
		&& keys.every(k => equal((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** Overwrites the content of an object and its typed arrays and envelopes, some of which are read-only properties. */
function assignFields(target: object, source: Record<string, unknown>): void {
	const t = target as Record<string, unknown>;
	for(const [key, value] of Object.entries(source)) {
		const old = t[key];
		if(isTyped(old) && isTyped(value) && old.length === value.length) old.set(value);
		else if(old instanceof InstrumentEnvelope) Object.assign(old, cloneFields(value as object));
		else t[key] = cloneValue(value);
	}
}

function sameWaveform(a: SampleSnapshot, b: SampleSnapshot): boolean {
	if(a.data === b.data) return true;
	if(!a.data || !b.data || a.data.constructor !== b.data.constructor) return false;
	const flags = a.fields.uFlags as number, length = a.fields.nLength as number;
	if(length !== b.fields.nLength || (flags ^ (b.fields.uFlags as number)) & D.CHN_STEREO) return false;
	const count = length * (flags & D.CHN_STEREO ? 2 : 1);
	for(let i = 0, p = a.start, q = b.start; i < count; i++) if(a.data[p++] !== b.data[q++]) return false;
	return true;
}

// ---------------------------------------------------------------- Copies of module parts

export function clonePattern(src: Pattern): Pattern {
	const pat = new Pattern(src.numRows, src.numChannels);
	pat.cells.set(src.cells);
	return copyPatternProperties(pat, src);
}
/** Copies everything but the cells. */
export function copyPatternProperties(pat: Pattern, src: Pattern): Pattern {
	pat.name = src.name;
	pat.rowsPerBeat = src.rowsPerBeat;
	pat.rowsPerMeasure = src.rowsPerMeasure;
	pat.tempoSwing = src.tempoSwing.slice();
	return pat;
}
const samePattern = (a: Pattern, b: Pattern): boolean => a.numRows === b.numRows && a.numChannels === b.numChannels
	&& a.name === b.name && a.rowsPerBeat === b.rowsPerBeat && a.rowsPerMeasure === b.rowsPerMeasure
	&& equal(a.tempoSwing, b.tempoSwing) && equal(a.cells, b.cells);

export function cloneSequence(src: ModSequence): ModSequence {
	const seq = new ModSequence();
	seq.orders.push(...src.orders);
	return Object.assign(seq, { name: src.name, restartPos: src.restartPos, defaultTempo: src.defaultTempo, defaultSpeed: src.defaultSpeed });
}

export const cloneInstrument = (src: ModInstrument): ModInstrument => copyInstrument(new ModInstrument(), src);
export function copyInstrument(target: ModInstrument, src: ModInstrument): ModInstrument {
	assignFields(target, cloneFields(src));
	return target;
}

/** Overwrites a sample with another one. The waveform is shared unless `copyData` is set. */
export function copySample(target: ModSample, src: ModSample, copyData = true): ModSample {
	const { data, start, ...fields } = src;
	assignFields(target, fields as unknown as Record<string, unknown>);
	target.data = copyData ? data?.slice() ?? null : data;
	target.start = start;
	return target;
}
export const cloneSample = (src: ModSample): ModSample => copySample(new ModSample(), src);

export const clonePlugin = (src: MixPluginSlot): MixPluginSlot =>
	Object.assign(new MixPluginSlot(), src, { pluginData: src.pluginData.slice() });
const samePlugin = (a: MixPluginSlot | null, b: MixPluginSlot | null): boolean => a === b || (!!a && !!b && equal({ ...a }, { ...b }));

// ---------------------------------------------------------------- Playing notes

/** Adapts the playing notes to a sample that has been changed (ctrlChn::ReplaceSample, ModSample::UpdateLoopPoints). */
export function updatePlayingSample(snd: SoundFile, smp: ModSample): void {
	for(const chn of snd.m_PlayState.Chn) {
		if(chn.pModSample !== smp) continue;
		if(!smp.HasSampleData()) {
			chn.pCurrentSample = false;
			chn.position = 0n;
			chn.nLength = chn.nLoopStart = chn.nLoopEnd = 0;
			continue;
		}
		if(chn.posUInt() > smp.nLength) chn.position = 0n;
		if(chn.nLength > 0) {
			const sustain = !(chn.dwFlags & D.CHN_KEYOFF) && (smp.uFlags & D.CHN_SUSTAINLOOP) !== 0;
			const looped = sustain || (smp.uFlags & D.CHN_LOOP) !== 0;
			const bidi = (smp.uFlags & (sustain ? D.CHN_PINGPONGSUSTAIN : D.CHN_PINGPONGLOOP)) !== 0;
			chn.nLoopStart = sustain ? smp.nSustainStart : smp.nLoopStart;
			chn.nLoopEnd = sustain ? smp.nSustainEnd : smp.nLoopEnd;
			// Notes in a loop end at its end, others at the end of the sample.
			chn.nLength = looped ? chn.nLoopEnd : smp.nLength;
			chn.setFlag(D.CHN_LOOP, looped);
			chn.setFlag(D.CHN_PINGPONGLOOP, looped && bidi);
			if(chn.posUInt() > chn.nLength) {
				chn.setPos(chn.nLoopStart);
				chn.setFlag(D.CHN_PINGPONGFLAG, false);
			}
			if(!bidi) chn.setFlag(D.CHN_PINGPONGFLAG, false);
		}
		chn.setFlag(D.CHN_16BIT, smp.is16Bit);
		chn.setFlag(D.CHN_STEREO, smp.uFlags & D.CHN_STEREO);
		if(chn.nC5Speed && smp.nC5Speed && !snd.UseFinetuneAndTranspose()) {
			chn.nPeriod = snd.PeriodsAreFrequencies()
				? muldivr(chn.nPeriod, smp.nC5Speed, chn.nC5Speed)
				: muldivr(chn.nPeriod, chn.nC5Speed, smp.nC5Speed);
		}
		chn.nC5Speed = smp.nC5Speed;
		chn.nTranspose = smp.RelativeTone;
		chn.nFineTune = smp.nFineTune;
	}
}

/** Ends all notes that use a removed sample or instrument. */
export function stopNotes(snd: SoundFile, object: ModSample | ModInstrument): void {
	snd.m_PlayState.Chn.forEach((chn, i) => {
		if(chn.pModSample !== object && chn.pModInstrument !== object) return;
		chn.Stop();
		chn.nLength = 0;
		chn.pModSample = null;
		chn.pModInstrument = null;
		snd.m_opl?.NoteCut(i);
	});
}

// ---------------------------------------------------------------- Snapshots

/** Captures a part. Waveforms are referenced and must not be modified in place afterwards. */
function capture(snd: SoundFile, part: Part): Snapshot {
	const [kind, item] = part.split(':');
	const index = Number(item);
	switch(kind) {
	case 'pattern': {
		if(item === 'count') return snd.Patterns.length;
		const pat = snd.Patterns[index];
		return pat ? clonePattern(pat) : null;
	}
	case 'sample': {
		if(item === 'count') return snd.m_nSamples;
		const smp = snd.Samples[index];
		if(!smp || index > snd.m_nSamples) return null;
		const { data, start, ...fields } = smp;
		return { fields: cloneFields(fields), data, start } satisfies SampleSnapshot;
	}
	case 'instrument': {
		if(item === 'count') return snd.m_nInstruments;
		const ins = snd.Instruments[index];
		return ins && index <= snd.m_nInstruments ? cloneInstrument(ins) : null;
	}
	case 'orders':
		return { current: snd.currentSequence, sequences: snd.Sequences.map(cloneSequence) };
	case 'channels':
		return snd.ChnSettings.map(chn => ({ ...chn }));
	default:
		return {
			fields: Object.fromEntries(SONG_FIELDS.map(key => [key, cloneValue(snd[key])])),
			plugins: snd.m_MixPlugins.map(plug => plug && clonePlugin(plug)),
			tunings: snd.m_tunings.tunings.slice(),
			macros: cloneFields(snd.m_MidiCfg),
		};
	}
}

type OrdersSnapshot = { current: number; sequences: ModSequence[] };
type SongSnapshot = { fields: Record<string, unknown>; plugins: (MixPluginSlot | null)[]; tunings: unknown[]; macros: Record<string, unknown> };

function sameSnapshot(part: Part, a: Snapshot, b: Snapshot): boolean {
	if(a === b) return true;
	if(a === null || b === null) return false;
	if(part.endsWith(':count')) return false;
	switch(part.split(':')[0]) {
	case 'pattern': return samePattern(a as Pattern, b as Pattern);
	case 'sample': {
		const [x, y] = [a as SampleSnapshot, b as SampleSnapshot];
		return equal(x.fields, y.fields) && sameWaveform(x, y);
	}
	case 'instrument': return equal(cloneFields(a as object), cloneFields(b as object));
	case 'orders': {
		const [x, y] = [a as OrdersSnapshot, b as OrdersSnapshot];
		return x.current === y.current && x.sequences.length === y.sequences.length
			&& x.sequences.every((seq, i) => equal({ ...seq }, { ...y.sequences[i] }));
	}
	case 'channels': return equal(a, b);
	default: {
		const [x, y] = [a as SongSnapshot, b as SongSnapshot];
		return equal(x.fields, y.fields) && equal(x.macros, y.macros)
			&& x.tunings.length === y.tunings.length && x.tunings.every((t, i) => t === y.tunings[i])
			&& x.plugins.length === y.plugins.length && x.plugins.every((p, i) => samePlugin(p, y.plugins[i]));
	}
	}
}

function restore(snd: SoundFile, part: Part, state: Snapshot): void {
	const [kind, item] = part.split(':');
	const index = Number(item);
	switch(kind) {
	case 'pattern':
		if(item === 'count') {
			snd.Patterns.length = state as number;
		} else {
			while(snd.Patterns.length <= index) snd.Patterns.push(null);
			snd.Patterns[index] = state === null ? null : clonePattern(state as Pattern);
		}
		break;
	case 'sample': {
		if(item === 'count') {
			snd.setNumSamples(state as number);
			break;
		}
		while(snd.Samples.length <= index) snd.Samples.push(new ModSample());
		const smp = snd.Samples[index];
		if(state === null) {
			stopNotes(snd, smp);
			snd.Samples[index] = new ModSample(snd.m_nType);
			break;
		}
		const { fields, data, start } = state as SampleSnapshot;
		assignFields(smp, fields);
		smp.data = data;
		smp.start = start;
		if(smp.uFlags & D.CHN_ADLIB) snd.m_opl ??= new OPL(snd.m_nMixingFreq);
		smp.precomputeLoops(snd.m_playBehaviour[D.kITPingPongMode] !== 0);
		updatePlayingSample(snd, smp);
		break;
	}
	case 'instrument': {
		if(item === 'count') {
			snd.m_nInstruments = state as number;
			snd.Instruments.length = snd.m_nInstruments + 1;
			break;
		}
		while(snd.Instruments.length <= index) snd.Instruments.push(null);
		const ins = snd.Instruments[index];
		if(state === null) {
			if(ins) stopNotes(snd, ins);
			snd.Instruments[index] = null;
		} else {
			snd.Instruments[index] = copyInstrument(ins ?? new ModInstrument(), state as ModInstrument);
		}
		break;
	}
	case 'orders': {
		const { current, sequences } = state as OrdersSnapshot;
		snd.Sequences.splice(0, snd.Sequences.length, ...sequences.map(cloneSequence));
		snd.currentSequence = current;
		break;
	}
	case 'channels': {
		const channels = (state as ModChannelSettings[]).map(chn => ({ ...chn }));
		snd.ChnSettings.splice(0, snd.ChnSettings.length, ...channels);
		break;
	}
	default: {
		const { fields, plugins, tunings, macros } = state as SongSnapshot;
		assignFields(snd, fields);
		snd.SetMixLevels(snd.m_nMixLevels);
		const pluginsChanged = plugins.length !== snd.m_MixPlugins.length || plugins.some((p, i) => !samePlugin(p, snd.m_MixPlugins[i]));
		snd.m_MixPlugins.splice(0, snd.m_MixPlugins.length, ...plugins.map(plug => plug && clonePlugin(plug)));
		if(pluginsChanged) snd['createPlugins']();
		snd.m_tunings.tunings.splice(0, snd.m_tunings.tunings.length, ...(tunings as typeof snd.m_tunings.tunings));
		assignFields(snd.m_MidiCfg, macros);
	}
	}
}

/** Approximate memory usage in bytes. */
function sizeOf(state: Snapshot): number {
	if(state instanceof Pattern) return state.cells.length;
	return (state as SampleSnapshot | null)?.data?.byteLength ?? 64;
}

// ---------------------------------------------------------------- Undo history

export interface EditOptions {
	/** Consecutive edits with the same key, such as the movement of a slider, become a single step. */
	merge?: string;
}

/**
 * Undo and redo buffers. Each step contains the state of all parts of the module that it changed.
 * It is possible to undo only the steps of one scope, as long as they do not depend on later steps.
 */
export class UndoHistory {
	maxSteps = 200;
	/** Maximum total size of the snapshots in bytes; the last step is always kept. */
	maxSize = 256 * 1024 * 1024;
	private readonly snd: SoundFile;
	private readonly undoSteps: UndoStep[] = [];
	private readonly redoSteps: UndoStep[] = [];
	private nesting: { before: Map<Part, Snapshot>; wildcards: Set<Part> } | null = null;

	constructor(snd: SoundFile) { this.snd = snd; }

	/** Replaces wildcards by all existing items. */
	private expand(parts: Iterable<Part>): Part[] {
		const { snd } = this, out = new Set<Part>();
		for(const part of parts) {
			if(part.endsWith(':*')) {
				const kind = part.slice(0, -2) as 'pattern' | 'sample' | 'instrument';
				const first = kind === 'pattern' ? 0 : 1;
				const end = kind === 'pattern' ? snd.Patterns.length : kind === 'sample' ? snd.m_nSamples + 1 : snd.m_nInstruments + 1;
				out.add(`${kind}:count`);
				for(let i = first; i < end; i++) out.add(`${kind}:${i}`);
			} else {
				out.add(part);
			}
		}
		return [...out];
	}

	private prepare(before: Map<Part, Snapshot>, parts: readonly Part[]): void {
		if(parts.some(part => part.startsWith('sample:'))) this.snd.restoreSamples();
		for(const part of this.expand(parts)) if(!before.has(part)) before.set(part, capture(this.snd, part));
		// Samples that are named explicitly may be modified in place.
		for(const part of parts) {
			if(!part.startsWith('sample:') || part.endsWith(':*') || part.endsWith(':count')) continue;
			const smp = this.snd.Samples[Number(part.slice(7))];
			if(smp?.data) smp.data = smp.data.slice();
		}
	}

	/**
	 * Runs a function that modifies the given parts of the module and creates an undo step for the changes.
	 * If the function throws, everything is restored. An edit within another edit becomes a part of it.
	 * Waveforms of samples may only be modified in place if the sample is named individually in `parts`.
	 * @returns the parts that have been changed (empty for nested edits)
	 */
	edit<T>(description: string, parts: readonly Part[], fn: () => T, options: EditOptions = {}): { result: T; changed: Part[] } {
		if(this.nesting) {
			this.prepare(this.nesting.before, parts);
			for(const part of parts) if(part.endsWith(':*')) this.nesting.wildcards.add(part);
			return { result: fn(), changed: [] };
		}
		const { snd } = this, before = new Map<Part, Snapshot>();
		const wildcards = new Set(parts.filter(part => part.endsWith(':*')));
		const numChannels = snd.GetNumChannels(), type = snd.m_nType;
		this.nesting = { before, wildcards };
		let result: T;
		try {
			this.prepare(before, parts);
			result = fn();
		} catch(e) {
			this.addNewItems(before, wildcards);
			this.apply(before);
			throw e;
		} finally {
			this.nesting = null;
		}
		this.addNewItems(before, wildcards);

		const changed: Part[] = [];
		for(const [part, state] of before) {
			const now = capture(snd, part);
			if(!sameSnapshot(part, state, now)) {
				changed.push(part);
				continue;
			}
			before.delete(part);
			// Keep sharing the waveform if only a copy of it has been made.
			if(part.startsWith('sample:') && state && !part.endsWith(':count')) snd.Samples[Number(part.slice(7))].data = (state as SampleSnapshot).data;
		}
		for(const part of changed) {
			if(!part.startsWith('sample:') || part.endsWith(':count')) continue;
			const state = before.get(part) as SampleSnapshot | null, smp = snd.Samples[Number(part.slice(7))];
			const now = capture(snd, part) as SampleSnapshot | null;
			if(smp?.uFlags & D.CHN_ADLIB) snd.m_opl ??= new OPL(snd.m_nMixingFreq);
			if(smp && state && now && smp.data !== state.data && sameWaveform(state, now)) {
				smp.data = state.data;
				smp.start = state.start;
			}
			smp?.precomputeLoops(snd.m_playBehaviour[D.kITPingPongMode] !== 0);
			if(smp) updatePlayingSample(snd, smp);
		}
		if(!changed.length) return { result, changed };

		const barrier = numChannels !== snd.GetNumChannels() || type !== snd.m_nType;
		const last = this.undoSteps[this.undoSteps.length - 1];
		if(options.merge !== undefined && last?.mergeKey === options.merge && !this.redoSteps.length) {
			const merged = new Map(last.parts);
			for(const [part, state] of before) if(!merged.has(part)) merged.set(part, state);
			this.undoSteps[this.undoSteps.length - 1] = makeStep(last.description, merged, last.barrier || barrier, options.merge);
		} else {
			this.undoSteps.push(makeStep(description, before, barrier, options.merge));
		}
		this.dropConflictingRedo(new Set(changed), barrier);
		this.limit();
		return { result, changed };
	}
	/** Items that did not exist before the edit. */
	private addNewItems(before: Map<Part, Snapshot>, wildcards: Iterable<Part>): void {
		for(const part of this.expand(wildcards)) if(!before.has(part)) before.set(part, null);
	}

	/** Redo steps that have nothing in common with a new edit stay available. */
	private dropConflictingRedo(changed: Set<Part>, barrier: boolean): void {
		if(barrier) this.redoSteps.length = 0;
		// The last step in the array is the next one to be redone.
		for(let i = this.redoSteps.length - 1; i >= 0; i--) {
			const step = this.redoSteps[i];
			if(step.barrier) {
				this.redoSteps.splice(0, i + 1);
				break;
			}
			if(![...step.parts.keys()].some(part => changed.has(part))) continue;
			for(const part of step.parts.keys()) changed.add(part);
			this.redoSteps.splice(i, 1);
		}
	}
	private limit(): void {
		const { undoSteps } = this;
		let size = undoSteps.reduce((sum, step) => sum + step.size, 0);
		while(undoSteps.length > 1 && (undoSteps.length > this.maxSteps || size > this.maxSize)) size -= undoSteps.shift()!.size;
	}

	/** Restores parts, with counts being applied at the end because items may be added and removed. */
	private apply(parts: ReadonlyMap<Part, Snapshot>): void {
		const { snd } = this;
		const type = snd.m_nType, numChannels = snd.GetNumChannels();
		if([...parts.keys()].some(part => part.startsWith('sample:'))) snd.restoreSamples();
		const isCount = (part: Part): boolean => part.endsWith(':count');
		// The global properties determine how loops are precomputed and how new samples are initialised.
		if(parts.has('song')) restore(snd, 'song', parts.get('song'));
		for(const [part, state] of parts) if(part !== 'song' && !isCount(part)) restore(snd, part, state);
		for(const [part, state] of parts) if(isCount(part)) restore(snd, part, state);
		if(type !== snd.m_nType || numChannels !== snd.GetNumChannels()) snd.resetPlayback();
	}

	/** Index of the next step to be applied, or -1. */
	private find(steps: readonly UndoStep[], scope?: UndoScope): number {
		if(this.nesting) return -1;
		if(scope === undefined) return steps.length - 1;
		const later = new Set<Part>();
		for(let i = steps.length - 1; i >= 0; i--) {
			const parts = [...steps[i].parts.keys()];
			const matches = parts.some(part => part === scope || (!scope.includes(':') && part.startsWith(scope)));
			if(matches) return parts.some(part => later.has(part)) || (steps[i].barrier && i < steps.length - 1) ? -1 : i;
			if(steps[i].barrier) return -1;
			for(const part of parts) later.add(part);
		}
		return -1;
	}
	private swap(from: UndoStep[], to: UndoStep[], scope?: UndoScope): UndoStep | null {
		const index = this.find(from, scope);
		if(index < 0) return null;
		const [step] = from.splice(index, 1);
		const current = new Map([...step.parts.keys()].map(part => [part, capture(this.snd, part)]));
		this.apply(step.parts);
		to.push(makeStep(step.description, current, step.barrier, undefined));
		return step;
	}

	/** Undoes the last step, or the last one that changed something in the given scope. */
	undo(scope?: UndoScope): UndoStep | null { return this.swap(this.undoSteps, this.redoSteps, scope); }
	redo(scope?: UndoScope): UndoStep | null { return this.swap(this.redoSteps, this.undoSteps, scope); }
	/** Description of the step that {@link undo} would revert, or null if there is none. */
	undoName(scope?: UndoScope): string | null { return this.undoSteps[this.find(this.undoSteps, scope)]?.description ?? null; }
	redoName(scope?: UndoScope): string | null { return this.redoSteps[this.find(this.redoSteps, scope)]?.description ?? null; }
	/** The next edit with a merge key starts a new step. */
	endMerge(): void {
		const last = this.undoSteps.pop();
		if(last) this.undoSteps.push(makeStep(last.description, last.parts, last.barrier, undefined));
	}
	clear(): void { this.undoSteps.length = this.redoSteps.length = 0; }
	get steps(): readonly UndoStep[] { return this.undoSteps; }
}

function makeStep(description: string, parts: ReadonlyMap<Part, Snapshot>, barrier: boolean, mergeKey: string | undefined): UndoStep {
	let size = 0;
	for(const state of parts.values()) size += sizeOf(state);
	return { description, parts, barrier, mergeKey, size };
}
