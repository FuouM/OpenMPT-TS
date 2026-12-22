// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// Tuning editor, based on mptrack/TuningDialog.cpp and mptrack/tuningRatioMapWnd.cpp.

import * as D from '../src/defs.ts';
import {
	addTunings, assignTuning, centsToRatio, createTuning, editTuning, exportScala, exportTuning, exportTuningCollection, importTunings, instrumentsWithTuning, MAX_TUNING_NOTE_NAME, ratioToCents,
	removeTuning, TUNING_TYPES, type TuningKind, tuningKind,
} from '../src/editor/index.ts';
import type { Tuning } from '../src/tuning.ts';
import type { App } from './app.ts';
import { alertDialog, attempt, button, type Control, h, iconButton, type MenuItem, numberControl, showMenu, textControl, toast } from './dom.ts';
import { download, pickFiles } from './files.ts';
import { commitOnEnter, songDialog } from './songdialogs.ts';

const MAX_GROUP_SIZE = 256;

export async function tuningDialog(app: App): Promise<void> {
	const { doc, snd } = app, tunings = (): Tuning[] => snd.m_tunings.tunings;
	if(snd.m_nType !== D.MOD_TYPE_MPT) {
		await alertDialog('Tunings', `The ${doc.formatName} format does not support tunings.`);
		return;
	}
	const initial = snd.Instruments[app.instrument]?.pTuning;
	let index = initial ? Math.max(0, tunings().indexOf(initial)) : 0;
	const current = (): Tuning | undefined => tunings()[index];
	const change = (fn: (t: Tuning) => boolean | void): void => {
		const tuning = current();
		if(tuning) attempt(() => editTuning(doc, tuning, fn));
	};

	const list = h('select', { size: 12, 'aria-label': 'Tunings', onchange: () => {
		index = list.selectedIndex;
		update();
	} });
	const add = (created: readonly Tuning[]): void => {
		const added = attempt(() => addTunings(doc, created));
		if(added) index = tunings().indexOf(added[0]);
		update();
	};
	const importFiles = async (): Promise<void> => {
		for(const file of await pickFiles({ multiple: true, accept: '.tun,.tc,.scl' })) {
			const data = new Uint8Array(await file.arrayBuffer()), loaded = attempt(() => importTunings(data, file.name));
			if(loaded?.length) add(loaded);
			else if(loaded) toast(`“${file.name}” does not contain any tunings.`);
		}
	};
	const fileName = (): string => (current()?.name ?? '').replace(/[\\/:*?"<>|]/g, '_').trim() || 'tuning';
	const exportMenu = (): MenuItem[] => [
		{ label: 'OpenMPT Tuning (.tun)', disabled: !current(), run: () => { attempt(() => download(exportTuning(current()!), `${fileName()}.tun`)); } },
		{ label: 'Scala Scale (.scl)', disabled: !current(), run: () => {
			attempt(() => download(exportScala(current()!, `${fileName()}.scl`), `${fileName()}.scl`));
			if(tuningKind(current()!) === 'general') toast('Scala scales always repeat, so not everything in this tuning can be exported.');
		} },
		{ label: 'All Tunings (.tc)', run: () => { attempt(() => download(exportTuningCollection(doc, app.fileName), `${app.fileName}.tc`)); } },
	];
	const remove = iconButton('remove', 'Remove the tuning', () => {
		const tuning = current();
		if(!tuning) return;
		const count = instrumentsWithTuning(doc, tuning).length;
		attempt(() => removeTuning(doc, tuning));
		index = Math.max(0, Math.min(index, tunings().length - 1));
		update();
		if(count) toast(`The tuning was used by ${count} instrument${count === 1 ? '' : 's'}. You can undo this with Ctrl+Z.`);
	});
	const duplicate = iconButton('copy', 'Duplicate the tuning', () => { if(current()) add([current()!]); });
	const tools = h('div', { class: 'row' },
		button('New', e => showMenu((Object.entries(TUNING_TYPES) as [TuningKind, string][]).map(([kind, label]) => ({ label, run: () => add([createTuning(kind)]) })), e.currentTarget as HTMLElement), { class: 'dropdown', 'aria-haspopup': 'menu' }),
		duplicate, remove, button('Import…', () => { void importFiles(); }), button('Export', e => showMenu(exportMenu(), e.currentTarget as HTMLElement), { class: 'dropdown', 'aria-haspopup': 'menu' }));

	const hasGroups = (): boolean => (current()?.GetGroupSize() ?? 0) > 0;
	const controls: Control[] = [
		textControl({ label: 'Name', enabled: () => Boolean(current()), get: () => current()?.name ?? '', set: v => change(t => { t.name = v; }) }),
		numberControl({ label: 'Notes per group', min: 1, max: MAX_GROUP_SIZE, enabled: hasGroups, title: 'The ratios repeat after this number of notes', get: () => current()?.GetGroupSize() ?? 0, set: v => change(t => t.ChangeGroupsize(Math.round(v))) }),
		numberControl({ label: 'Group ratio', min: 0.03, max: 1000, step: 'any', digits: 6, enabled: hasGroups, title: 'Ratio of a note to the same note in the previous group; 2 = octave', get: () => current()?.GetGroupRatio() ?? 0, set: v => change(t => t.ChangeGroupRatio(v)) }),
		numberControl({ label: 'Fine steps', min: 0, max: 255, enabled: () => Boolean(current()), title: 'Steps of portamento effects between two notes', get: () => current()?.fineStepCount ?? 0, set: v => change(t => t.SetFineStepCount(Math.round(v))) }),
	];
	const kindText = h('p', { class: 'hint' }), usage = h('p', { class: 'hint' });
	const factor = h('input', { type: 'text', inputmode: 'decimal', 'aria-label': 'Factor for all ratios', placeholder: 'e.g. 1.5 or 3/2', onkeydown: (e: KeyboardEvent) => {
		if(e.key !== 'Enter') return;
		e.preventDefault();
		multiply();
	} });
	const multiply = (): void => {
		const ratio = parseRatio(factor.value);
		if(ratio === null) toast('Enter a factor, for example 1.5 or 3/2.', 'error');
		else change(t => t.Multiply(ratio));
	};
	const assign = button('', () => {
		const tuning = current(), ins = snd.Instruments[app.instrument];
		if(tuning && ins) attempt(() => assignTuning(doc, app.instrument, ins.pTuning === tuning ? null : tuning));
	});

	const body = h('tbody'), rows: { update: () => void }[] = [];
	let shown = '';
	const buildRows = (): void => {
		const tuning = current(), kind = tuning && tuningKind(tuning), size = tuning?.GetGroupSize() ?? 0;
		const { first, last } = kind === 'general' ? tuning!.GetNoteRange() : { first: 0, last: size - 1 }, key = `${kind} ${first} ${last}`;
		if(key === shown) return;
		shown = key;
		rows.length = 0;
		body.replaceChildren();
		for(let note = first; note <= last; note++) {
			const input = (label: string, set: (v: string) => void, props: Record<string, unknown> = {}): HTMLInputElement => {
				const el = h('input', { type: 'text', 'aria-label': `${label} of note ${note}`, autocomplete: 'off', spellcheck: 'false', onkeydown: commitOnEnter, onchange: () => {
					set(el.value.trim());
					row.update();
				}, ...props });
				return el;
			};
			const setRatio = (ratio: number | null): void => {
				if(ratio === null) toast('Enter a ratio, for example 1.5 or 3/2.', 'error');
				else change(t => t.SetRatio(note, ratio));
			};
			const isFixed = kind === 'geometric';
			const name = input('Name', v => { if(v !== current()!.GetNoteName(note, false)) change(t => t.SetNoteName(note, v)); }, { maxlength: MAX_TUNING_NOTE_NAME, class: 'note-name' });
			const ratio = input('Ratio', v => { if(v !== ratioText(note)) setRatio(parseRatio(v)); }, { inputmode: 'decimal', disabled: isFixed });
			const cents = input('Cents', v => {
				const value = Number(v.replace(',', '.'));
				if(v !== centsText(note)) setRatio(v && Number.isFinite(value) ? centsToRatio(value) : null);
			}, { inputmode: 'decimal', disabled: isFixed });
			const row = { update: () => {
				name.value = current()!.GetNoteName(note, false);
				ratio.value = ratioText(note);
				cents.value = centsText(note);
			} };
			rows.push(row);
			body.append(h('tr', {}, h('th', { scope: 'row' }, String(note)), h('td', {}, name), h('td', {}, ratio), h('td', {}, cents)));
		}
	};
	const ratioText = (note: number): string => String(Number(current()!.GetRatio(note).toFixed(6)));
	const centsText = (note: number): string => ratioToCents(current()!.GetRatio(note)).toFixed(2).replace(/^-0\.00$/, '0.00');
	const details = h('div', { class: 'tuning-details' }, kindText, ...controls.map(c => c.el),
		h('div', { class: 'prop' }, h('span', { class: 'label' }, 'Multiply ratios'), h('span', { class: 'macro-fixed' }, factor, button('Multiply', multiply))),
		h('div', { class: 'tuning-notes', tabindex: '-1' }, h('table', {}, h('thead', {}, h('tr', {}, ...['Note', 'Name', 'Ratio', 'Cents'].map(t => h('th', { scope: 'col' }, t)))), body)),
		usage, h('div', { class: 'row' }, assign));
	const empty = h('p', { class: 'empty' }, 'This song has no tunings. Create one, or import a file (.tun, .tc or .scl).');

	const update = (): void => {
		index = Math.max(0, Math.min(index, tunings().length - 1));
		const tuning = current();
		list.replaceChildren(...tunings().map(t => h('option', {}, t.name || 'Unnamed')));
		list.selectedIndex = tuning ? index : -1;
		remove.disabled = duplicate.disabled = !tuning;
		details.hidden = !tuning;
		empty.hidden = Boolean(tuning);
		if(!tuning) return;
		for(const control of controls) control.update();
		buildRows();
		for(const row of rows) row.update();
		kindText.textContent = `${TUNING_TYPES[tuningKind(tuning)]}. ${{ geometric: 'All intervals are the same.', groupGeometric: 'The ratios of the first group can be changed, and the others follow.', general: 'The ratio of every note can be changed.' }[tuningKind(tuning)]}`;
		const used = instrumentsWithTuning(doc, tuning), ins = snd.m_nInstruments ? snd.Instruments[app.instrument] : null;
		usage.textContent = used.length ? `Used by instrument${used.length === 1 ? '' : 's'} ${used.join(', ')}.` : 'No instrument uses this tuning.';
		assign.hidden = !ins;
		assign.textContent = ins?.pTuning === tuning ? `Do Not Use for Instrument ${app.instrument}` : `Use for Instrument ${app.instrument}`;
	};
	await songDialog(app, 'Tunings', [h('div', { class: 'tuning-dialog' }, h('div', { class: 'tuning-list' }, list, tools), details, empty)], update);
}

/** Reads a number or fraction such as `3/2`. */
function parseRatio(text: string): number | null {
	const match = /^\s*(\d*[.,]?\d+|\d+[.,]?)\s*(?:[/:]\s*(\d*[.,]?\d+|\d+[.,]?)\s*)?$/.exec(text);
	if(!match) return null;
	const ratio = Number(match[1].replace(',', '.')) / Number((match[2] ?? '1').replace(',', '.'));
	return Number.isFinite(ratio) && ratio > 0 ? ratio : null;
}
