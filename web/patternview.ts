// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Display of a pattern and selection with the mouse. The canvas only covers the visible area; scrolling is left to the browser.

import * as D from '../src/defs.ts';
import { formatCell, isEmptyCell, isPcEvent, pattern as ops } from '../src/editor/index.ts';
import { ModCommand, type Pattern } from '../src/modcommand.ts';
import { clamp } from '../src/util.ts';
import type { App } from './app.ts';
import type { PlayPosition } from './audio.ts';
import { colorToCss, attempt, fitCanvas, h } from './dom.ts';
import { effectType, volumeType } from './effecttype.ts';

const { Column } = ops;
type Column = ops.Column;

/** Position of each column in characters */
interface Metrics { x: readonly number[]; widths: readonly number[]; total: number }
const WITH_VOLUME: Metrics = { x: [0.5, 4, 6.5, 10, 11], widths: [3, 2, 3, 1, 2], total: 14 };
const WITHOUT_VOLUME: Metrics = { x: [0.5, 4, 6.5, 6.5, 7.5], widths: [3, 2, 0, 1, 2], total: 10.5 };

const COLOR_NAMES = [
	'bg', 'beat', 'measure', 'text', 'dim', 'note', 'instr', 'volume', 'panning', 'pitch', 'global', 'normal', 'special', 'selection', 'cursor', 'cursor-text',
	'cursor-row', 'cursor-row-record', 'play-row', 'line', 'gutter', 'vu',
] as const;
type Colors = Record<typeof COLOR_NAMES[number], string>;

export interface PatternViewEvents {
	/** Opens the menu for the selection */
	onMenu: (at: { x: number; y: number }) => void;
	onChannelMenu: (channel: number, at: { x: number; y: number } | HTMLElement) => void;
	onDoubleClick: () => void;
}

export class PatternView {
	readonly el: HTMLElement;
	/** Element that receives the keyboard input */
	readonly scroller: HTMLElement;
	private readonly app: App;
	private readonly events: PatternViewEvents;
	private readonly canvas = h('canvas', { 'aria-hidden': 'true' });
	private readonly inner = h('div', { class: 'pattern-inner' }, this.canvas);
	private readonly headers = h('div', { class: 'channel-headers' });
	private readonly headerClip = h('div', { class: 'channel-header-clip' }, this.headers);
	private readonly meters = h('canvas', { class: 'channel-meters', 'aria-hidden': 'true' });

	private colors!: Colors;
	private font = '';
	private charWidth = 8;
	private rowHeight = 17;
	private columns = WITH_VOLUME;
	private gutter = 40;
	private width = 0;
	private height = 0;
	private pad = 0;
	private frame = 0;
	private playing: PlayPosition | null = null;
	/** Target of a selection that is being dragged */
	private drop: { row: number; channel: number } | null = null;
	private vu = new Float32Array(0);

	constructor(app: App, events: PatternViewEvents) {
		this.app = app;
		this.events = events;
		this.scroller = h('div', {
			class: 'pattern-scroll', tabindex: '0', role: 'application', 'aria-label': 'Pattern editor', 'aria-describedby': 'cell-info',
			onscroll: () => {
				this.headers.style.transform = `translateX(${-this.scroller.scrollLeft}px)`;
				this.invalidate();
			},
			onfocus: () => this.invalidate(), onblur: () => this.invalidate(),
		}, this.inner);
		this.el = h('div', { class: 'pattern-view' }, h('div', { class: 'channel-header-row' }, this.headerClip, this.meters), this.scroller);
		new ResizeObserver(() => this.layout()).observe(this.scroller);
		this.scroller.addEventListener('pointerdown', e => this.pointerDown(e));
		this.scroller.addEventListener('click', e => {
			// Touch input scrolls and only sets the cursor when it did not move.
			if((e as PointerEvent).pointerType === 'touch') this.setCursorAt(e, false);
		});
		this.scroller.addEventListener('dblclick', e => {
			if(e.clientY > this.scroller.getBoundingClientRect().top) events.onDoubleClick();
		});
		this.scroller.addEventListener('contextmenu', e => {
			e.preventDefault();
			// The menu key
			if(e.button !== 2 && !(e as PointerEvent).pointerType) {
				const rect = this.scroller.getBoundingClientRect(), { row, channel } = app.cursor;
				events.onMenu({ x: rect.left + this.channelX(channel), y: rect.top + this.rowY(row + 1) });
				return;
			}
			const pos = this.hit(e);
			if(pos && !(app.anchor && ops.isSelected(app.selection, pos))) app.setCursor(pos);
			events.onMenu({ x: e.clientX, y: e.clientY });
		});
		this.scroller.addEventListener('wheel', e => {
			if(!e.ctrlKey) return;
			e.preventDefault();
			app.set({ fontSize: clamp(app.settings.fontSize - Math.sign(e.deltaY), 9, 24) });
		}, { passive: false });
		this.updateStyle();
	}

	// ---------------------------------------------------------------- Layout

	/** Reads the colours and font size again. */
	updateStyle(): void {
		const style = getComputedStyle(document.documentElement);
		this.colors = Object.fromEntries(COLOR_NAMES.map(name => [name, style.getPropertyValue(`--pat-${name}`).trim()])) as Colors;
		const size = this.app.settings.fontSize;
		this.font = `${size}px ${style.getPropertyValue('--mono')}`;
		const g = this.canvas.getContext('2d')!;
		g.font = this.font;
		this.charWidth = g.measureText('0').width;
		this.rowHeight = Math.round(size * 1.3);
		this.gutter = Math.ceil(this.charWidth * 4.5);
		this.layout();
	}
	private get channelWidth(): number { return Math.round(this.columns.total * this.charWidth); }
	private get numChannels(): number { return this.app.snd.GetNumChannels(); }
	/** Position relative to the visible area */
	private channelX(channel: number): number { return this.gutter + channel * this.channelWidth - this.scroller.scrollLeft; }
	private rowY(row: number): number { return this.pad + row * this.rowHeight - this.scroller.scrollTop; }

	layout(): void {
		const { app, scroller } = this;
		if(!app.doc) return;
		this.columns = /[a-z]/.test(app.doc.specs.volcommands) ? WITH_VOLUME : WITHOUT_VOLUME;
		this.width = scroller.clientWidth;
		this.height = scroller.clientHeight;
		if(!this.width || !this.height) return;
		const row = this.centerRow;
		this.pad = Math.floor((this.height - this.rowHeight) / 2);
		const numRows = app.currentPattern?.numRows ?? 0;
		this.inner.style.width = `${Math.max(this.width, this.gutter + this.numChannels * this.channelWidth + 1)}px`;
		this.inner.style.height = `${this.pad * 2 + numRows * this.rowHeight}px`;
		if(row >= 0) scroller.scrollTop = Math.min(row, numRows - 1) * this.rowHeight;
		fitCanvas(this.canvas, this.width, this.height);
		this.buildHeaders();
		this.invalidate();
	}
	/** Row in the middle of the view */
	private get centerRow(): number { return Math.round(this.scroller.scrollTop / this.rowHeight); }

	private buildHeaders(): void {
		const { app, headers, events } = this, { snd } = app, width = this.channelWidth;
		this.headerClip.style.left = `${this.gutter}px`;
		headers.style.width = `${snd.GetNumChannels() * width}px`;
		while(headers.childElementCount > snd.GetNumChannels()) headers.lastElementChild!.remove();
		for(let chn = 0; chn < snd.GetNumChannels(); chn++) {
			let el = headers.children[chn] as HTMLButtonElement | undefined;
			if(!el) {
				el = h('button', {
					type: 'button', class: 'channel', tabindex: '-1',
					onclick: (e: MouseEvent) => {
						if(e.ctrlKey || e.metaKey) app.doc.soloChannel(chn);
						else app.doc.muteChannel(chn, !app.doc.isChannelMuted(chn));
					},
					oncontextmenu: (e: MouseEvent) => {
						e.preventDefault();
						events.onChannelMenu(chn, e.button === 2 ? { x: e.clientX, y: e.clientY } : e.currentTarget as HTMLElement);
					},
				}, h('b', {}, String(chn + 1)), h('span'));
				headers.append(el);
			}
			const name = app.text(snd.ChnSettings[chn].szName), muted = app.doc.isChannelMuted(chn);
			const { color } = snd.ChnSettings[chn];
			el.style.width = `${width}px`;
			el.style.setProperty('--channel-color', color === undefined ? '' : colorToCss(color));
			el.classList.toggle('colored', color !== undefined);
			el.lastElementChild!.textContent = name;
			el.setAttribute('aria-pressed', String(!muted));
			el.setAttribute('aria-label', `Channel ${chn + 1}${name ? `, ${name}` : ''}`);
			el.title = `Channel ${chn + 1}${name ? `: ${name}` : ''}${muted ? ' (muted)' : ''}\nClick: mute, Ctrl + click: solo, right click: menu`;
		}
	}
	focusHeader(channel: number): void { (this.headers.children[channel] as HTMLElement | undefined)?.focus(); }

	/** Scrolls so that the cursor is visible. With `center`, its row is in the middle. */
	showCursor(center = true): void {
		const { scroller, app } = this, { row, channel } = app.cursor;
		if(center) scroller.scrollTop = row * this.rowHeight;
		else if(this.rowY(row) < 0) scroller.scrollTop += this.rowY(row);
		else if(this.rowY(row + 1) > this.height) scroller.scrollTop += this.rowY(row + 1) - this.height;
		const left = channel * this.channelWidth, visible = this.width - this.gutter;
		if(left < scroller.scrollLeft) scroller.scrollLeft = left;
		else if(left + this.channelWidth > scroller.scrollLeft + visible) scroller.scrollLeft = Math.min(left, left + this.channelWidth - visible);
		this.invalidate();
	}
	/** Number of rows that fit into the view */
	get visibleRows(): number { return Math.floor(this.height / this.rowHeight); }

	// ---------------------------------------------------------------- Playback

	/** Shows the row that is played. */
	setPlaying(pos: PlayPosition | null, follow: boolean): void {
		const { playing } = this;
		this.playing = pos;
		if(pos && follow && pos.pattern === this.app.pattern) this.scroller.scrollTop = pos.row * this.rowHeight;
		if(playing?.row !== pos?.row || playing?.pattern !== pos?.pattern) this.invalidate();
		this.drawMeters();
	}
	private drawMeters(): void {
		const { playing } = this, count = this.numChannels, height = 4;
		if(this.vu.length !== count) this.vu = new Float32Array(count);
		if(!this.width) return;
		let isSilent = true;
		for(let i = 0; i < count; i++) {
			const now = playing ? Math.max(playing.vu[i * 2] ?? 0, playing.vu[i * 2 + 1] ?? 0) / 128 : 0;
			const v = this.vu[i] = Math.max(Math.min(now, 1), this.vu[i] * 0.88 - 0.004, 0);
			if(v > 0) isSilent = false;
		}
		if(isSilent && this.meters.dataset.silent) return;
		if(isSilent) this.meters.dataset.silent = '1';
		else delete this.meters.dataset.silent;
		const g = fitCanvas(this.meters, this.width, height), w = this.channelWidth;
		g.clearRect(0, 0, this.width, height);
		g.save();
		g.beginPath();
		g.rect(this.gutter, 0, this.width - this.gutter, height);
		g.clip();
		g.fillStyle = this.colors.vu;
		for(let i = 0; i < count; i++) if(this.vu[i] > 0) g.fillRect(this.channelX(i) + 4, 1, (w - 9) * this.vu[i], height - 1);
		g.restore();
	}

	// ---------------------------------------------------------------- Drawing

	invalidate(): void {
		if(this.frame) return;
		this.frame = requestAnimationFrame(() => {
			this.frame = 0;
			this.draw();
		});
	}

	/** Patterns before and after the current one in the order list */
	private neighbour(direction: 1 | -1): Pattern | null {
		const { snd, order, pattern } = this.app;
		if(snd.Order.at(order) !== pattern) return null;
		let ord = order + direction;
		while(snd.Order.at(ord) === D.PATTERNINDEX_SKIP && ord > 0) ord += direction;
		return ord < 0 ? null : snd.Patterns[snd.Order.at(ord)] ?? null;
	}

	private draw(): void {
		const { app, colors, width, height, rowHeight, scroller } = this;
		if(!app.doc || !width || !height) return;
		const g = fitCanvas(this.canvas, width, height), pattern = app.currentPattern;
		g.fillStyle = colors.bg;
		g.fillRect(0, 0, width, height);
		if(!pattern) return;
		g.font = this.font;
		g.textBaseline = 'middle';

		const first = Math.floor((scroller.scrollTop - this.pad) / rowHeight), last = Math.ceil((scroller.scrollTop - this.pad + height) / rowHeight);
		const firstChannel = Math.floor(scroller.scrollLeft / this.channelWidth);
		const lastChannel = Math.min(this.numChannels - 1, Math.floor((scroller.scrollLeft + width - this.gutter) / this.channelWidth));
		const right = Math.min(width, this.channelX(this.numChannels));
		const before = first < 0 ? this.neighbour(-1) : null, after = last > pattern.numRows ? this.neighbour(1) : null;
		const isCursorVisible = !this.playing || this.playing.mode === 'stopped' || !app.settings.follow || this.playing.pattern === app.pattern;
		const selection = app.anchor ? app.selection : null;

		for(let row = first; row <= last; row++) {
			let pat: Pattern = pattern, r = row;
			if(row < 0) {
				if(!before) continue;
				[pat, r] = [before, before.numRows + row];
				if(r < 0) continue;
			} else if(row >= pattern.numRows) {
				if(!after) continue;
				[pat, r] = [after, row - pattern.numRows];
				if(r >= after.numRows) continue;
			}
			const isOther = pat !== pattern || row !== r, y = this.rowY(row);
			g.globalAlpha = isOther ? 0.35 : 1;
			const beat = pat.rowsPerBeat || app.snd.m_nDefaultRowsPerBeat, measure = pat.rowsPerMeasure || app.snd.m_nDefaultRowsPerMeasure;
			const background = r % measure === 0 ? colors.measure : r % beat === 0 ? colors.beat : null;
			if(background) {
				g.fillStyle = background;
				g.fillRect(0, y, right, rowHeight);
			}
			if(!isOther) {
				if(this.playing && this.playing.mode !== 'stopped' && this.playing.pattern === app.pattern && this.playing.row === row) {
					g.fillStyle = colors['play-row'];
					g.fillRect(0, y, right, rowHeight);
				}
				if(row === app.cursor.row && isCursorVisible) {
					g.fillStyle = app.settings.record ? colors['cursor-row-record'] : colors['cursor-row'];
					g.fillRect(0, y, right, rowHeight);
				}
			}
			for(let chn = firstChannel; chn <= lastChannel; chn++) {
				this.drawCell(g, pat, r, chn, y, isOther ? null : selection, !isOther && isCursorVisible && row === app.cursor.row && chn === app.cursor.channel);
			}
			// Row numbers
			g.globalAlpha = 1;
			g.fillStyle = colors.gutter;
			g.fillRect(0, y, this.gutter - 1, rowHeight);
			g.globalAlpha = isOther ? 0.35 : 1;
			g.fillStyle = r % beat === 0 ? colors.text : colors.dim;
			g.textAlign = 'right';
			g.fillText(String(r), this.gutter - this.charWidth * 0.7, y + rowHeight / 2 + 0.5);
			g.textAlign = 'left';
		}
		g.globalAlpha = 1;
		// Lines between the channels
		const top = Math.max(0, this.rowY(before ? -before.numRows : 0)), bottom = Math.min(height, this.rowY(pattern.numRows + (after?.numRows ?? 0)));
		g.fillStyle = colors.line;
		for(let chn = firstChannel; chn <= lastChannel + 1; chn++) if(this.channelX(chn) >= this.gutter) g.fillRect(this.channelX(chn) - 1, top, 1, bottom - top);
		for(const row of [0, pattern.numRows]) g.fillRect(0, this.rowY(row) - 1, right, 1);
		if(this.drop) this.drawDrop(g);
	}

	private readonly cell = new ModCommand();
	private drawCell(g: CanvasRenderingContext2D, pat: Pattern, row: number, chn: number, y: number, selection: ops.Selection | null, hasCursor: boolean): void {
		const { app, colors, charWidth, rowHeight, columns } = this, { settings, snd } = app;
		if(chn >= pat.numChannels) return;
		const m = pat.get(row, chn, this.cell), left = this.channelX(chn), middle = y + rowHeight / 2 + 0.5;
		const isMuted = app.doc.isChannelMuted(chn), alpha = g.globalAlpha;
		if(selection && row >= selection.firstRow && row <= selection.lastRow) {
			g.fillStyle = colors.selection;
			let from = -1, to = -1;
			for(let c = 0; c < 5; c++) {
				if(!ops.hasColumn(selection, chn, c) || !columns.widths[c]) continue;
				if(from < 0) from = c;
				to = c;
			}
			if(from >= 0) {
				const x1 = from === 0 ? 0 : columns.x[from] * charWidth - 1, x2 = to === 4 ? this.channelWidth - 1 : (columns.x[to] + columns.widths[to]) * charWidth + 1;
				g.fillRect(left + x1, y, x2 - x1, rowHeight);
			}
		}
		if(hasCursor) {
			const c = app.cursor.column;
			g.fillStyle = colors.cursor;
			g.globalAlpha = document.activeElement === this.scroller ? 1 : 0.55;
			g.fillRect(left + columns.x[c] * charWidth - 1, y, columns.widths[c] * charWidth + 2, rowHeight);
			g.globalAlpha = alpha;
		} else if(isEmptyCell(m) && !m.param) {
			// Most cells are empty.
			g.fillStyle = colors.dim;
			if(isMuted) g.globalAlpha = alpha * 0.5;
			for(let c = 0; c < 5; c++) if(columns.widths[c]) g.fillText('···'.slice(0, columns.widths[c]), left + columns.x[c] * charWidth, middle);
			g.globalAlpha = alpha;
			return;
		}
		if(isMuted) g.globalAlpha = alpha * 0.45;
		const defaultVolume = settings.defaultVolume && !m.volcmd && m.isNote() && m.instr ? ops.defaultVolume(snd, m) : null;
		const text = formatCell(app.doc.specs, m, { noteNames: settings.noteNames, hexVolume: settings.hexVolume, defaultVolume });
		const isPc = isPcEvent(m), effect = isPc ? 'global' : effectType(m.command, m.param);
		const show = (column: Column, s: string, color: string, isSet: boolean): void => {
			if(!columns.widths[column]) return;
			g.fillStyle = hasCursor && app.cursor.column === column ? colors['cursor-text'] : isSet ? color : colors.dim;
			g.fillText(s.replace(/\./g, '·'), left + columns.x[column] * charWidth, middle);
		};
		show(Column.Note, text.note, m.isNote() ? colors.note : isPc ? colors.global : colors.special, m.note !== 0);
		show(Column.Instrument, text.instr, colors.instr, m.instr !== 0);
		show(Column.Volume, text.volume, isPc ? colors.global : defaultVolume !== null ? colors.dim : colors[volumeType(m.volcmd)], m.volcmd !== 0 || isPc);
		show(Column.Effect, text.effect, colors[effect], m.command !== 0 || isPc);
		show(Column.Param, text.param, colors[effect], m.command !== 0 || m.param !== 0 || isPc);
		g.globalAlpha = alpha;
	}

	private drawDrop(g: CanvasRenderingContext2D): void {
		const sel = this.app.selection, { row, channel } = this.drop!;
		g.strokeStyle = this.colors.cursor;
		g.lineWidth = 2;
		g.setLineDash([5, 4]);
		g.strokeRect(this.channelX(channel) + 1, this.rowY(row) + 1, (sel.lastChannel - sel.firstChannel + 1) * this.channelWidth - 3, (sel.lastRow - sel.firstRow + 1) * this.rowHeight - 2);
		g.setLineDash([]);
	}

	// ---------------------------------------------------------------- Mouse

	private rowAt(clientY: number): number {
		return Math.floor((clientY - this.scroller.getBoundingClientRect().top + this.scroller.scrollTop - this.pad) / this.rowHeight);
	}
	/** Position under the mouse, limited to the pattern */
	private hit(e: MouseEvent, limit = false): ops.PatternPosition | null {
		const rect = this.scroller.getBoundingClientRect(), numRows = this.app.currentPattern?.numRows ?? 0;
		let row = this.rowAt(e.clientY), x = e.clientX - rect.left - this.gutter + this.scroller.scrollLeft;
		if(!numRows) return null;
		if(limit) {
			row = clamp(row, 0, numRows - 1);
			x = clamp(x, 0, this.numChannels * this.channelWidth - 1);
		} else if(row < 0 || row >= numRows || e.clientX - rect.left < this.gutter || x >= this.numChannels * this.channelWidth) {
			return null;
		}
		const channel = Math.floor(x / this.channelWidth), char = (x - channel * this.channelWidth) / this.charWidth;
		let column: Column = Column.Note;
		for(let c = 1; c < 5; c++) if(this.columns.widths[c] && char >= this.columns.x[c] - 0.3) column = c as Column;
		return { row, channel, column };
	}
	private setCursorAt(e: MouseEvent, extend: boolean): void {
		const pos = this.hit(e);
		if(pos) this.app.setCursor(pos, extend);
	}

	private pointerDown(e: PointerEvent): void {
		const { app, scroller } = this, rect = scroller.getBoundingClientRect();
		// Not on the scroll bars
		if(e.button !== 0 || e.pointerType === 'touch' || e.clientX >= rect.left + scroller.clientWidth || e.clientY >= rect.top + scroller.clientHeight) return;
		e.preventDefault();
		scroller.focus({ preventScroll: true });
		const start = this.hit(e), isRowNumber = e.clientX - rect.left < this.gutter;
		if(!start && !isRowNumber) {
			this.clickNeighbour(this.rowAt(e.clientY));
			return;
		}
		const canMove = start !== null && !e.shiftKey && app.hasSelection && ops.isSelected(app.selection, start);
		const selectRows = (from: number, to: number): void => {
			const last = app.numRows - 1;
			app.select({ ...ops.selectChannels(app.currentPattern!), firstRow: clamp(Math.min(from, to), 0, last), lastRow: clamp(Math.max(from, to), 0, last) });
		};
		const firstRow = this.rowAt(e.clientY);
		if(isRowNumber) selectRows(firstRow, firstRow);
		else if(!canMove) app.setCursor(start!, e.shiftKey);
		const { firstRow: selRow, firstChannel: selChannel } = app.selection;

		let scrollTimer = 0, latest = e;
		const update = (): void => {
			const pos = this.hit(latest, true)!;
			if(canMove) {
				const target = { row: selRow + pos.row - start!.row, channel: selChannel + pos.channel - start!.channel };
				if(this.drop || pos.row !== start!.row || pos.channel !== start!.channel) this.drop = target;
				this.invalidate();
			} else if(isRowNumber) {
				selectRows(firstRow, pos.row);
			} else if(pos.row !== app.cursor.row || pos.channel !== app.cursor.channel || pos.column !== app.cursor.column) {
				app.setCursor(pos, true);
			}
		};
		const move = (ev: PointerEvent): void => {
			latest = ev;
			update();
			clearInterval(scrollTimer);
			const r = scroller.getBoundingClientRect(), dy = ev.clientY < r.top + 20 ? -1 : ev.clientY > r.top + this.height - 20 ? 1 : 0;
			const dx = ev.clientX < r.left + this.gutter ? -1 : ev.clientX > r.left + this.width - 10 ? 1 : 0;
			if(!dx && !dy) return;
			scrollTimer = window.setInterval(() => {
				scroller.scrollBy(dx * this.charWidth * 3, dy * this.rowHeight);
				update();
			}, 40);
		};
		const up = (ev: PointerEvent): void => {
			clearInterval(scrollTimer);
			scroller.removeEventListener('pointermove', move);
			scroller.removeEventListener('pointerup', up);
			scroller.removeEventListener('pointercancel', up);
			const { drop } = this;
			this.drop = null;
			this.invalidate();
			if(ev.type === 'pointercancel' || !canMove) return;
			if(!drop) {
				app.setCursor(start!);
			} else if(drop.row !== selRow || drop.channel !== selChannel) {
				attempt(() => app.select(ops.moveSelection(app.doc, app.pattern, app.selection, drop.row - selRow, drop.channel - selChannel, ev.ctrlKey || ev.metaKey)));
			}
		};
		scroller.setPointerCapture(e.pointerId);
		scroller.addEventListener('pointermove', move);
		scroller.addEventListener('pointerup', up);
		scroller.addEventListener('pointercancel', up);
	}
	/** A click on the previous or next pattern goes there. */
	private clickNeighbour(row: number): void {
		const { app } = this, before = this.neighbour(-1), { numRows } = app;
		if(row < 0 && before && before.numRows + row >= 0) app.moveOrder(-1, before.numRows + row);
		else if(row >= numRows && row - numRows < (this.neighbour(1)?.numRows ?? 0)) app.moveOrder(1, row - numRows);
		this.showCursor();
	}
}
