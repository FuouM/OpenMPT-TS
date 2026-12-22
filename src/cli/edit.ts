// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Edits modules with a list of operations.

import { type Charset, encodeText } from '../charset.ts';
import * as D from '../defs.ts';
import {
	autotuneSample, CLEANUP_PRESETS, cleanupSong, clipboard, EXPRESSION_HELP, getEnvelope, importInstrument, importSample, noteName, pattern as ops, readInstrumentFile, readSampleFile,
	sample as wave, generateSample, type SongDocument, stretchSample,
} from '../editor/index.ts';
import { type InstrumentEnvelope, ModInstrument } from '../instrument.ts';
import { findPluginType, pluginParameters, PLUGINS } from '../plugins/manager.ts';
import type { PluginParameterInfo } from '../plugins/parameters.ts';
import { CommandError, parseCell, parseSpan, readInput, SONG_FORMATS, type SongFormat, splitRow, UsageError } from './common.ts';
import { specsOf } from './view.ts';

type Json = unknown;
const describe = (v: Json): string => JSON.stringify(v)?.slice(0, 60) ?? 'nothing';

/** Checks the fields of an operation. Fields that nobody has asked for are reported as mistakes. */
class Fields {
	private readonly known = new Set(['op']);
	private readonly values: Readonly<Record<string, Json>>;
	private readonly path: string;

	constructor(values: Json, path = '') {
		if(typeof values !== 'object' || values === null || Array.isArray(values)) throw new CommandError(`${path || 'An operation'} must be an object, not ${describe(values)}`);
		this.values = values as Record<string, Json>;
		this.path = path ? `${path}.` : '';
	}
	has(key: string): boolean { return this.values[key] !== undefined; }
	private get<T>(key: string, test: (v: Json) => boolean, expected: string): T | undefined {
		this.known.add(key);
		const value = this.values[key];
		if(value === undefined) return undefined;
		if(!test(value)) throw new CommandError(`"${this.path}${key}" must be ${expected}, not ${describe(value)}`);
		return value as T;
	}
	number(key: string, min = -Infinity, max = Infinity): number | undefined {
		return this.get(key, v => typeof v === 'number' && v >= min && v <= max, max < Infinity ? `a number from ${min} to ${max}` : min > -Infinity ? `a number of at least ${min}` : 'a number');
	}
	integer(key: string, min: number, max: number): number | undefined {
		return this.get(key, v => Number.isInteger(v) && (v as number) >= min && (v as number) <= max, max < min ? 'left out here' : `a whole number from ${min} to ${max}`);
	}
	string(key: string): string | undefined { return this.get(key, v => typeof v === 'string', 'a text'); }
	numberOrString(key: string): number | string | undefined { return this.get(key, v => typeof v === 'number' || typeof v === 'string', 'a number or a text'); }
	boolean(key: string): boolean | undefined { return this.get(key, v => typeof v === 'boolean', 'true or false'); }
	choice<T extends string>(key: string, choices: readonly T[]): T | undefined { return this.get(key, v => choices.includes(v as T), `one of ${choices.join(', ')}`); }
	list(key: string): Json[] | undefined { return this.get(key, Array.isArray, 'a list'); }
	span(key: string, min: number, max: number): readonly [number, number] {
		const value = this.get<string | number>(key, v => typeof v === 'number' || typeof v === 'string', 'a number or a range like "4-7"');
		try {
			return parseSpan(value, `"${this.path}${key}"`, min, max);
		} catch(e) {
			throw new CommandError((e as Error).message);
		}
	}
	object(key: string): Fields | undefined {
		const value = this.get<object>(key, v => typeof v === 'object' && v !== null && !Array.isArray(v), 'an object');
		return value && new Fields(value, this.path + key);
	}
	required<T>(value: T | undefined, key: string): T {
		if(value === undefined) throw new CommandError(`"${this.path}${key}" is missing`);
		return value;
	}
	/** Like `object`, but the setting can also be switched on and off. */
	objectOrOff(key: string): Fields | boolean | undefined { return typeof this.values[key] === 'boolean' ? this.get(key, () => true, '') : this.object(key); }
	/** Call this after all fields have been read. */
	finish(): void {
		const unknown = Object.keys(this.values).find(key => !this.known.has(key));
		if(unknown) throw new CommandError(`Unknown field "${this.path}${unknown}". Possible are: ${[...this.known].filter(k => k !== 'op').join(', ')}`);
	}
}

const encode = (doc: SongDocument, s: string): string => encodeText(s, doc.snd.charset as Charset);

interface Operation {
	help: string;
	run: (doc: SongDocument, f: Fields) => string;
}

/** The pattern that was created or changed last by a `pattern` operation, which is the default for others */
const lastPattern = new WeakMap<SongDocument, number>();
const patternOf = (doc: SongDocument, f: Fields): number => {
	const index = f.required(f.integer('pattern', 0, Math.max(0, doc.snd.Patterns.length - 1)) ?? lastPattern.get(doc), 'pattern');
	doc.getPattern(index);
	return index;
};
function orderOf(doc: SongDocument, v: Json): number {
	if(v === '-') return D.PATTERNINDEX_INVALID;
	if(v === '+' && doc.specs.hasIgnoreIndex) return D.PATTERNINDEX_SKIP;
	if(typeof v !== 'number' || !doc.snd.Patterns[v]) throw new CommandError(`${describe(v)} in the order list is not an existing pattern`);
	return v;
}
const selectionOf = (doc: SongDocument, f: Fields, pat: number): ops.Selection => {
	const pattern = doc.getPattern(pat), rows = f.span('rows', 0, pattern.numRows - 1), channels = f.span('channels', 1, pattern.numChannels);
	return { firstRow: rows[0], lastRow: rows[1], firstChannel: channels[0] - 1, lastChannel: channels[1] - 1, firstColumn: ops.Column.Note, lastColumn: ops.Column.Param };
};
/** Adds sample slots up to the given one, or a new one. */
const sampleSlot = (doc: SongDocument, f: Fields): number => {
	const index = f.integer('sample', 1, doc.specs.samplesMax), { snd } = doc;
	if(index === undefined) {
		// New songs already have an empty first sample.
		const { Samples } = snd, free = !snd.m_nInstruments && Samples.findIndex((smp, i) => i > 0 && i <= snd.m_nSamples && !smp.HasSampleData() && !(smp.uFlags & D.CHN_ADLIB) && ['', 'untitled'].includes(smp.name));
		return free && free > 0 ? free : doc.insertSample();
	}
	if(index > snd.m_nSamples) {
		doc.edit('Insert Samples', ['sample:count', 'sample:*'], () => { snd.setNumSamples(index); });
	}
	return index;
};
const existingSample = (doc: SongDocument, f: Fields): number => f.required(f.integer('sample', 1, doc.snd.m_nSamples), 'sample');

function setLoop(doc: SongDocument, index: number, f: Fields, key: 'loop' | 'sustainLoop'): void {
	const fields = f.objectOrOff(key), sustain = key === 'sustainLoop', { nLength } = doc.snd.Samples[index];
	if(fields === undefined) return;
	if(!fields) return wave.setLoop(doc, index, { enabled: false }, sustain);
	if(fields === true) return wave.setLoop(doc, index, { start: 0, end: nLength, enabled: true }, sustain);
	const start = fields.integer('start', 0, nLength) ?? 0, end = fields.integer('end', 1, nLength) ?? nLength, pingpong = fields.boolean('pingpong') ?? false;
	fields.finish();
	if(start >= end) throw new CommandError(`The end of "${key}" must be after its start`);
	wave.setLoop(doc, index, { start, end, pingpong, enabled: true }, sustain);
}

const WAVES: Readonly<Record<string, string>> = {
	sine: 'sin(x * 2 * _pi / len)', square: 'if(x < len / 2, 1, -1)', pulse25: 'if(x < len / 4, 1, -1)', pulse12: 'if(x < len / 8, 1, -1)', saw: '1 - 2 * x / len', triangle: 'if(x < len / 2, 4 * x / len - 1, 3 - 4 * x / len)',
	noise: 'rnd(2) - 1',
};
/** Random numbers that are the same in every run */
function seededRandom(seed: number): () => number {
	let s = seed | 0;
	return () => {
		s = (s + 0x6D2B79F5) | 0;
		let t = Math.imul(s ^ (s >>> 15), 1 | s);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function setEnvelope(doc: SongDocument, env: InstrumentEnvelope, f: Fields, name: string): void {
	const points = f.required(f.list('points'), 'points').map(p => {
		if(!Array.isArray(p) || p.length !== 2 || !p.every(Number.isInteger) || p[0] < 0 || p[1] < 0 || p[1] > D.ENVELOPE_MAX) throw new CommandError(`Points of the ${name} envelope must be [tick, value] with values from 0 to ${D.ENVELOPE_MAX}, not ${describe(p)}`);
		return { tick: p[0] as number, value: p[1] as number };
	});
	const { envelopePointsMax } = doc.specs;
	if(!points.length || points.length > envelopePointsMax) throw new CommandError(`The ${name} envelope must have 1 to ${envelopePointsMax} points in this format`);
	if(points[0].tick !== 0 || points.some((p, i) => i > 0 && p.tick <= points[i - 1].tick)) throw new CommandError(`The ticks of the ${name} envelope must start at 0 and increase`);
	const range = (key: string): [number, number] | undefined => {
		const value = f.list(key);
		if(value && (value.length !== 2 || !value.every(v => Number.isInteger(v) && (v as number) >= 0 && (v as number) < points.length) || (value[0] as number) > (value[1] as number))) {
			throw new CommandError(`"${key}" of the ${name} envelope must be [first point, last point], counted from 0`);
		}
		return value as [number, number] | undefined;
	};
	const loop = range('loop'), sustain = range('sustain'), filter = f.boolean('filter');
	f.finish();
	env.nodes = points;
	env.dwFlags = 0;
	env.setFlag(D.ENV_ENABLED);
	env.setFlag(D.ENV_LOOP, !!loop);
	env.setFlag(D.ENV_SUSTAIN, !!sustain);
	env.setFlag(D.ENV_FILTER, !!filter);
	[env.nLoopStart, env.nLoopEnd] = loop ?? [0, 0];
	[env.nSustainStart, env.nSustainEnd] = sustain ?? [0, 0];
}

/** Existing samples only have to become instruments if they are already used by notes. */
function addInstrument(doc: SongDocument, sample: number): number {
	const { snd } = doc;
	if(snd.m_nInstruments || snd.Patterns.some(p => p?.cells.some(v => v !== 0))) return doc.insertInstrument({ sample });
	doc.edit('Insert Instrument', ['instrument:*', 'instrument:count'], () => {
		snd.Instruments.splice(0, Infinity, null, new ModInstrument(sample));
		snd.m_nInstruments = 1;
	});
	return 1;
}

/** Converts a value in the unit of a plugin parameter, or one of its choices, to the internal range from 0 to 1. */
export function parameterValue(info: PluginParameterInfo, value: number | string): number {
	const steps = info.steps ?? 10000, scale = info.steps === undefined ? steps : info.scale ?? steps, at = (i: number): string => info.display(i / scale);
	let best = -1, distance = Infinity, min = Infinity, max = -Infinity;
	for(let i = 0; i <= steps; i++) {
		const text = at(i), d = typeof value === 'number' ? Math.abs(Number.parseFloat(text) - value) : text.toLowerCase() === value.toLowerCase() ? 0 : Infinity;
		if(typeof value === 'number') [min, max] = [Math.min(min, Number.parseFloat(text) || 0), Math.max(max, Number.parseFloat(text) || 0)];
		if(d < distance) [best, distance] = [i, d];
	}
	// Displayed numbers are rounded.
	if(best < 0 || (typeof value === 'number' && (value < min - 0.01 || value > max + 0.01))) throw new CommandError(`"${info.name}" must be ${parameterRange(info)}, not ${describe(value)}`);
	return best / scale;
}
export function parameterRange(info: PluginParameterInfo): string {
	const { steps, scale = steps } = info, texts = Array.from({ length: (steps ?? 1) + 1 }, (_, i) => info.display(i / (scale ?? 1)));
	return texts.some(t => Number.isNaN(Number.parseFloat(t))) && steps !== undefined ? [...new Set(texts)].join(', ') : `from ${texts[0]} to ${texts.at(-1)}${info.label && ` ${info.label}`}`;
}

/** Converts a song and also reports what the format cannot store at all, which the tracker does not mention. */
export function convertSong(doc: SongDocument, format: SongFormat): string[] {
	const { snd } = doc, instruments = (test: (ins: ModInstrument) => boolean): number[] => snd.Instruments.flatMap((ins, i) => (ins && test(ins) ? [i] : [])), enabled = (env: InstrumentEnvelope): boolean => (env.dwFlags & D.ENV_ENABLED) !== 0;
	const lost: string[] = [], list = (what: string, items: readonly number[]): void => { if(items.length) lost.push(`${what}: ${items.join(' ')}`); };
	const isMod = format === 'mod', isIT = format === 'it' || format === 'mptm';
	if(!isIT) {
		if(isMod || format === 's3m') {
			list('Volume or panning envelopes are lost in instruments', instruments(ins => enabled(ins.VolEnv) || enabled(ins.PanEnv)));
			if(snd.m_MixPlugins.some(p => p?.isValid())) lost.push('The plugins are lost.');
		}
		list('Pitch or filter envelopes are lost in instruments', instruments(ins => enabled(ins.PitchEnv)));
		list('New note actions are lost in instruments', instruments(ins => ins.nNNA !== D.NewNoteAction.NoteCut));
		list('Filter settings are lost in instruments', instruments(ins => ins.IsCutoffEnabled() || ins.IsResonanceEnabled()));
	}
	if(isMod) {
		list('Samples are converted to 8 bits', snd.Samples.flatMap((smp, i) => (i && i <= snd.m_nSamples && smp.HasSampleData() && smp.is16Bit ? [i] : [])));
		list('Patterns that do not have 64 rows', snd.Patterns.flatMap((p, i) => (p && p.numRows !== 64 ? [i] : [])));
	}
	return [...doc.convert(format), ...lost];
}

const NNA = ['cut', 'continue', 'off', 'fade'] as const;

export const OPERATIONS: Readonly<Record<string, Operation>> = {
	song: {
		help: '{title, artist, message, tempo, speed, globalVolume: 0-256, sampleVolume: 0-2000 (48 = normal), rowsPerBeat, rowsPerMeasure, restart: order}',
		run(doc, f) {
			const text = (key: string): string | undefined => { const s = f.string(key); return s === undefined ? undefined : encode(doc, s); };
			const { specs } = doc, title = text('title'), artist = f.string('artist'), message = text('message');
			if(artist !== undefined && !specs.hasArtistName) throw new CommandError('Only the mptm format has an artist name');
			doc.setSongProperties({
				title, artist, message, globalVolume: f.number('globalVolume', 0, 256), samplePreAmp: f.number('sampleVolume', 0, D.MAX_PREAMP),
				rowsPerBeat: f.integer('rowsPerBeat', 1, D.MAX_ROWS_PER_BEAT), rowsPerMeasure: f.integer('rowsPerMeasure', 1, D.MAX_ROWS_PER_MEASURE),
			});
			doc.setSequenceProperties({ tempo: f.number('tempo', specs.tempoMin, specs.tempoMax), speed: f.integer('speed', specs.speedMin, specs.speedMax), restartPos: f.integer('restart', 0, Math.max(0, doc.snd.Order.length - 1)) });
			return 'Song properties changed';
		},
	},
	channel: {
		help: '{channel, name, pan: 0-256 (128 = centre), volume: 0-64, mute, surround, plugin: slot (0 = none)}',
		run(doc, f) {
			const index = f.required(f.integer('channel', 1, doc.snd.GetNumChannels()), 'channel') - 1, name = f.string('name'), mute = f.boolean('mute'), surround = f.boolean('surround');
			let { dwFlags } = doc.snd.ChnSettings[index];
			doc.edit('Channel Properties', 'channels', () => {
				doc.setChannelProperties(index, { szName: name === undefined ? undefined : encode(doc, name), nPan: f.integer('pan', 0, 256), nVolume: f.integer('volume', 0, 64), nMixPlugin: f.integer('plugin', 0, D.MAX_MIXPLUGINS) });
				({ dwFlags } = doc.snd.ChnSettings[index]);
				if(mute !== undefined) dwFlags = mute ? dwFlags | D.CHN_MUTE : dwFlags & ~D.CHN_MUTE;
				if(surround !== undefined) dwFlags = surround ? dwFlags | D.CHN_SURROUND : dwFlags & ~D.CHN_SURROUND;
				if(mute !== undefined || surround !== undefined) doc.setChannelProperties(index, { dwFlags });
			});
			return `Channel ${index + 1} changed`;
		},
	},
	channels: {
		help: '{count} adds empty channels or removes the last ones',
		run(doc, f) {
			const { specs, snd } = doc, count = f.required(f.integer('count', specs.channelsMin, specs.channelsMax), 'count');
			doc.rearrangeChannels(Array.from({ length: count }, (_, i) => (i < snd.GetNumChannels() ? i : null)));
			return `The song has ${count} channels`;
		},
	},
	pattern: {
		help: '{pattern, rows, name, copyOf: pattern} creates or changes a pattern; without "pattern", the next free number is used. Operations after it use this pattern if they have no "pattern" field',
		run(doc, f) {
			const { snd, specs } = doc, wanted = f.integer('pattern', 0, specs.patternsMax - 1), copyOf = f.integer('copyOf', 0, Math.max(0, snd.Patterns.length - 1));
			const rows = f.integer('rows', specs.patternRowsMin, specs.patternRowsMax), name = f.string('name');
			let index = wanted;
			if(copyOf !== undefined) doc.getPattern(copyOf);
			if(index === undefined || !snd.Patterns[index]) {
				const free = snd.Patterns.indexOf(null), next = free < 0 ? snd.Patterns.length : free;
				if(index !== undefined && index > next) throw new CommandError(`Pattern ${index} cannot be created before pattern ${next}`);
				if(index !== undefined && index < next) throw new CommandError(`Pattern ${index} cannot be created`);
				index = copyOf === undefined ? doc.insertPattern(rows ?? 64) : doc.duplicatePattern(copyOf);
			} else if(copyOf !== undefined) {
				throw new CommandError(`Pattern ${index} already exists. Leave out "pattern" to copy to a new one.`);
			}
			if(rows !== undefined && doc.getPattern(index).numRows !== rows) doc.resizePattern(index, rows);
			if(name !== undefined) {
				if(!specs.hasPatternNames) throw new CommandError('The format does not support pattern names');
				doc.setPatternProperties(index, { name: encode(doc, name) });
			}
			lastPattern.set(doc, index);
			return `Pattern ${index} has ${doc.getPattern(index).numRows} rows`;
		},
	},
	removePattern: {
		help: '{pattern}',
		run(doc, f) {
			const index = patternOf(doc, f);
			doc.removePattern(index);
			lastPattern.delete(doc);
			return `Pattern ${index} removed`;
		},
	},
	write: {
		help: '{pattern, row: first row, channel: first channel, step: rows between lines, cells: ["C-5 01 v64 A0F|D-5 01", ...]} writes one line per row. "|" separates channels. '
			+ 'Cells replace the old content; empty text leaves a cell unchanged and "..." clears it. Lines may start with their row number as in the output of "show".',
		run(doc, f) {
			const pat = patternOf(doc, f), pattern = doc.getPattern(pat), start = f.integer('row', 0, pattern.numRows - 1) ?? 0, first = (f.integer('channel', 1, pattern.numChannels) ?? 1) - 1, step = f.integer('step', 1, pattern.numRows) ?? 1;
			const specs = specsOf(doc);
			let count = 0;
			doc.edit('Write Cells', `pattern:${pat}`, () => {
				for(const [i, line] of f.required(f.list('cells'), 'cells').entries()) {
					if(typeof line !== 'string') throw new CommandError(`Line ${i + 1} of "cells" must be a text, not ${describe(line)}`);
					const { row = start + i * step, cells } = splitRow(line);
					if(row >= pattern.numRows) throw new CommandError(`Line ${i + 1} of "cells" is for row ${row}, but pattern ${pat} has only ${pattern.numRows} rows`);
					if(first + cells.length > pattern.numChannels) throw new CommandError(`Line ${i + 1} of "cells" has ${cells.length} channels, but the song has only ${pattern.numChannels}`);
					for(const [c, cell] of cells.entries()) {
						if(!cell.trim()) continue;
						const m = parseCell(specs, cell);
						if(m.note >= D.NOTE_MIN && m.note <= D.NOTE_MAX && (m.note < specs.noteMin || m.note > specs.noteMax)) throw new CommandError(`The note in cell "${cell.trim()}" is not possible in the ${specs.fileExtension} format`);
						pattern.set(row, first + c, m);
						count++;
					}
				}
			});
			return `${count} cells of pattern ${pat} written`;
		},
	},
	clear: {
		help: '{pattern, rows: "0-15", channels: "1-4"}',
		run(doc, f) {
			const pat = patternOf(doc, f);
			ops.clearSelection(doc, pat, selectionOf(doc, f, pat));
			return `Part of pattern ${pat} cleared`;
		},
	},
	copy: {
		help: '{pattern, rows, channels, toPattern, toRow, toChannel, mode: overwrite|mix|flood} copies a block; "flood" repeats it until the end of the pattern',
		run(doc, f) {
			const pat = patternOf(doc, f), text = clipboard.copySelection(doc.snd, pat, selectionOf(doc, f, pat)), target = f.integer('toPattern', 0, Math.max(0, doc.snd.Patterns.length - 1)) ?? pat, { numRows, numChannels } = doc.getPattern(target);
			clipboard.paste(doc, text, { pattern: target, row: f.integer('toRow', 0, numRows - 1) ?? 0, channel: (f.integer('toChannel', 1, numChannels) ?? 1) - 1 }, { mode: f.choice('mode', ['overwrite', 'mix', 'flood']) });
			return `Block copied to pattern ${target}`;
		},
	},
	transpose: {
		help: '{pattern, rows, channels, semitones} changes all notes in the block, so leave out the channels with drums',
		run(doc, f) {
			const pat = patternOf(doc, f), semitones = f.required(f.integer('semitones', -120, 120), 'semitones'), sel = selectionOf(doc, f, pat), { noteMin, noteMax } = specsOf(doc);
			for(let row = sel.firstRow; row <= sel.lastRow; row++) for(let chn = sel.firstChannel; chn <= sel.lastChannel; chn++) {
				const { note } = doc.getPattern(pat).get(row, chn);
				if(note >= D.NOTE_MIN && note <= D.NOTE_MAX && (note + semitones < noteMin || note + semitones > noteMax)) throw new CommandError(`${noteName(note)} in row ${row}, channel ${chn + 1} would be out of range`);
			}
			ops.transpose(doc, pat, sel, semitones);
			return `Pattern ${pat} transposed by ${semitones}`;
		},
	},
	amplify: {
		help: '{pattern, rows, channels, percent, fadeIn: start percent, fadeOut: end percent} changes the volume of the notes by writing volume commands; 63 percent = -4 dB',
		run(doc, f) {
			const pat = patternOf(doc, f), factor = f.number('percent', 0, 1000), fadeIn = f.number('fadeIn', 0, 1000), fadeOut = f.number('fadeOut', 0, 1000);
			if(factor === undefined && fadeIn === undefined && fadeOut === undefined) f.required(factor, 'percent');
			ops.amplify(doc, pat, selectionOf(doc, f, pat), { factor, fadeIn, fadeOut });
			return `Volume of part of pattern ${pat} changed`;
		},
	},
	interpolate: {
		help: '{pattern, rows, channels, column: note|instrument|volume|effect} fills the rows between the first and the last one',
		run(doc, f) {
			const pat = patternOf(doc, f), columns: Readonly<Record<string, ops.Column>> = { note: ops.Column.Note, instrument: ops.Column.Instrument, volume: ops.Column.Volume, effect: ops.Column.Param };
			if(!ops.interpolate(doc, pat, selectionOf(doc, f, pat), columns[f.required(f.choice('column', ['note', 'instrument', 'volume', 'effect']), 'column')])) throw new CommandError('The first and last row must contain matching values in this column');
			return `Part of pattern ${pat} interpolated`;
		},
	},
	setInstrument: {
		help: '{pattern, rows, channels, instrument} changes the instrument of the existing notes',
		run(doc, f) {
			const pat = patternOf(doc, f), instr = f.required(f.integer('instrument', 1, 255), 'instrument');
			ops.setInstrument(doc, pat, selectionOf(doc, f, pat), instr);
			return `Instrument of part of pattern ${pat} set to ${instr}`;
		},
	},
	orders: {
		help: '{orders: [0, 1, 1, "+", "-"]} replaces the order list; "+" is skipped and "-" ends the song',
		run(doc, f) {
			const { snd, specs } = doc, list = f.required(f.list('orders'), 'orders').map(v => orderOf(doc, v));
			if(!list.length || list.length > specs.ordersMax) throw new CommandError(`The order list must have 1 to ${specs.ordersMax} items`);
			doc.edit('Change Orders', 'orders', () => {
				snd.Order.orders.splice(0, Infinity, ...list);
				snd.Order.restartPos = Math.min(snd.Order.restartPos, list.length - 1);
			});
			return `The order list has ${list.length} items`;
		},
	},
	insertOrders: {
		help: '{position, orders: [2, 3]} inserts patterns into the order list',
		run(doc, f) {
			const { snd } = doc, position = f.integer('position', 0, snd.Order.length) ?? snd.Order.length, list = f.required(f.list('orders'), 'orders').map(v => orderOf(doc, v));
			if(doc.insertOrders(position, list) < list.length) throw new CommandError(`The order list can only have ${doc.specs.ordersMax} items`);
			return `The order list has ${snd.Order.length} items`;
		},
	},
	removeOrders: {
		help: '{position, count} removes items from the order list',
		run(doc, f) {
			const { length } = doc.snd.Order, position = f.required(f.integer('position', 0, length - 1), 'position'), count = f.integer('count', 1, length - position) ?? 1;
			doc.removeOrders(position, position + count - 1);
			return `The order list has ${doc.snd.Order.length} items`;
		},
	},
	swapOrders: {
		help: '{position, with: position} exchanges two items of the order list',
		run(doc, f) {
			const { orders } = doc.snd.Order, a = f.required(f.integer('position', 0, orders.length - 1), 'position'), b = f.required(f.integer('with', 0, orders.length - 1), 'with'), [first, second] = [orders[a], orders[b]];
			doc.setOrder(a, second);
			doc.setOrder(b, first);
			return `Orders ${a} and ${b} swapped`;
		},
	},
	sample: {
		help: '{sample, file, wave: sine|square|pulse25|pulse12|saw|triangle|noise, expression, length: frames, rate: Hz for C-5, tune: true, name, volume: 0-64, globalVolume: 0-64, pan: 0-256, transpose: semitones, '
			+ 'loop: {start, end, pingpong} or false, sustainLoop} loads, generates or changes a sample; without "sample", a new one is added. '
			+ 'A wave is a single cycle with a length of 64 by default and a pitch of C-5 = 261.6 Hz. It is looped; other samples only if you set "loop" (true = everything). "tune" corrects the pitch of any sample. '
			+ `The result of an expression should be between -1 and 1. It is calculated for every frame and can use + - * / % ^ and comparisons, _pi, _e, and:${EXPRESSION_HELP.map(e => `\n        ${e.name}: ${e.description}`).join('')}`,
		run(doc, f) {
			const index = sampleSlot(doc, f), notes: string[] = [], globalVolume = f.integer('globalVolume', 0, 64), file = f.string('file'), shape = f.choice('wave', Object.keys(WAVES)), expression = f.string('expression') ?? (shape && WAVES[shape]);
			const rate = f.number('rate', 1, 9999999), name = f.string('name'), volume = f.number('volume', 0, 64), length = f.integer('length', 1, 20000000), transpose = f.number('transpose', -120, 120);
			if(file !== undefined && expression !== undefined) throw new CommandError('A sample needs either "file" or "wave" or "expression"');
			if(file !== undefined) {
				const source = readSampleFile(readInput(file), { charset: doc.snd.charset as Charset });
				if(!source) throw new CommandError(`${file} is not a supported sample file`);
				importSample(doc, index, source);
			} else if(expression !== undefined) {
				const frames = length ?? (shape === 'noise' ? 16384 : shape ? 64 : f.required<number>(undefined, 'length'));
				try {
					generateSample(doc, index, { expression, length: frames, rate: rate ?? (shape && shape !== 'noise' ? Math.round(261.6256 * frames) : 44100), clipping: 'clip', random: seededRandom(index) });
				} catch(e) {
					throw new CommandError(`${(e as Error).message} See "openmpt-ts ops sample" for the names that can be used.`);
				}
				if(!shape || shape === 'noise') wave.setLoop(doc, index, { enabled: false });
				const data = wave.waveform(doc.snd.Samples[index]);
				let limited = 0;
				for(const v of data) if(Math.abs(v) >= 32767) limited++;
				if(!shape && limited > data.length / 100) notes.push(`${Math.round((limited / data.length) * 100)}% of it was limited to the range from -1 to 1`);
			}
			if(file === undefined && length !== undefined && expression === undefined) throw new CommandError('"length" is only for generated samples. Use "process" to change the length.');
			const pan = f.integer('pan', 0, 256);
			const usesFinetune = doc.snd.UseFinetuneAndTranspose();
			if(rate !== undefined && usesFinetune) {
				const smp = doc.snd.Samples[index];
				doc.edit('Sample Rate', `sample:${index}`, () => {
					smp.nC5Speed = Math.round(rate);
					smp.frequencyToTranspose();
				});
			}
			wave.setSampleProperties(doc, index, {
				...(name === undefined ? {} : { name: encode(doc, name) }), ...(rate === undefined || usesFinetune ? {} : { nC5Speed: rate }), ...(volume === undefined ? {} : { nVolume: Math.round(volume * 4) }),
				...(pan === undefined ? {} : { nPan: pan, usePanning: true }), ...(globalVolume === undefined ? {} : { nGlobalVol: globalVolume }),
			});
			if(f.boolean('tune') && autotuneSample(doc, index) === null) throw new CommandError('No pitch was found in the sample');
			if(transpose) wave.transposeSample(doc, index, transpose);
			setLoop(doc, index, f, 'loop');
			setLoop(doc, index, f, 'sustainLoop');
			return [`Sample ${index} has ${doc.snd.Samples[index].nLength} frames`, ...notes].join('. ');
		},
	},
	process: {
		help: '{sample, action: normalize|reverse|invert|mono|stereo|8bit|16bit|trim|silence|removeDC|amplify|fadeIn|fadeOut|resample|stretch|crossfade|removeLoop, start, end, factor: percent (amplify), rate (resample), stretch: factor, pitch: factor, length (crossfade)}',
		run(doc, f) {
			const actions = ['normalize', 'reverse', 'invert', 'mono', 'stereo', '8bit', '16bit', 'trim', 'silence', 'removeDC', 'amplify', 'fadeIn', 'fadeOut', 'resample', 'stretch', 'crossfade', 'removeLoop'] as const;
			const index = existingSample(doc, f), action = f.required(f.choice('action', actions), 'action'), { nLength } = doc.snd.Samples[index];
			if(!doc.snd.Samples[index].HasSampleData()) throw new CommandError(`Sample ${index} is empty`);
			const start = f.integer('start', 0, nLength - 1), end = f.integer('end', (start ?? 0) + 1, nLength), all = { start: start ?? 0, end: end ?? nLength }, sel = start === undefined && end === undefined ? undefined : all;
			switch(action) {
			case 'normalize': wave.normalizeSample(doc, index, sel); break;
			case 'reverse': wave.reverseSample(doc, index, sel); break;
			case 'invert': wave.invertSample(doc, index, sel); break;
			case 'mono': wave.convertToMono(doc, index); break;
			case 'stereo': wave.convertToStereo(doc, index); break;
			case '8bit': wave.setBitDepth(doc, index, 8); break;
			case '16bit': wave.setBitDepth(doc, index, 16); break;
			case 'trim': wave.trimSample(doc, index, all); break;
			case 'silence': wave.silenceSample(doc, index, all); break;
			case 'removeDC': wave.removeDCOffset(doc, index, sel); break;
			case 'amplify': wave.amplifySample(doc, index, { factor: f.required(f.number('factor', 0, 10000), 'factor') }, sel); break;
			case 'fadeIn': wave.amplifySample(doc, index, { factor: 100, fadeIn: 0 }, sel); break;
			case 'fadeOut': wave.amplifySample(doc, index, { factor: 100, fadeOut: 0 }, sel); break;
			case 'resample': wave.resampleSample(doc, index, f.required(f.number('rate', 100, 1000000), 'rate')); break;
			case 'stretch': stretchSample(doc, index, { stretch: f.number('stretch', 0.1, 10), pitch: f.number('pitch', 0.1, 10) }, sel); break;
			case 'crossfade': wave.crossfadeLoop(doc, index, { length: f.required(f.integer('length', 1, nLength), 'length') }); break;
			case 'removeLoop': wave.setLoop(doc, index, { enabled: false }); break;
			}
			return `Sample ${index} processed (${action}), ${doc.snd.Samples[index].nLength} frames`;
		},
	},
	removeSample: {
		help: '{sample}',
		run(doc, f) {
			const index = existingSample(doc, f);
			doc.removeSample(index);
			return `Sample ${index} removed`;
		},
	},
	instrument: {
		help: '{instrument, file, sample, name, globalVolume: 0-64, fadeOut: 0-65536 (speed after note off or fade; 1024 = 32 ticks, 0 = none), pan: 0-256, newNoteAction: cut|continue|off|fade, cutoff: 0-127, resonance: 0-127, plugin: slot, '
			+ 'volumeEnvelope: {points: [[tick, 0-64], ...], loop: [first, last point], sustain: [first, last point]}, panningEnvelope and pitchEnvelope: the same, but 32 is the centre (pitch: 2 = 1 semitone; with filter: true, 0-64 is the filter cutoff), midiChannel: 1-16, midiProgram: 1-128 (for MIDI export; with channel 10, the key of the drum), map: [{from: "C-0", to: "B-9", sample, play: "C-5"}]} '
			+ 'loads, creates or changes an instrument. Without instruments, patterns use the sample numbers directly. If the song already has notes, adding the first instrument turns all samples into instruments with the same numbers.',
		run(doc, f) {
			const { snd, specs } = doc, wanted = f.integer('instrument', 1, specs.instrumentsMax), file = f.string('file'), smp = f.integer('sample', 0, snd.m_nSamples);
			let index = wanted;
			if(!specs.instrumentsMax) throw new CommandError(`The ${specs.fileExtension} format has no instruments; the patterns use samples directly`);
			if(index === undefined || !snd.Instruments[index]) {
				index = addInstrument(doc, smp ?? (file === undefined ? f.required<number>(undefined, 'sample') : 0));
				if(wanted !== undefined && index !== wanted) throw new CommandError(`Instrument ${wanted} cannot be created before instrument ${index}. Note that existing samples become instruments when the first one is added to a song with notes.`);
			}
			if(file !== undefined) {
				const source = readInstrumentFile(readInput(file), { charset: snd.charset as Charset });
				if(!source) throw new CommandError(`${file} is not a supported instrument file`);
				importInstrument(doc, index, source);
			}
			doc.edit('Instrument Properties', `instrument:${index}`, () => {
				const ins = snd.Instruments[index]!, name = f.string('name'), nna = f.choice('newNoteAction', NNA), pan = f.integer('pan', 0, 256), cutoff = f.integer('cutoff', 0, 127), resonance = f.integer('resonance', 0, 127);
				ins.nMidiChannel = f.integer('midiChannel', 1, 16) ?? ins.nMidiChannel;
				ins.nMidiProgram = f.integer('midiProgram', 0, 128) ?? ins.nMidiProgram;
				if(smp !== undefined) ins.Keyboard.fill(smp);
				if(name !== undefined) ins.name = encode(doc, name).slice(0, specs.instrNameLengthMax);
				ins.nGlobalVol = f.integer('globalVolume', 0, 64) ?? ins.nGlobalVol;
				ins.nFadeOut = f.integer('fadeOut', 0, 65536) ?? ins.nFadeOut;
				ins.nMixPlug = f.integer('plugin', 0, D.MAX_MIXPLUGINS) ?? ins.nMixPlug;
				if(pan !== undefined) [ins.nPan, ins.dwFlags] = [pan, ins.dwFlags | D.INS_SETPANNING];
				if(nna !== undefined) ins.nNNA = NNA.indexOf(nna);
				if(cutoff !== undefined) ins.nIFC = cutoff | 0x80;
				if(resonance !== undefined) ins.nIFR = resonance | 0x80;
				for(const type of ['volume', 'panning', 'pitch'] as const) {
					const env = f.object(`${type}Envelope`);
					if(env) setEnvelope(doc, getEnvelope(doc, index!, type), env, type);
				}
				for(const item of f.list('map') ?? []) {
					const zone = new Fields(item, 'map'), note = (key: string, preset?: number): number => { const s = zone.string(key); return s === undefined && preset !== undefined ? preset : parseCell(specs, zone.required(s, key)).note; };
					const from = note('from', D.NOTE_MIN), to = note('to', D.NOTE_MIN + 119), play = zone.has('play') ? note('play') : undefined, target = zone.integer('sample', 0, snd.m_nSamples);
					zone.finish();
					for(let n = from; n <= to; n++) {
						if(target !== undefined) ins.Keyboard[n - D.NOTE_MIN] = target;
						if(play !== undefined) ins.NoteMap[n - D.NOTE_MIN] = play;
					}
				}
			});
			return `Instrument ${index} set`;
		},
	},
	removeInstrument: {
		help: '{instrument, withSamples}',
		run(doc, f) {
			const index = f.required(f.integer('instrument', 1, doc.snd.m_nInstruments), 'instrument');
			doc.removeInstrument(index, f.boolean('withSamples'));
			return `Instrument ${index} removed`;
		},
	},
	plugin: {
		help: '{slot, type, name, master: true, dry: 0-100 percent, gain: 1 = normal, bypass, output: slot, parameters: {"Left Delay": 400, ...}} adds or changes an effect plugin. '
			+ 'Send channels or instruments to it with their "plugin" field, or use "master". "openmpt-ts plugins" lists the types and parameters.',
		run(doc, f) {
			const slot = f.required(f.integer('slot', 1, D.MAX_MIXPLUGINS), 'slot') - 1, type = f.choice('type', PLUGINS.map(p => p.name)), current = doc.snd.m_MixPlugins[slot];
			if(type) doc.setPlugin(slot, PLUGINS.find(p => p.name === type)!);
			else if(!current?.isValid()) f.required(undefined, 'type');
			const plug = doc.snd.m_MixPlugins[slot]!, name = f.string('name'), dry = f.number('dry', 0, 100), gain = f.number('gain', 0.1, 8), output = f.integer('output', slot + 2, D.MAX_MIXPLUGINS);
			doc.setPluginProperties(slot, {
				name: name === undefined ? plug.name : encode(doc, name), isMasterEffect: f.boolean('master') ?? plug.isMasterEffect, isBypassed: f.boolean('bypass') ?? plug.isBypassed,
				dryRatio: dry === undefined ? plug.dryRatio : dry / 100, gain: gain === undefined ? plug.gain : gain * 10, outputPlugin: output === undefined ? plug.outputPlugin : output - 1,
			});
			const parameters = f.object('parameters'), known = findPluginType(plug);
			if(parameters) {
				if(!known) throw new CommandError(`The plugin in slot ${slot + 1} is not available, so its parameters cannot be changed`);
				for(const [i, info] of pluginParameters(known).entries()) {
					const value = parameters.numberOrString(info.name);
					if(value !== undefined) doc.setPluginParameter(slot, i, parameterValue(info, value));
				}
				parameters.finish();
			}
			return `Plugin ${slot + 1} is ${plug.libraryName || plug.name}`;
		},
	},
	removePlugin: {
		help: '{slot}',
		run(doc, f) {
			const slot = f.required(f.integer('slot', 1, D.MAX_MIXPLUGINS), 'slot');
			if(!doc.snd.m_MixPlugins[slot - 1]?.isValid()) throw new CommandError(`There is no plugin in slot ${slot}`);
			doc.removePlugins([slot - 1]);
			return `Plugin ${slot} removed`;
		},
	},
	convert: {
		help: `{format: ${SONG_FORMATS.join('|')}}`,
		run(doc, f) {
			const format = f.required(f.choice('format', SONG_FORMATS), 'format'), warnings = convertSong(doc, format);
			return [`Converted to ${format}`, ...warnings].join('. ').replace(/\.\./g, '.');
		},
	},
	cleanup: {
		help: '{} removes everything that is never used',
		run: doc => ['Cleaned up', ...cleanupSong(doc, CLEANUP_PRESETS.song)].join('. ').replace(/\.\./g, '.'),
	},
};

/** Reads a list of operations: a JSON array, a single object, or one object per line. */
export function parseOperations(text: string): Json[] {
	const trimmed = text.replace(/^\uFEFF/, '').trim();
	if(!trimmed) throw new UsageError('The list of operations is empty');
	try {
		const value = JSON.parse(trimmed) as Json;
		return Array.isArray(value) ? value : [value];
	} catch(first) {
		const lines = trimmed.split(/\r?\n/).map(line => line.trim());
		if(lines.length < 2 || !lines[0].endsWith('}')) throw new CommandError(`The operations are not valid JSON: ${(first as Error).message}`);
		return lines.flatMap((line, i) => {
			if(!line) return [];
			try {
				return [JSON.parse(line) as Json];
			} catch(e) {
				throw new CommandError(`Line ${i + 1} is not valid JSON: ${(e as Error).message}`);
			}
		});
	}
}

/** Performs all operations and returns a message for each of them. The document must be discarded if an error is thrown. */
export function applyOperations(doc: SongDocument, operations: readonly Json[]): string[] {
	return operations.map((item, i) => {
		const name = (item as { op?: Json } | null)?.op;
		try {
			const operation = typeof name === 'string' && Object.hasOwn(OPERATIONS, name) ? OPERATIONS[name] : undefined;
			if(!operation) throw new CommandError(`Unknown operation ${describe(name)}. Possible are: ${Object.keys(OPERATIONS).join(', ')}`);
			const fields = new Fields(item), message = operation.run(doc, fields);
			fields.finish();
			return message;
		} catch(e) {
			throw new CommandError(`Operation ${i + 1}${typeof name === 'string' ? ` (${name})` : ''}: ${(e as Error).message}`);
		}
	});
}
