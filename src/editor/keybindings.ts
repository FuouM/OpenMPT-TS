// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Changeable key combinations, based on mptrack/CommandSet.cpp and mptrack/KeyConfigDlg.cpp.

/** A command that can be assigned to keys. */
export interface KeyCommand {
	label: string;
	/** Heading in lists */
	group: string;
	/** Default keys, such as `Ctrl+Shift+Z` */
	keys?: readonly string[];
	/** The keys only work in this context, for example on one page; they take precedence over keys without a context there. */
	page?: string;
}

const CODES: Readonly<Record<string, string>> = {
	Equal: '=', Minus: '-', Period: '.', Comma: ',', Slash: '/', Backslash: '\\', Backquote: '`', Semicolon: ';', Quote: '\'', BracketLeft: '[', BracketRight: ']',
	NumpadAdd: 'Num+', NumpadSubtract: 'Num-', NumpadMultiply: 'Num*', NumpadDivide: 'Num/', NumpadEnter: 'Enter', Space: 'Space',
};
const MODIFIERS = ['Ctrl', 'Alt', 'Shift', 'Meta'];

/** The part of a KeyboardEvent that is needed to identify a key */
export interface KeyPress { code: string; key: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }

/** Name of a pressed key combination. Letters depend on the keyboard layout, everything else on the position of the key. */
export function keyName(e: KeyPress): string {
	let key = CODES[e.code] ?? e.key;
	if(/^Digit\d$/.test(e.code)) key = e.code.slice(5);
	else if(/^Numpad\d$/.test(e.code)) key = `Num${e.code.slice(6)}`;
	else if(/^Key[A-Z]$/.test(e.code)) key = /^[a-z]$/i.test(e.key) ? e.key.toUpperCase() : e.code.slice(3);
	return `${e.ctrlKey || e.metaKey ? 'Ctrl+' : ''}${e.altKey ? 'Alt+' : ''}${e.shiftKey ? 'Shift+' : ''}${key}`;
}
/** Whether only a modifier key has been pressed so far */
export const isModifier = (e: Pick<KeyPress, 'key'>): boolean => [...MODIFIERS, 'Control', 'AltGraph', 'CapsLock', 'OS', 'Dead', 'Process', 'Unidentified'].includes(e.key);

/** Keys of notes are identified by their position only, because they form a piano keyboard: `KeyQ` or `Shift+KeyQ`. */
export const noteKeyName = (e: Pick<KeyPress, 'code' | 'shiftKey'>): string => `${e.shiftKey ? 'Shift+' : ''}${e.code}`;
/** Name of a note key as in the keys of commands */
const plainKey = (key: string): string => key.replace(/[^+]+$/, code => (/^(Key|Digit)/.test(code) ? code.replace(/^Key|^Digit/, '') : CODES[code] ?? code));

/** Commands with this context are {@link noteKeyName keys of notes}. */
export const NOTES = 'notes';
/** Keys for the notes, and for special notes in patterns. `layout` contains the codes of the keys for consecutive notes. */
export function noteCommands(layout: readonly string[]): Record<string, KeyCommand> {
	const group = 'Notes', page = NOTES, names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'], octaves = ['current octave', 'next octave', 'second next octave'];
	return {
		...Object.fromEntries(Array.from({ length: NUM_NOTE_KEYS }, (_, i) => [`note.${i}`, { label: `${names[i % 12]} in the ${octaves[Math.floor(i / 12)]}`, group, page, keys: layout[i] ? [layout[i]] : [] }])),
		'note.off': { label: 'Note Off', group, page, keys: ['Equal'] },
		'note.fade': { label: 'Note Fade', group, page, keys: ['Shift+Equal'] },
		'note.cut': { label: 'Note Cut', group, page, keys: ['Backquote', 'IntlBackslash'] },
		'note.pcs': { label: 'Smooth Parameter Control', group, page, keys: ['Minus'] },
		'note.pc': { label: 'Parameter Control', group, page, keys: ['Shift+Minus'] },
	};
}
const NUM_NOTE_KEYS = 36;
/** Contexts in which notes can be played */
const NOTE_PAGES: readonly string[] = ['', 'pattern', 'samples', 'instruments'];

const isKey = (key: unknown): key is string => typeof key === 'string' && key.length < 40 && /^((Ctrl|Alt|Shift)\+)*[^+]*.$/.test(key);

export interface KeyFile {
	format: 'openmpt-ts-keys';
	version: 1;
	/** Changed commands with all of their keys */
	keys: Record<string, string[]>;
}

/** Keys of all commands with the changes of the user. */
export class KeyBindings {
	/** Called after every change */
	onChange: () => void = () => {};
	private readonly commands = new Map<string, KeyCommand>();
	private changes = new Map<string, readonly string[]>();
	private byKey: Map<string, string> | null = null;

	/** Adds commands, or replaces existing ones with the same ID. */
	add(commands: Readonly<Record<string, KeyCommand>>): void {
		for(const [id, command] of Object.entries(commands)) this.commands.set(id, command);
		this.byKey = null;
	}
	get all(): ReadonlyMap<string, KeyCommand> { return this.commands; }

	keys(id: string): readonly string[] { return this.changes.get(id) ?? this.commands.get(id)?.keys ?? []; }
	isChanged(id: string): boolean { return this.changes.has(id); }
	get hasChanges(): boolean { return this.changes.size > 0; }

	/** Finds the command of a key. Keys of the context take precedence. */
	find(key: string, context = ''): string | undefined {
		if(!this.byKey) {
			this.byKey = new Map();
			// The first command wins if there is a conflict.
			for(const [id, command] of this.commands) for(const k of this.keys(id)) if(!this.byKey.has(`${command.page ?? ''}:${k}`)) this.byKey.set(`${command.page ?? ''}:${k}`, id);
		}
		return this.byKey.get(`${context}:${key}`) ?? (context === NOTES ? undefined : this.byKey.get(`:${key}`));
	}

	/** Other commands that use a key where the given one can be used. */
	conflicts(id: string, key: string): string[] {
		const context = this.commands.get(id)?.page ?? '', plain = (k: string, page: string): string => (page === NOTES ? plainKey(k) : k);
		const overlaps = (other: string): boolean => other === context || !other || !context
			|| (context === NOTES && NOTE_PAGES.includes(other)) || (other === NOTES && NOTE_PAGES.includes(context));
		return [...this.commands].flatMap(([other, { page = '' }]) =>
			(other !== id && overlaps(page) && this.keys(other).some(k => plain(k, page) === plain(key, context)) ? [other] : []));
	}
	/** All commands that have a conflict */
	allConflicts(): Map<string, string[]> {
		const out = new Map<string, string[]>();
		for(const id of this.commands.keys()) {
			const others = this.keys(id).flatMap(key => this.conflicts(id, key));
			if(others.length) out.set(id, [...new Set(others)]);
		}
		return out;
	}

	/** Changes the keys of a command. */
	set(id: string, keys: readonly string[]): void {
		const command = this.commands.get(id);
		if(!command) return;
		const unique = [...new Set(keys)], defaults = command.keys ?? [];
		if(unique.length === defaults.length && unique.every((key, i) => key === defaults[i])) this.changes.delete(id);
		else this.changes.set(id, unique);
		this.changed();
	}
	/** Assigns a key to a command in addition to the others, and optionally removes it from all commands with a conflict. */
	assign(id: string, key: string, removeOthers = false): void {
		if(removeOthers) {
			const context = this.commands.get(id)?.page ?? '', plain = context === NOTES ? plainKey(key) : key;
			for(const other of this.conflicts(id, key)) {
				const isNote = this.commands.get(other)!.page === NOTES;
				this.set(other, this.keys(other).filter(k => (isNote ? plainKey(k) : k) !== plain));
			}
		}
		this.set(id, [...this.keys(id), key]);
	}
	unassign(id: string, key: string): void { this.set(id, this.keys(id).filter(k => k !== key)); }
	/** Restores the default keys of one command or of all. */
	reset(id?: string): void {
		if(id === undefined) this.changes.clear();
		else this.changes.delete(id);
		this.changed();
	}
	private changed(): void {
		this.byKey = null;
		this.onChange();
	}

	/** Contents of a file with all changes */
	export(): KeyFile {
		return { format: 'openmpt-ts-keys', version: 1, keys: Object.fromEntries([...this.changes].map(([id, keys]) => [id, [...keys]])) };
	}
	/** Replaces all changes by those of a file. Returns the number of entries that could not be used; throws an error if it is not a file with keys. */
	import(data: unknown): number {
		const file = data as Partial<KeyFile> | null;
		if(typeof file !== 'object' || file?.format !== 'openmpt-ts-keys' || typeof file.keys !== 'object' || file.keys === null) throw new Error('This file does not contain any keyboard shortcuts.');
		let ignored = 0;
		const changes = new Map<string, readonly string[]>();
		for(const [id, keys] of Object.entries(file.keys)) {
			if(this.commands.has(id) && Array.isArray(keys) && keys.every(isKey)) changes.set(id, [...new Set(keys)]);
			else ignored++;
		}
		this.changes = changes;
		this.changed();
		return ignored;
	}
}
