// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// State of the application that is shared by all pages.

import { decodeText, encodeText } from '../src/charset.ts';
import * as D from '../src/defs.ts';
import {
	type Chord, clipboard, defaultChords, defaultSplit, KEYBOARD_LAYOUTS, KeyBindings, noteCommands, type NoteNames, noteInOctave, noteKeyName, NOTES, parseChords, parseSplit, type Part,
	pattern as patternOps, PatternEntry, SongDocument, type SplitKeyboard,
} from '../src/editor/index.ts';
import type { Interpolation, SoundFile } from '../src/index.ts';
import { AdjustMode } from '../src/length.ts';
import type { Pattern } from '../src/modcommand.ts';
import { clamp } from '../src/util.ts';
import { Playback, type PlayOptions } from './audio.ts';

export type PageId = 'pattern' | 'samples' | 'instruments' | 'general' | 'plugins' | 'comments';
export type Theme = 'auto' | 'dark' | 'light';

export interface Settings {
	theme: Theme;
	octave: number;
	/** Number of rows that the cursor moves after entering a note */
	step: number;
	record: boolean;
	follow: boolean;
	repeat: boolean;
	/** Master volume from 0 to 100 */
	volume: number;
	layout: keyof typeof KEYBOARD_LAYOUTS;
	noteNames: NoteNames;
	hexVolume: boolean;
	/** Shows the volume of notes without a volume command. */
	defaultVolume: boolean;
	/** Moves on to the next pattern at the end of a pattern. */
	continuousScroll: boolean;
	recordNoteOff: boolean;
	recordDelay: boolean;
	previewNotes: boolean;
	fontSize: number;
	interpolation: Interpolation;
	stereoSeparation: number;
	sidebar: boolean;
	midiVelocity: boolean;
	/** Whether MIDI devices are used */
	midi: boolean;
	/** Changed keys of commands */
	keys: Record<string, string[]>;
	/** Chords of the note keys */
	chords: Chord[];
	split: SplitKeyboard;
}
const DEFAULT_SETTINGS: Settings = {
	theme: 'auto', octave: 4, step: 1, record: true, follow: true, repeat: true, volume: 80, layout: 'rows', noteNames: 'sharp', hexVolume: false,
	defaultVolume: false, continuousScroll: false, recordNoteOff: false, recordDelay: true, previewNotes: true, fontSize: 13, interpolation: 'sinc',
	stereoSeparation: 100, sidebar: true, midiVelocity: true, midi: false, keys: {}, chords: defaultChords(), split: defaultSplit(),
};
const SETTINGS_KEY = 'openmpt-ts-settings';
const INTERPOLATION: Readonly<Record<Interpolation, number>> = {
	nearest: D.SRCMODE_NEAREST, linear: D.SRCMODE_LINEAR, cubic: D.SRCMODE_CUBIC, sinc: D.SRCMODE_SINC8LP,
};

function loadSettings(): Settings {
	try {
		const stored = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}') as Partial<Settings>;
		const valid = Object.entries(stored).filter(([k, v]) => typeof v === typeof DEFAULT_SETTINGS[k as keyof Settings]);
		const settings = { ...DEFAULT_SETTINGS, ...Object.fromEntries(valid) };
		return { ...settings, chords: parseChords(settings.chords), split: parseSplit(settings.split) };
	} catch {
		return { ...DEFAULT_SETTINGS };
	}
}

interface Events {
	/** Another song has been opened */
	document: [];
	/** The song has been edited */
	change: [parts: readonly Part[]];
	/** The cursor, selection or shown pattern has changed */
	cursor: [];
	/** Another sample or instrument has been selected */
	select: [];
	settings: [];
	page: [];
	playback: [];
	/** The song has been saved or its name has changed */
	file: [];
}
type Listener = (...args: never[]) => void;

/** Whether one of the parts is of a kind such as `pattern` */
export const affects = (parts: readonly Part[], ...kinds: string[]): boolean => parts.some(part => kinds.some(kind => part === kind || part.startsWith(`${kind}:`)));

export class App {
	doc!: SongDocument;
	entry!: PatternEntry;
	readonly playback = new Playback();
	readonly settings: Settings = loadSettings();
	/** Keys of all commands and notes */
	readonly keys = new KeyBindings();
	private readonly listeners = new Map<string, Set<Listener>>();

	/** File name without extension */
	fileName = 'untitled';
	page: PageId = 'pattern';
	/** Makes the page visible, before it is updated by the `page` event */
	onShow: () => void = () => {};

	order = 0;
	pattern = 0;
	cursor: patternOps.PatternPosition = { row: 0, channel: 0, column: patternOps.Column.Note };
	/** Opposite corner of the selection */
	anchor: patternOps.PatternPosition | null = null;
	/** Instrument, or sample if there are no instruments, that is entered with notes; 0 = none */
	instrument = 1;
	/** Sample shown in the sample editor */
	sample = 1;

	private readonly held = new Map<string, { note: number; channel: number }>();

	constructor() {
		const { settings, playback } = this;
		playback.volume = volumeToGain(settings.volume);
		playback.repeat = settings.repeat;
		this.keys.add(noteCommands(KEYBOARD_LAYOUTS[settings.layout]));
		playback.onStateChange = () => this.emit('playback');
	}

	// ---------------------------------------------------------------- Events

	/** Returns a function that removes the listener. */
	on<K extends keyof Events>(event: K, listener: (...args: Events[K]) => void): () => void {
		if(!this.listeners.has(event)) this.listeners.set(event, new Set());
		const all = this.listeners.get(event)!;
		all.add(listener as unknown as Listener);
		return () => { all.delete(listener as unknown as Listener); };
	}
	emit<K extends keyof Events>(event: K, ...args: Events[K]): void {
		for(const listener of this.listeners.get(event) ?? []) (listener as (...args: Events[K]) => void)(...args);
	}

	set(settings: Partial<Settings>): void {
		Object.assign(this.settings, settings);
		try {
			localStorage.setItem(SETTINGS_KEY, JSON.stringify(this.settings));
		} catch { /* The settings are only valid for this session. */ }
		if(settings.volume !== undefined) this.playback.volume = volumeToGain(settings.volume);
		if(settings.repeat !== undefined) this.playback.repeat = settings.repeat;
		if(settings.layout !== undefined) this.keys.add(noteCommands(KEYBOARD_LAYOUTS[settings.layout]));
		this.applySettings();
		this.emit('settings');
	}
	private applySettings(): void {
		if(!this.doc) return;
		this.snd.srcMode = INTERPOLATION[this.settings.interpolation] ?? D.SRCMODE_SINC8LP;
		this.snd.stereoSeparation = Math.trunc((clamp(this.settings.stereoSeparation, 0, 200) * 128) / 100);
		this.entry.hexVolume = this.settings.hexVolume;
	}

	// ---------------------------------------------------------------- Song

	get snd(): SoundFile { return this.doc.snd; }

	open(doc: SongDocument, fileName: string): void {
		this.playback.attach(doc.snd);
		this.doc = doc;
		this.entry = new PatternEntry(doc);
		this.fileName = fileName;
		this.held.clear();
		const { orders } = doc.order;
		this.order = Math.max(0, orders.findIndex(pat => doc.snd.isPattern(pat)));
		this.pattern = doc.snd.isPattern(doc.order.at(this.order)) ? doc.order.at(this.order) : Math.max(0, doc.snd.Patterns.findIndex(Boolean));
		this.cursor = { row: 0, channel: 0, column: patternOps.Column.Note };
		this.anchor = null;
		this.instrument = this.sample = 1;
		this.applySettings();
		doc.onChange(parts => {
			if(doc !== this.doc) return;
			this.fixPosition();
			this.emit('change', parts);
		});
		this.emit('document');
	}
	/** Makes sure that everything that is selected still exists after an edit. */
	private fixPosition(): void {
		const { snd, cursor } = this;
		if(!snd.isPattern(this.pattern)) {
			const inOrder = snd.Order.at(this.order);
			this.pattern = snd.isPattern(inOrder) ? inOrder : Math.max(0, snd.Patterns.findIndex(Boolean));
		}
		this.order = clamp(this.order, 0, Math.max(0, snd.Order.length - 1));
		const numRows = this.currentPattern?.numRows ?? 1, limit = (p: patternOps.PatternPosition): patternOps.PatternPosition =>
			({ ...p, row: clamp(p.row, 0, numRows - 1), channel: clamp(p.channel, 0, snd.GetNumChannels() - 1) });
		this.cursor = limit(cursor);
		if(this.anchor) this.anchor = limit(this.anchor);
		this.sample = clamp(this.sample, 1, Math.max(1, snd.m_nSamples));
		this.instrument = clamp(this.instrument, 0, this.instrumentCount);
	}

	/** Strings are stored in the character set of the module. */
	text(s: string): string { return decodeText(s, this.snd.charset); }
	encode(s: string): string { return encodeText(s, this.snd.charset); }

	get title(): string { return this.text(this.snd.m_songName).trim() || this.fileName; }
	/** Number of items that can be used in the instrument column */
	get instrumentCount(): number { return this.snd.m_nInstruments || this.snd.m_nSamples; }
	instrumentName(index: number): string {
		const { snd } = this;
		return this.text((snd.m_nInstruments ? snd.Instruments[index]?.name : snd.Samples[index]?.name) ?? '');
	}
	selectInstrument(index: number): void {
		this.instrument = clamp(index, 0, this.instrumentCount);
		if(!this.snd.m_nInstruments && this.instrument) this.sample = this.instrument;
		this.emit('select');
	}
	selectSample(index: number): void {
		this.sample = clamp(index, 1, Math.max(1, this.snd.m_nSamples));
		if(!this.snd.m_nInstruments) this.instrument = this.sample;
		this.emit('select');
	}
	show(page: PageId): void {
		if(page === this.page) return;
		this.page = page;
		this.onShow();
		this.emit('page');
	}

	// ---------------------------------------------------------------- Pattern position

	get currentPattern(): Pattern | null { return this.snd.Patterns[this.pattern] ?? null; }
	get numRows(): number { return this.currentPattern?.numRows ?? 0; }
	get selection(): patternOps.Selection { return patternOps.selectionBetween(this.anchor ?? this.cursor, this.cursor); }
	get hasSelection(): boolean {
		const { anchor, cursor } = this;
		return anchor !== null && (anchor.row !== cursor.row || anchor.channel !== cursor.channel || anchor.column !== cursor.column);
	}
	get cell(): { pattern: number; row: number; channel: number } { return { pattern: this.pattern, row: this.cursor.row, channel: this.cursor.channel }; }

	setCursor(cursor: Partial<patternOps.PatternPosition>, extend = false): void {
		if(!extend) this.anchor = null;
		else this.anchor ??= this.cursor;
		this.cursor = { ...this.cursor, ...cursor };
		this.fixPosition();
		this.emit('cursor');
	}
	select(sel: patternOps.Selection | null): void {
		if(sel) {
			this.cursor = { row: sel.firstRow, channel: sel.firstChannel, column: sel.firstColumn };
			this.anchor = { row: sel.lastRow, channel: sel.lastChannel, column: sel.lastColumn };
		} else {
			this.anchor = null;
		}
		this.fixPosition();
		this.emit('cursor');
	}
	/** Shows the pattern of an order item. */
	setOrder(order: number, row = this.cursor.row): void {
		const { snd } = this, pat = snd.Order.at(order);
		this.order = order;
		if(snd.isPattern(pat)) this.pattern = pat;
		this.anchor = null;
		this.cursor = { ...this.cursor, row };
		this.fixPosition();
		this.emit('cursor');
	}
	/** Shows a pattern, and selects the closest order item that uses it. */
	setPattern(pattern: number): void {
		if(!this.snd.isPattern(pattern)) return;
		this.pattern = pattern;
		if(this.snd.Order.at(this.order) !== pattern) {
			const order = this.snd.Order.findOrder(pattern, this.order);
			if(order !== D.ORDERINDEX_INVALID) this.order = order;
		}
		this.anchor = null;
		this.fixPosition();
		this.emit('cursor');
	}
	/** Goes to the next or previous order item that contains a pattern. Returns false if there is none. */
	moveOrder(direction: 1 | -1, row = 0): boolean {
		const { orders } = this.doc.order;
		for(let ord = this.order + direction; ord >= 0 && ord < orders.length; ord += direction) {
			if(!this.snd.isPattern(orders[ord])) continue;
			this.setOrder(ord, row < 0 ? this.snd.Patterns[orders[ord]]!.numRows - 1 : row);
			return true;
		}
		return false;
	}

	// ---------------------------------------------------------------- Playback

	/** Time at which a row is played for the first time */
	timeAt(order: number, row: number): number | null {
		const result = this.snd.GetLength(AdjustMode.None, { mode: 'position', order, row, startOrder: 0, startRow: 0 }).at(-1);
		return result?.targetReached ? result.duration : null;
	}
	/** `order` starts at the first row of the selected order item, and `start` at that of the song or pattern. */
	play(mode: PlayOptions['mode'], from: 'start' | 'order' | 'cursor'): void {
		const row = from === 'cursor' ? this.cursor.row : 0;
		const order = mode === 'song' && from === 'start' ? 0 : this.order;
		const { pattern } = this;
		if(!this.currentPattern) return;
		const time = this.snd.Order.at(order) === pattern && (order || row) ? this.timeAt(order, row) : 0;
		this.playback.play({ mode, order, pattern, row }, time ?? 0);
	}
	togglePlay(): void {
		if(this.playback.isPlaying) this.playback.stop();
		else this.play('song', this.order || this.cursor.row ? 'cursor' : 'start');
	}

	/** Uses the stored keys. This is only possible after all commands have been added. */
	loadKeys(): void {
		try {
			this.keys.import({ format: 'openmpt-ts-keys', version: 1, keys: this.settings.keys });
		} catch { /* The default keys are used. */ }
		this.keys.onChange = () => this.set({ keys: this.keys.export().keys });
	}
	/** Command of a note key, such as `note.0` or `note.off` */
	noteCommand(e: Pick<KeyboardEvent, 'code' | 'shiftKey'>): string | undefined { return this.keys.find(noteKeyName(e), NOTES); }
	/** Number of a note key from the start of the current octave, or -1 */
	noteIndex(code: string, shiftKey = false): number {
		const match = /^note\.(\d+)$/.exec(this.noteCommand({ code, shiftKey }) ?? '');
		return match ? Number(match[1]) : -1;
	}
	/** Note of a key on the computer keyboard, or 0 */
	noteOfKey(code: string, instr = this.instrument): number {
		const index = this.noteIndex(code);
		return index < 0 ? 0 : noteInOctave(this.doc, index, this.settings.octave, instr);
	}
	/** Starts a preview note that ends with {@link release}. `id` identifies the key. */
	press(id: string, note: number, options: Parameters<Playback['noteOn']>[1]): void {
		this.release(id);
		this.held.set(id, { note, channel: this.playback.noteOn(note, options) });
	}
	release(id: string): boolean {
		const held = this.held.get(id);
		if(!held) return false;
		this.held.delete(id);
		this.playback.noteOff(held.note, held.channel);
		return true;
	}
	releaseAll(): void { for(const id of [...this.held.keys()]) this.release(id); }

	// ---------------------------------------------------------------- Clipboard

	/** Last pattern text that has been copied here, in case that the browser does not allow access to the clipboard. */
	private copied = '';
	async copyText(text: string): Promise<void> {
		this.copied = text;
		try {
			await navigator.clipboard.writeText(text);
		} catch { /* It can still be pasted within the application. */ }
	}
	rememberText(text: string): void { this.copied = text; }
	async readText(): Promise<string> {
		try {
			return await navigator.clipboard.readText() || this.copied;
		} catch {
			return this.copied;
		}
	}
	paste(text: string, mode: clipboard.PasteMode = 'overwrite'): boolean {
		const { cursor } = this;
		const result = clipboard.paste(this.doc, text, { pattern: this.pattern, order: this.order, row: cursor.row, channel: cursor.channel }, { mode });
		if(!result) return false;
		if(result.selection && result.pattern === this.pattern) this.select(result.selection);
		else this.emit('cursor');
		return true;
	}
}

/** The slider has a logarithmic feel. */
const volumeToGain = (volume: number): number => (clamp(volume, 0, 100) / 100) ** 2;
