// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Lists of the keyboard shortcuts, and the dialog that changes them (mptrack/KeyConfigDlg.cpp).

import { isModifier, type KeyBindings, type KeyCommand, keyName, noteKeyName, NOTES } from '../src/editor/index.ts';
import type { App } from './app.ts';
import { keyLabel } from './commands.ts';
import { attempt, button, dialog, h, iconButton, toast } from './dom.ts';
import { download, pickFiles } from './files.ts';

type Entry = readonly [id: string, command: KeyCommand];
function byGroup(keys: KeyBindings): Map<string, Entry[]> {
	const groups = new Map<string, Entry[]>();
	for(const entry of keys.all) groups.set(entry[1].group, [...groups.get(entry[1].group) ?? [], entry]);
	return groups;
}

/** Shows all keys. */
export async function showKeys(app: App): Promise<void> {
	const { keys } = app, label = (id: string): string => keyLabel(keys.keys(id)[0] ?? '', NOTES) || '–';
	const table = (name: string, rows: readonly (readonly [string, string])[]): HTMLElement =>
		h('section', {}, h('h3', {}, name), h('table', {}, h('tbody', {}, ...rows.map(([key, text]) => h('tr', {}, h('th', { scope: 'row' }, h('kbd', {}, key)), h('td', {}, text))))));
	const octave = (first: number): string => `${[0, 1, 2].map(i => label(`note.${first + i}`)).join(' ')} …`;
	const groups = byGroup(keys);
	const notes = (groups.get('Notes') ?? []).filter(([id]) => !/\d$/.test(id));
	groups.delete('Notes');
	const change = await dialog('Keyboard Shortcuts', [h('div', { class: 'key-list', tabindex: '0' },
		table('Notes', [
			[octave(0), 'Notes in the current octave'], [octave(12), 'One octave higher'], [octave(24), 'Two octaves higher'], ['Shift+note', 'Chord'], ['0–9', 'Octave of the note at the cursor'],
			...notes.map(([id, { label: text }]) => [keys.keys(id).map(key => keyLabel(key, NOTES)).join(', '), text] as const),
		]),
		...[...groups].map(([name, list]) => table(name, list.flatMap(([id, c]) => (keys.keys(id).length ? [[keys.keys(id).map(key => keyLabel(key)).join(', '), c.label] as const] : [])))))],
	[{ label: 'Change…', value: true }, { label: 'Close', value: false, kind: 'primary' }], { wide: true });
	if(change) await keyDialog(app);
}

/** Changes keys. All changes are used and stored immediately. */
export async function keyDialog(app: App): Promise<void> {
	const { keys } = app, message = h('p', { class: 'key-message', role: 'status' }), list = h('div', { class: 'key-editor', tabindex: '-1' });
	const rows = new Map<string, HTMLElement>();
	/** Command that gets the next pressed key */
	let recording: string | null = null;
	const nameOf = (id: string): string => `“${keys.all.get(id)!.label}”`;
	const say = (...content: (Node | string)[]): void => message.replaceChildren(...content);

	const startRecording = (id: string): void => {
		const previous = recording;
		recording = id;
		if(previous) updateRow(previous);
		updateRow(id);
		say(`Press the new keys for ${nameOf(id)}, or Esc to cancel.`);
		rows.get(id)!.querySelector<HTMLElement>('.add')!.focus();
	};
	const stopRecording = (): void => {
		const id = recording;
		recording = null;
		if(!id) return;
		updateRow(id);
		rows.get(id)!.querySelector<HTMLElement>('.add')!.focus();
	};
	const record = (e: KeyboardEvent): void => {
		e.preventDefault();
		e.stopPropagation();
		if(isModifier(e) || e.repeat) return;
		const id = recording!, { page } = keys.all.get(id)!;
		say('');
		if(e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey) return stopRecording();
		if(page === NOTES && (e.ctrlKey || e.altKey || e.metaKey)) return say('Notes can only be used with single keys or the Shift key.');
		const key = page === NOTES ? noteKeyName(e) : keyName(e), text = keyLabel(key, page);
		stopRecording();
		if(keys.keys(id).includes(key)) return say(`${text} is already used for ${nameOf(id)}.`);
		const conflicts = keys.conflicts(id, key);
		const assign = (removeOthers: boolean): void => {
			keys.assign(id, key, removeOthers);
			for(const other of rows.keys()) updateRow(other);
			say(`${nameOf(id)} now has the key ${text}.`);
			rows.get(id)!.querySelector<HTMLElement>('.add')!.focus();
		};
		if(!conflicts.length) return assign(false);
		say(h('span', {}, `${text} is already used for ${conflicts.map(nameOf).join(', ')}.`), button('Use Only Here', () => assign(true)), button('Keep Both', () => assign(false)), button('Cancel', () => say('')));
		message.querySelector('button')!.focus();
	};
	const updateRow = (id: string): void => {
		const row = rows.get(id)!, command = keys.all.get(id)!, { page } = command, isRecording = recording === id;
		const others = keys.keys(id).map(key => keys.conflicts(id, key));
		row.classList.toggle('changed', keys.isChanged(id));
		row.lastElementChild!.replaceChildren(
			...keys.keys(id).map((key, i) => h('span', { class: others[i].length ? 'key conflict' : 'key', title: others[i].length ? `Also used for ${others[i].map(nameOf).join(', ')}` : undefined }, keyLabel(key, page),
				iconButton('close', `Remove ${keyLabel(key, page)} from ${command.label}`, () => {
					keys.unassign(id, key);
					for(const other of rows.keys()) updateRow(other);
					row.querySelector<HTMLElement>('.add')!.focus();
				}))),
			h('button', { type: 'button', class: isRecording ? 'add active' : 'add', 'aria-label': `Add a key for ${command.label}`, onclick: () => (isRecording ? stopRecording() : startRecording(id)) }, isRecording ? 'Press keys…' : 'Add'),
			...(keys.isChanged(id) ? [iconButton('undo', `Reset the keys of ${command.label}`, () => {
				keys.reset(id);
				for(const other of rows.keys()) updateRow(other);
				row.querySelector<HTMLElement>('.add')!.focus();
			})] : []));
	};
	for(const [name, commands] of byGroup(keys)) {
		list.append(h('section', {}, h('h3', {}, name), ...commands.map(([id, command]) => {
			const row = h('div', { class: 'key-row' }, h('span', {}, command.label), h('span', { class: 'keys' }));
			rows.set(id, row);
			return row;
		})));
	}
	const updateAll = (): void => { for(const id of rows.keys()) updateRow(id); };
	updateAll();

	const onlyConflicts = h('input', { type: 'checkbox', onchange: () => applyFilter() });
	const filter = h('input', { type: 'search', placeholder: 'Find a command or key', 'aria-label': 'Find a command or key', oninput: () => applyFilter() });
	const applyFilter = (): void => {
		const text = filter.value.trim().toLowerCase(), conflicts = onlyConflicts.checked ? keys.allConflicts() : null;
		for(const [id, row] of rows) {
			const { label, page } = keys.all.get(id)!;
			row.hidden = !(`${label} ${keys.keys(id).map(key => keyLabel(key, page)).join(' ')}`.toLowerCase().includes(text) && (!conflicts || conflicts.has(id)));
		}
		for(const section of list.children) (section as HTMLElement).hidden = !section.querySelector('.key-row:not([hidden])');
	};
	const body = h('div', { class: 'key-dialog' },
		h('div', { class: 'row' }, filter, h('label', { class: 'field' }, onlyConflicts, 'Only conflicts'), h('span', { class: 'spacer' }),
			button('Import…', () => {
				void (async () => {
					const [file] = await pickFiles({ accept: '.json' });
					if(!file) return;
					const text = await file.text();
					attempt(() => {
						let data: unknown = null;
						try {
							data = JSON.parse(text);
						} catch { /* Not a file with keys either */ }
						const ignored = keys.import(data);
						updateAll();
						toast(ignored ? `The keys have been imported. ${ignored} unknown ${ignored === 1 ? 'entry was' : 'entries were'} ignored.` : 'The keys have been imported.');
					});
				})();
			}),
			button('Export', () => download(new TextEncoder().encode(JSON.stringify(keys.export(), null, '\t')), 'openmpt-ts-keys.json', 'application/json')),
			button('Reset All', () => {
				if(!keys.hasChanges) return say('All commands have their default keys.');
				say(h('span', {}, 'Restore the default keys of all commands?'), button('Reset', () => {
					keys.reset();
					updateAll();
					say('All commands have their default keys again.');
				}, { class: 'danger' }), button('Cancel', () => say('')));
				message.querySelector('button')!.focus();
			})),
		message, list);
	// While a key is recorded, no control may react to it.
	body.addEventListener('keydown', e => { if(recording) record(e); else if(e.key === 'Enter' && e.target === filter) e.preventDefault(); }, true);
	body.addEventListener('focusout', e => { if(recording && e.relatedTarget && !(e.relatedTarget as HTMLElement).matches('.add')) stopRecording(); });
	await dialog('Change Keyboard Shortcuts', [body], [{ label: 'Close', value: true, kind: 'primary' }], { wide: true });
}
