// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Commands with their default keys, see mptrack/DefaultKeyBindings.h.

import { type KeyBindings, type KeyCommand, keyName, NOTES } from '../src/editor/index.ts';
import type { PageId } from './app.ts';
import { attempt, type MenuItem } from './dom.ts';

export interface Command extends KeyCommand {
	run: () => unknown;
	/** The keys only work on this page. */
	page?: PageId;
	enabled?: () => boolean;
	checked?: () => boolean;
	/** The keys also work while editing text. */
	global?: boolean;
}

const SYMBOLS: Readonly<Record<string, string>> = { ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Delete: 'Del', Insert: 'Ins', Escape: 'Esc', PageUp: 'PgUp', PageDown: 'PgDn' };
export const keyText = (key: string): string => key.replace(/[A-Z][a-zA-Z]+$/, name => SYMBOLS[name] ?? name);
/** Keys of notes on the user's keyboard, where the browser supports this */
let layoutMap: ReadonlyMap<string, string> | null = null;
void (navigator as { keyboard?: { getLayoutMap?: () => Promise<ReadonlyMap<string, string>> } }).keyboard?.getLayoutMap?.().then(map => { layoutMap = map; }, () => {});
const PLAIN: Readonly<Record<string, string>> = { Equal: '=', Minus: '-', Period: '.', Comma: ',', Slash: '/', Backslash: '\\', IntlBackslash: '<', Backquote: '`', Semicolon: ';', Quote: '\'', BracketLeft: '[', BracketRight: ']' };
/** Text for a key of a command, or of a note if `page` is {@link NOTES} */
export const keyLabel = (key: string, page?: string): string =>
	keyText(page === NOTES ? key.replace(/[^+]+$/, code => layoutMap?.get(code)?.toUpperCase() ?? PLAIN[code] ?? code.replace(/^(Key|Digit)/, '')) : key);

export class Commands {
	readonly all = new Map<string, Command>();
	readonly keys: KeyBindings;

	constructor(keys: KeyBindings) { this.keys = keys; }
	add(commands: Readonly<Record<string, Command>>): void {
		for(const [id, command] of Object.entries(commands)) this.all.set(id, command);
		this.keys.add(commands);
	}
	/** The first key of a command, or an empty string */
	hint(id: string): string { return keyText(this.keys.keys(id)[0] ?? ''); }
	/** Adds the key of a command to a text. */
	withHint(text: string, id: string): string { return this.hint(id) ? `${text} (${this.hint(id)})` : text; }
	run(id: string): void {
		const command = this.all.get(id)!;
		if(command.enabled?.() ?? true) attempt(command.run);
	}
	/** Runs the command of a key. Returns whether there is one. */
	handle(e: KeyboardEvent, page: PageId, inText: boolean): boolean {
		const command = this.all.get(this.keys.find(keyName(e), page) ?? '');
		if(!command || (inText && !command.global)) return false;
		e.preventDefault();
		if(command.enabled?.() ?? true) attempt(command.run);
		return true;
	}
	item(id: string): MenuItem {
		const command = this.all.get(id);
		if(!command) throw new Error(`Unknown command: ${id}`);
		return {
			label: command.label, hint: this.hint(id), checked: command.checked?.(),
			disabled: !(command.enabled?.() ?? true), run: () => { attempt(command.run); },
		};
	}
	/** Menu with a list of commands; `-` is a separator. */
	menu(...ids: string[]): MenuItem[] { return ids.map(id => (id === '-' ? '-' : this.item(id))); }
}
