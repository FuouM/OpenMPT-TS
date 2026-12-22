// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Commands with their default keys, see mptrack/DefaultKeyBindings.h.

import type { PageId } from './app.ts';
import { attempt, type MenuItem } from './dom.ts';

export interface Command {
	label: string;
	/** Heading in the list of keys */
	group: string;
	run: () => unknown;
	/** Such as `Ctrl+Shift+Z`; the first one is shown in menus. */
	keys?: readonly string[];
	/** The keys only work on this page. */
	page?: PageId;
	enabled?: () => boolean;
	checked?: () => boolean;
	/** The keys also work while editing text. */
	global?: boolean;
}

const CODES: Readonly<Record<string, string>> = {
	Equal: '=', Minus: '-', Period: '.', Comma: ',', Slash: '/', Backslash: '\\', Backquote: '`', Semicolon: ';', Quote: '\'', BracketLeft: '[', BracketRight: ']',
	NumpadAdd: 'Num+', NumpadSubtract: 'Num-', NumpadMultiply: 'Num*', NumpadDivide: 'Num/', NumpadEnter: 'Enter', Space: 'Space',
};

/** Name of a pressed key combination. Letters depend on the keyboard layout, everything else on the position of the key. */
export function keyName(e: KeyboardEvent): string {
	let key = CODES[e.code] ?? e.key;
	if(/^Digit\d$/.test(e.code)) key = e.code.slice(5);
	else if(/^Numpad\d$/.test(e.code)) key = `Num${e.code.slice(6)}`;
	else if(/^Key[A-Z]$/.test(e.code)) key = /^[a-z]$/i.test(e.key) ? e.key.toUpperCase() : e.code.slice(3);
	return `${e.ctrlKey || e.metaKey ? 'Ctrl+' : ''}${e.altKey ? 'Alt+' : ''}${e.shiftKey ? 'Shift+' : ''}${key}`;
}

const SYMBOLS: Readonly<Record<string, string>> = { ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Delete: 'Del', Insert: 'Ins', Escape: 'Esc', PageUp: 'PgUp', PageDown: 'PgDn' };
export const keyText = (key: string): string => key.replace(/[A-Z][a-zA-Z]+$/, name => SYMBOLS[name] ?? name);

export class Commands {
	readonly all = new Map<string, Command>();
	private readonly byKey = new Map<string, Command>();

	add(commands: Readonly<Record<string, Command>>): void {
		for(const [id, command] of Object.entries(commands)) {
			this.all.set(id, command);
			for(const key of command.keys ?? []) this.byKey.set(`${command.page ?? ''}:${key}`, command);
		}
	}
	run(id: string): void {
		const command = this.all.get(id)!;
		if(command.enabled?.() ?? true) attempt(command.run);
	}
	/** Runs the command of a key. Returns whether there is one. */
	handle(e: KeyboardEvent, page: PageId, inText: boolean): boolean {
		const key = keyName(e), command = this.byKey.get(`${page}:${key}`) ?? this.byKey.get(`:${key}`);
		if(!command || (inText && !command.global)) return false;
		e.preventDefault();
		if(command.enabled?.() ?? true) attempt(command.run);
		return true;
	}
	item(id: string): MenuItem {
		const command = this.all.get(id);
		if(!command) throw new Error(`Unknown command: ${id}`);
		return {
			label: command.label, hint: command.keys?.length ? keyText(command.keys[0]) : '', checked: command.checked?.(),
			disabled: !(command.enabled?.() ?? true), run: () => { attempt(command.run); },
		};
	}
	/** Menu with a list of commands; `-` is a separator. */
	menu(...ids: string[]): MenuItem[] { return ids.map(id => (id === '-' ? '-' : this.item(id))); }
}
