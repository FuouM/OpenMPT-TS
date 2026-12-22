// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Lists of everything in the song (upstream: mptrack/View_tre.cpp).

import { affects, type App } from './app.ts';
import { attempt, h, type IconName, iconButton, type MenuItem, showMenu } from './dom.ts';

interface Entry { index: number; label: string; name: string; dim?: boolean }
interface Section {
	title: string;
	entries: () => Entry[];
	current: () => number;
	select: (index: number) => void;
	/** Opens the item in its editor. */
	open: (index: number) => void;
	menu: (index: number) => MenuItem[];
	actions: readonly { icon: IconName; label: string; run: () => void }[];
	/** Kinds of changed parts that affect the list */
	kinds: readonly string[];
}

export class Sidebar {
	readonly el = h('nav', { class: 'sidebar', 'aria-label': 'Song contents' });
	private readonly updates: (() => void)[] = [];

	constructor(app: App, instrumentFile: () => void, sampleFile: () => void) {
		const two = (n: number): string => String(n).padStart(2, '0');
		const run = (fn: () => unknown) => () => { attempt(fn); };
		const pageOf = { Samples: 'samples', Instruments: 'instruments' } as const;
		const sections: Section[] = [{
			title: 'Instruments', kinds: ['instrument', 'song'],
			entries: () => Array.from({ length: app.snd.m_nInstruments }, (_, i) => ({ index: i + 1, label: two(i + 1), name: app.text(app.snd.Instruments[i + 1]?.name ?? '') })),
			current: () => (app.snd.m_nInstruments ? app.instrument : 0),
			select: i => app.selectInstrument(i), open: () => app.show(pageOf.Instruments),
			menu: i => [
				{ label: 'Edit', run: () => { app.selectInstrument(i); app.show('instruments'); } },
				{ label: 'Duplicate', run: run(() => app.selectInstrument(app.doc.insertInstrument({ duplicate: i }))) },
				{ label: 'Remove', run: run(() => app.doc.removeInstrument(i)) },
				{ label: 'Remove with Samples', run: run(() => app.doc.removeInstrument(i, true)) },
			],
			actions: [{ icon: 'add', label: 'New instrument', run: run(() => app.selectInstrument(app.doc.insertInstrument())) }, { icon: 'open', label: 'Load instrument', run: instrumentFile }],
		}, {
			title: 'Samples', kinds: ['sample', 'song'],
			entries: () => Array.from({ length: app.snd.m_nSamples }, (_, i) => {
				const smp = app.snd.Samples[i + 1];
				return { index: i + 1, label: two(i + 1), name: app.text(smp.name), dim: !smp.nLength };
			}),
			current: () => app.sample, select: i => app.selectSample(i), open: () => app.show(pageOf.Samples),
			menu: i => [
				{ label: 'Edit', run: () => { app.selectSample(i); app.show('samples'); } },
				{ label: 'Duplicate', run: run(() => app.selectSample(app.doc.insertSample(i))) },
				{ label: 'Move Up', disabled: i === 1, run: run(() => { swap(i, i - 1); app.selectSample(i - 1); }) },
				{ label: 'Move Down', disabled: i === app.snd.m_nSamples, run: run(() => { swap(i, i + 1); app.selectSample(i + 1); }) },
				{ label: 'Remove', run: run(() => app.doc.removeSample(i)) },
			],
			actions: [{ icon: 'add', label: 'New sample', run: run(() => app.selectSample(app.doc.insertSample())) }, { icon: 'open', label: 'Load sample', run: sampleFile }],
		}, {
			title: 'Patterns', kinds: ['pattern', 'song'],
			entries: () => app.snd.Patterns.flatMap((pat, index) => (pat ? [{ index, label: String(index), name: app.text(pat.name) || `${pat.numRows} rows`, dim: !pat.name }] : [])),
			current: () => app.pattern, select: i => app.setPattern(i), open: () => app.show('pattern'),
			menu: i => [
				{ label: 'Edit', run: () => { app.setPattern(i); app.show('pattern'); } },
				{ label: 'Duplicate', run: run(() => app.setPattern(app.doc.duplicatePattern(i))) },
				{ label: 'Add to Order List', run: run(() => app.doc.insertOrders(app.order + 1, [i])) },
				{ label: 'Remove', run: run(() => app.doc.removePattern(i)) },
			],
			actions: [{ icon: 'add', label: 'New pattern', run: run(() => app.setPattern(app.doc.insertPattern(app.numRows || 64))) }],
		}, {
			title: 'Subsongs', kinds: ['orders', 'song'],
			entries: () => app.snd.Sequences.map((seq, index) => ({ index, label: String(index + 1), name: app.text(seq.name) || `${seq.length} order${seq.length === 1 ? '' : 's'}`, dim: !seq.name })),
			current: () => app.snd.currentSequence,
			select: i => {
				if(i === app.snd.currentSequence) return;
				app.playback.stop();
				app.doc.selectSequence(i);
				app.setOrder(0, 0);
			},
			open: () => app.show('general'),
			menu: i => [
				{ label: 'Duplicate', disabled: app.snd.Sequences.length >= app.doc.specs.sequencesMax, run: run(() => { app.doc.selectSequence(i); app.doc.addSequence(true); }) },
				{ label: 'Remove', disabled: app.snd.Sequences.length < 2, run: run(() => { app.playback.stop(); app.doc.removeSequence(i); app.setOrder(0, 0); }) },
			],
			actions: [{ icon: 'add', label: 'New subsong', run: run(() => { app.playback.stop(); app.doc.addSequence(); app.setOrder(0, 0); }) }],
		}];
		const swap = (a: number, b: number): void => {
			const order = Array.from({ length: app.snd.m_nSamples }, (_, i) => i + 1);
			[order[a - 1], order[b - 1]] = [order[b - 1], order[a - 1]];
			app.doc.rearrangeSamples(order);
		};
		for(const section of sections) this.addSection(app, section);
		const updateAll = (): void => { for(const update of this.updates) update(); };
		app.on('document', updateAll);
		app.on('change', parts => sections.forEach((s, i) => { if(affects(parts, ...s.kinds)) this.updates[i](); }));
		app.on('select', updateAll);
		app.on('cursor', () => { this.updates[2](); this.updates[3](); });
	}

	private addSection(app: App, section: Section): void {
		const list = h('div', { role: 'listbox', class: 'side-list', tabindex: '0', 'aria-label': section.title }), count = h('small');
		const el = h('details', { open: true, class: `side-section ${section.title.toLowerCase()}` },
			h('summary', {}, section.title, count, h('span', { class: 'side-actions' }, ...section.actions.map(a => iconButton(a.icon, a.label, e => {
				e.preventDefault();
				a.run();
			})))), list);
		this.el.append(el);
		let shown = '', items: Entry[] = [];
		const at = (target: EventTarget | null): Entry | undefined => items[[...list.children].indexOf((target as HTMLElement).closest('[role=option]')!)];
		const update = (): void => {
			items = section.entries();
			const key = JSON.stringify(items), current = section.current();
			if(key !== shown) {
				shown = key;
				count.textContent = String(items.length);
				list.replaceChildren(...items.map(e => h('div', { role: 'option', id: `${section.title}-${e.index}`, class: e.dim ? 'dim' : '' }, h('b', {}, e.label), h('span', {}, e.name))));
			}
			const old = list.querySelector('[aria-selected=true]'), selected = list.children[items.findIndex(e => e.index === current)] as HTMLElement | undefined;
			if(old === selected) return;
			old?.setAttribute('aria-selected', 'false');
			selected?.setAttribute('aria-selected', 'true');
			if(!selected) return;
			list.setAttribute('aria-activedescendant', selected.id);
			if(selected.offsetTop < list.scrollTop) list.scrollTop = selected.offsetTop;
			else if(selected.offsetTop + selected.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = selected.offsetTop + selected.offsetHeight - list.clientHeight;
		};
		this.updates.push(update);
		list.addEventListener('click', e => {
			const item = at(e.target);
			if(!item) return;
			attempt(() => section.select(item.index));
			// The other lists of samples and instruments are a selection for the editor that is open.
			if((app.page === 'samples' && section.title === 'Instruments') || (app.page === 'instruments' && section.title === 'Samples')) section.open(item.index);
		});
		list.addEventListener('dblclick', e => { if(at(e.target)) section.open(at(e.target)!.index); });
		list.addEventListener('contextmenu', e => {
			e.preventDefault();
			const item = at(e.target) ?? items.find(i => i.index === section.current());
			if(!item) return;
			const rect = list.getBoundingClientRect();
			showMenu(section.menu(item.index), e.button === 2 ? { x: e.clientX, y: e.clientY } : { x: rect.left + 20, y: rect.top + 20 });
		});
		list.addEventListener('keydown', e => {
			const index = items.findIndex(i => i.index === section.current());
			const move = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: items.length - 1 }[e.key];
			if(move === undefined && e.key !== 'Enter') return;
			e.preventDefault();
			e.stopPropagation();
			if(e.key === 'Enter') section.open(section.current());
			else if(items[move!]) attempt(() => section.select(items[move!].index));
		});
	}
}
