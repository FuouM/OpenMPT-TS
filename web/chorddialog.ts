// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// Chord editor and split keyboard, based on CChordEditor and CSplitKeyboardSettings in mptrack/PatternEditorDialogs.cpp.

import * as D from '../src/defs.ts';
import { type Chord, CHORD_KEYS, CHORD_RANGE, defaultChords, MAX_CHORD_NOTES, MAX_SPLIT_OCTAVES, noteInOctave, noteName, NOTES, toggleChordNote } from '../src/editor/index.ts';
import type { App } from './app.ts';
import { keyLabel } from './commands.ts';
import { button, dialog, formDialog, h, newId } from './dom.ts';

const isBlack = (note: number): boolean => [1, 3, 6, 8, 10].includes(((note % 12) + 12) % 12);

/** Changes the chords that are entered with Shift and a note key. */
export async function chordDialog(app: App): Promise<void> {
	const chords = app.settings.chords.slice(), names = app.settings.noteNames;
	/** Name of a note, relative to the current octave */
	const offsetName = (offset: number): string => {
		const octave = Math.floor(offset / 12);
		return `${noteName(D.NOTE_MIN + ((offset % 12) + 12) % 12, names).slice(0, 2).replace('-', '')}${octave ? ` (${octave > 0 ? '+' : '−'}${Math.abs(octave)} octave${Math.abs(octave) > 1 ? 's' : ''})` : ''}`;
	};
	const semitones = (n: number): string => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n)}`;
	let index = 0;
	const change = (chord: Chord): void => {
		chords[index] = chord;
		update();
	};
	const select = (options: readonly (readonly [string, string])[], onchange: (v: string) => void): HTMLSelectElement => {
		const el = h('select', { id: newId(), onchange: () => onchange(el.value) }, ...options.map(([value, text]) => h('option', { value }, text)));
		return el;
	};
	const row = (label: string, control: HTMLElement): HTMLElement => h('div', { class: 'form-row' }, h('label', { for: control.id }, label), control);
	const noteKeys = [...app.keys.all.keys()].filter(id => /^note\.\d/.test(id));
	const shortcut = select(noteKeys.map((id, i) => [String(i), `${offsetName(i)}${app.keys.keys(id)[0] ? `, Shift+${keyLabel(app.keys.keys(id)[0], NOTES)}` : ''}`]), v => {
		index = Number(v);
		update();
	});
	const key = select(CHORD_KEYS.map(k => [String(k), k === 'relative' ? 'Note in the pattern' : offsetName(k)]), v => change({ ...chords[index], key: v === 'relative' ? v : Number(v) }));
	const notes = Array.from({ length: MAX_CHORD_NOTES }, (_, i) => select([], v => {
		const list = [...chords[index].notes];
		if(v === '') list.splice(i, 1);
		else list[Math.min(i, list.length)] = Number(v);
		change({ ...chords[index], notes: [...new Set(list)].sort((a, b) => a - b) });
	}));
	const piano = h('div', { class: 'piano', role: 'group', 'aria-label': 'Notes of the chord' });
	const [first, end] = CHORD_RANGE;
	const whiteCount = Array.from({ length: end - first }, (_, i) => first + i).filter(n => !isBlack(n)).length;
	let position = 0;
	for(let n = first; n < end; n++) {
		const black = isBlack(n), width = 100 / whiteCount;
		piano.append(h('button', {
			type: 'button', class: black ? 'black' : 'white', 'data-note': n, style: black ? `left: ${position * width - width * .32}%; width: ${width * .64}%` : `left: ${position * width}%; width: ${width}%`,
			onclick: () => change(toggleChordNote(chords[index], n)),
		}));
		if(!black) position++;
	}
	const hint = h('p', { class: 'hint' });
	/** Offset of the base note on the keyboard of the dialog */
	const baseOffset = (chord: Chord): number => (chord.key === 'relative' ? 0 : chord.key % 12);
	const update = (): void => {
		const chord = chords[index], isRelative = chord.key === 'relative', base = baseOffset(chord);
		shortcut.value = String(index);
		key.value = String(chord.key);
		const text = (n: number): string => (isRelative ? `${semitones(n)} semitone${Math.abs(n) === 1 ? '' : 's'}` : offsetName(n));
		notes.forEach((el, i) => {
			el.replaceChildren(h('option', { value: '' }, 'None'), ...Array.from({ length: end - first }, (_, j) => h('option', { value: String(first + j) }, text(first + j))));
			el.value = String(chord.notes[i] ?? '');
			el.disabled = i > chord.notes.length;
		});
		for(const el of piano.children as unknown as Iterable<HTMLElement>) {
			const n = Number(el.dataset.note), isOn = chord.notes.includes(n);
			el.classList.toggle('base', n === base);
			el.setAttribute('aria-pressed', String(isOn));
			el.setAttribute('aria-label', text(n) + (n === base ? ', base note' : ''));
			el.title = text(n);
		}
		hint.textContent = isRelative
			? 'The chord starts at the note that is already in the pattern, or at that of the last chord. The keyboard shows the distance from it.'
			: 'The notes are in the octave of the base note, which starts at the marked C key in the middle, or in the next ones.';
	};
	const preview = h('button', {
		type: 'button',
		onclick: () => {
			const start = noteInOctave(app.doc, 0, app.settings.octave, app.instrument);
			app.entry.chordNotes(chords[index], start + index, 0, start).forEach((note, i) => app.press(`chord/${i}`, note, { instr: app.instrument || 1 }));
			clearTimeout(timer);
			timer = window.setTimeout(stop, 1000);
		},
	}, 'Play');
	let timer = 0;
	const stop = (): void => { for(let i = 0; i <= MAX_CHORD_NOTES; i++) app.release(`chord/${i}`); };
	update();
	const ok = await dialog('Chord Editor', [
		h('p', {}, 'In the note column, Shift and a note key enter a chord in the channel of the cursor and those to its right.'),
		row('Shortcut', shortcut), row('Base note', key), ...notes.map((el, i) => row(`Note ${i + 2}`, el)), piano, hint,
		h('div', { class: 'row' }, preview, button('Clear', () => change({ ...chords[index], notes: [] })), button('Reset', () => change(defaultChords()[index])), button('Reset All', () => {
			chords.splice(0, chords.length, ...defaultChords());
			update();
		})),
	], [{ label: 'Cancel', value: false }, { label: 'Apply', value: true, kind: 'primary' }], { wide: true });
	clearTimeout(timer);
	stop();
	if(ok) app.set({ chords });
}

/** Changes the settings for the lower part of the keyboard. */
export async function splitDialog(app: App): Promise<void> {
	const { split, noteNames } = app.settings, signed = (n: number): string => (n ? `${n > 0 ? '+' : '−'}${Math.abs(n)}` : 'Off');
	const count = app.instrumentCount;
	const v = await formDialog('Split Keyboard', {
		note: { label: 'Highest note', type: 'select', value: String(split.note), options: Array.from({ length: D.NOTE_MAX - D.NOTE_MIN + 1 }, (_, i) => [String(D.NOTE_MIN + i), noteName(D.NOTE_MIN + i, noteNames)] as const) },
		octaves: { label: 'Transpose by octaves', type: 'select', value: String(split.octaves), options: Array.from({ length: MAX_SPLIT_OCTAVES * 2 + 1 }, (_, i) => MAX_SPLIT_OCTAVES - i).map(n => [String(n), signed(n)] as const) },
		instr: { label: 'Instrument', type: 'select', value: String(split.instr), options: [['0', 'As selected'], ...Array.from({ length: Math.max(count, split.instr) }, (_, i) => [String(i + 1), `${i + 1}: ${i < count ? app.instrumentName(i + 1) : ''}`] as const)] },
		volume: { label: 'Volume', type: 'number', value: split.volume, min: 0, max: 64, hint: '0 = unchanged' },
	}, 'Apply', { intro: 'Notes up to the highest note can have another octave, instrument and volume when they are entered in patterns. Without any of these, the keyboard is not split.' });
	if(v) app.set({ split: { note: Number(v.note), octaves: Number(v.octaves), instr: Number(v.instr), volume: Math.round(v.volume) } });
}
