// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Order list editor, based on mptrack/Ctrl_seq.cpp.

import * as D from '../src/defs.ts';
import { clipboard, SongDocument } from '../src/editor/index.ts';
import type { App } from './app.ts';
import { attempt, h, type MenuItem, showMenu } from './dom.ts';

const patternText = (pat: number): string => (pat === D.PATTERNINDEX_INVALID ? '---' : pat === D.PATTERNINDEX_SKIP ? '+++' : String(pat));

export class OrderList {
	readonly el: HTMLElement;
	private readonly app: App;
	private readonly list = h('div', { class: 'order-items', role: 'listbox', tabindex: '0', 'aria-label': 'Order list', 'aria-multiselectable': 'true', title: 'Order list: type pattern numbers, + and - change them, Insert and Delete add and remove items' });
	/** Other end of the selection */
	private anchor: number | null = null;
	private playing = -1;

	constructor(app: App) {
		this.app = app;
		this.el = h('div', { class: 'order-list' }, this.list);
		this.list.addEventListener('keydown', e => this.keyDown(e));
		this.list.addEventListener('pointerdown', e => {
			const index = this.indexOf(e.target);
			if(index < 0) return;
			if(e.button === 0) this.go(index, e.shiftKey);
			else if(index < this.selection[0] || index > this.selection[1]) this.go(index, false);
		});
		this.list.addEventListener('contextmenu', e => {
			e.preventDefault();
			const rect = this.list.getBoundingClientRect();
			showMenu(this.menu(), e.button === 2 ? { x: e.clientX, y: e.clientY } : { x: rect.left, y: rect.bottom });
		});
		// Items can be moved by dragging them.
		this.list.addEventListener('dragstart', e => {
			const index = this.indexOf(e.target);
			if(index >= 0) e.dataTransfer!.setData('text/x-order', String(index));
		});
		this.list.addEventListener('dragover', e => { if(e.dataTransfer!.types.includes('text/x-order')) e.preventDefault(); });
		this.list.addEventListener('drop', e => {
			const from = e.dataTransfer!.getData('text/x-order'), to = this.indexOf(e.target);
			if(from === '' || to < 0) return;
			e.preventDefault();
			e.stopPropagation();
			attempt(() => app.doc.moveOrder(Number(from), to > Number(from) && !e.ctrlKey ? to + 1 : to, { copy: e.ctrlKey }));
			this.go(to, false);
		});
		this.list.addEventListener('wheel', e => {
			if(e.deltaX || e.shiftKey) return;
			e.preventDefault();
			this.list.scrollLeft += e.deltaY;
		}, { passive: false });
	}

	private indexOf(target: EventTarget | null): number {
		const item = (target as HTMLElement).closest?.('[role=option]');
		return item ? [...this.list.children].indexOf(item) : -1;
	}
	private go(index: number, extend: boolean): void {
		const { app } = this, length = app.doc.order.length;
		this.anchor = extend ? this.anchor ?? app.order : null;
		// The position behind the last item is for adding new ones.
		app.order = Math.min(index, length);
		app.setOrder(Math.min(index, Math.max(0, length - 1)));
		if(app.playback.mode === 'song' && !extend && app.settings.follow && app.snd.isPattern(app.doc.order.at(app.order))) app.play('song', 'order');
	}
	private get selection(): [first: number, last: number] {
		const { order } = this.app, anchor = this.anchor ?? order;
		return [Math.min(order, anchor), Math.max(order, anchor)];
	}

	render(): void {
		const { app, list } = this, { orders } = app.doc.order, [first, last] = this.selection, names = app.doc.specs.hasPatternNames;
		while(list.childElementCount > orders.length) list.lastElementChild!.remove();
		orders.forEach((pat, i) => {
			let el = list.children[i] as HTMLElement | undefined;
			if(!el) {
				el = h('div', { role: 'option', class: 'order', draggable: true }, h('small'), h('span'));
				list.append(el);
			}
			const name = names ? app.text(app.snd.Patterns[pat]?.name ?? '') : '';
			el.id = `order-${i}`;
			el.firstElementChild!.textContent = String(i);
			el.lastElementChild!.textContent = patternText(pat);
			el.title = name;
			el.setAttribute('aria-selected', String(i >= first && i <= last));
			el.classList.toggle('current', i === app.order);
			el.classList.toggle('missing', pat < D.PATTERNINDEX_SKIP && !app.snd.isPattern(pat));
			el.classList.toggle('playing', i === this.playing);
			el.classList.toggle('restart', i === app.doc.order.restartPos && i > 0);
		});
		list.setAttribute('aria-activedescendant', `order-${app.order}`);
		this.scrollTo(app.order);
	}
	private scrollTo(index: number): void {
		const el = this.list.children[index] as HTMLElement | undefined, { list } = this;
		if(!el) return;
		if(el.offsetLeft < list.scrollLeft) list.scrollLeft = el.offsetLeft - el.offsetWidth;
		else if(el.offsetLeft + el.offsetWidth > list.scrollLeft + list.clientWidth) list.scrollLeft = el.offsetLeft + 2 * el.offsetWidth - list.clientWidth;
	}
	setPlaying(order: number): void {
		if(order === this.playing) return;
		this.list.children[this.playing]?.classList.remove('playing');
		this.playing = order;
		this.list.children[order]?.classList.add('playing');
	}

	// ---------------------------------------------------------------- Editing

	insert(): void {
		const { app } = this, { doc } = app, pat = doc.order.at(app.order);
		doc.insertOrders(Math.min(app.order + 1, doc.order.length), [app.snd.isPattern(pat) || pat === D.PATTERNINDEX_SKIP ? pat : app.pattern]);
		this.go(Math.min(app.order + 1, doc.order.length - 1), false);
	}
	insertSeparator(pat: number): void { this.app.doc.insertOrders(this.app.order + 1, [pat]); }
	insertNewPattern(): void {
		const { app } = this, pattern = app.doc.insertPattern(app.currentPattern?.numRows ?? 64, Math.min(app.order + 1, app.doc.order.length));
		app.setOrder(app.doc.order.orders.indexOf(pattern, app.order), 0);
	}
	duplicate(): void {
		const { app } = this, [first, last] = this.selection;
		app.doc.duplicateOrders(first, last);
		this.go(last + 1, false);
	}
	remove(): void {
		const [first, last] = this.selection;
		if(!this.app.doc.order.length) return;
		this.app.doc.removeOrders(first, last);
		this.go(first, false);
	}
	private changePattern(key: number | '+' | '-'): void {
		const { app } = this, pat = app.doc.order.at(app.order);
		app.doc.setOrder(app.order, SongDocument.enterOrderKey(app.snd, pat, key));
		app.setOrder(app.order);
	}
	copy(onlyOrders = false): string { return clipboard.copyOrders(this.app.snd, ...this.selection, onlyOrders); }

	menu(): MenuItem[] {
		const { app } = this, { doc } = app, [first, last] = this.selection, run = (fn: () => void) => () => { attempt(fn); };
		return [
			{ label: 'Insert Order', hint: 'Ins', run: run(() => this.insert()) },
			{ label: 'New Pattern', hint: 'N', run: run(() => this.insertNewPattern()) },
			{ label: first === last ? 'Duplicate Pattern' : 'Duplicate Patterns', hint: 'D', run: run(() => this.duplicate()) },
			{ label: 'Make Pattern Unique', run: run(() => { doc.makeUnique(app.order); app.setOrder(app.order); }) },
			{ label: 'Merge Patterns', disabled: first === last, run: run(() => { doc.mergePatterns(first, last); this.go(first, false); }) },
			{ label: 'Remove Order', hint: 'Del', run: run(() => this.remove()) },
			'-',
			{ label: 'Insert Separator (+++)', disabled: !doc.specs.hasIgnoreIndex, run: run(() => this.insertSeparator(D.PATTERNINDEX_SKIP)) },
			{ label: 'Insert Stop (---)', disabled: !doc.specs.hasStopIndex, run: run(() => this.insertSeparator(D.PATTERNINDEX_INVALID)) },
			{ label: 'Set as Restart Position', disabled: !doc.specs.hasRestartPos, checked: doc.order.restartPos === app.order, run: run(() => doc.setSequenceProperties({ restartPos: app.order })) },
			'-',
			{ label: 'Copy Patterns', hint: 'Ctrl+C', run: () => { void app.copyText(this.copy()); } },
			{ label: 'Copy Orders Only', run: () => { void app.copyText(this.copy(true)); } },
			{ label: 'Paste', hint: 'Ctrl+V', run: () => { void app.readText().then(text => attempt(() => app.paste(text))); } },
		];
	}

	private keyDown(e: KeyboardEvent): void {
		const { app } = this, length = app.doc.order.length, isCtrl = e.ctrlKey || e.metaKey;
		if(e.altKey || (isCtrl && !['c', 'x', 'v'].includes(e.key.toLowerCase()))) return;
		// Handled by the clipboard events
		if(isCtrl) return;
		const page = Math.max(1, Math.floor(this.list.clientWidth / 40));
		const actions: Record<string, () => void> = {
			ArrowLeft: () => this.go(Math.max(0, app.order - 1), e.shiftKey), ArrowRight: () => this.go(Math.min(length - 1, app.order + 1), e.shiftKey),
			ArrowUp: () => this.go(Math.max(0, app.order - 1), e.shiftKey), ArrowDown: () => this.go(Math.min(length - 1, app.order + 1), e.shiftKey),
			Home: () => this.go(0, e.shiftKey), End: () => this.go(length - 1, e.shiftKey),
			PageUp: () => this.go(Math.max(0, app.order - page), e.shiftKey), PageDown: () => this.go(Math.min(length - 1, app.order + page), e.shiftKey),
			Insert: () => this.insert(), Delete: () => this.remove(), Backspace: () => this.remove(),
			'+': () => this.changePattern('+'), '=': () => this.changePattern('+'), '-': () => this.changePattern('-'),
			n: () => this.insertNewPattern(), d: () => this.duplicate(),
		};
		const action = /^\d$/.test(e.key) ? () => this.changePattern(Number(e.key)) : actions[e.key];
		if(!action) return;
		e.preventDefault();
		e.stopPropagation();
		attempt(action);
	}
	get hasFocus(): boolean { return this.list.contains(document.activeElement); }
	focus(): void { this.list.focus(); }
}
