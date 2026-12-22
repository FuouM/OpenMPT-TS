// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Envelope editor, based on mptrack/View_ins.cpp.

import * as D from '../src/defs.ts';
import {
	enableEnvelope, envelopeDefaultValue, envelopeMaxValue, envelopeToText, type EnvelopeType, getEnvelope, insertEnvelopePoint, moveEnvelopePoint, pasteEnvelope, removeEnvelopePoint,
	scaleEnvelope, setEnvelope, type EnvelopeSettings,
} from '../src/editor/index.ts';
import type { InstrumentEnvelope } from '../src/instrument.ts';
import { clamp } from '../src/util.ts';
import type { App } from './app.ts';
import { attempt, button, checkControl, type Control, fitCanvas, formDialog, h, type MenuItem, newMergeKey, selectControl, showMenu } from './dom.ts';

const RADIUS = 4, MARGIN = 10;

export class EnvelopeView implements Control {
	readonly el: HTMLElement;
	private readonly app: App;
	private readonly box: HTMLElement;
	private readonly canvas = h('canvas', { 'aria-hidden': 'true' });
	private readonly info = h('span', { 'aria-live': 'polite', class: 'cell-info' });
	private readonly controls: Control[];
	private type: EnvelopeType = 'volume';
	private point = 0;
	private frame = 0;
	private playing: number[] = [];
	private instrument = 0;

	constructor(app: App) {
		this.app = app;
		const isXM = (): boolean => app.snd.m_nType === D.MOD_TYPE_XM, hasPoints = (): boolean => !this.env.empty();
		const flag = (label: string, bit: number, key: 'loop' | 'sustain' | 'carry', enabled = hasPoints): Control =>
			checkControl({ label, enabled, get: () => (this.env.dwFlags & bit) !== 0, set: v => this.set({ [key]: v }) });
		this.box = h('div', {
			class: 'envelope-canvas', tabindex: '0', role: 'application', 'aria-label': 'Envelope', title: 'Click: add or move points, right click: menu',
			onkeydown: (e: KeyboardEvent) => this.keyDown(e),
		}, this.canvas);
		this.controls = [
			selectControl({ label: 'Envelope', options: () => [['volume', 'Volume'], ['panning', 'Panning'], ...(isXM() ? [] : [['pitch', 'Pitch / Filter'] as const])], get: () => this.type, set: v => this.show(v as EnvelopeType) }),
			checkControl({ label: 'On', get: () => (this.env.dwFlags & D.ENV_ENABLED) !== 0, set: v => enableEnvelope(app.doc, app.instrument, this.type, v, (this.env.dwFlags & D.ENV_FILTER) !== 0) }),
			checkControl({ label: 'Filter instead of pitch', enabled: () => this.type === 'pitch' && (this.env.dwFlags & D.ENV_ENABLED) !== 0, get: () => (this.env.dwFlags & D.ENV_FILTER) !== 0, set: v => enableEnvelope(app.doc, app.instrument, 'pitch', true, v) }),
			flag('Loop', D.ENV_LOOP, 'loop'), flag('Sustain', D.ENV_SUSTAIN, 'sustain'), flag('Carry', D.ENV_CARRY, 'carry', () => hasPoints() && !isXM()),
		];
		this.el = h('fieldset', { class: 'envelope' }, h('legend', {}, 'Envelopes'), h('div', { class: 'row' }, ...this.controls.map(c => c.el),
			button('Point', e => showMenu(this.menu(), e.currentTarget as HTMLElement), { class: 'dropdown', 'aria-haspopup': 'menu' }), this.info), this.box);
		new ResizeObserver(() => this.invalidate()).observe(this.box);
		this.box.addEventListener('pointerdown', e => this.pointerDown(e));
		this.box.addEventListener('contextmenu', e => {
			e.preventDefault();
			const hit = this.hit(e), rect = this.box.getBoundingClientRect();
			if(hit >= 0) this.selectPoint(hit);
			showMenu(this.menu(), e.button === 2 ? { x: e.clientX, y: e.clientY } : { x: rect.left + 40, y: rect.top + 40 });
		});
	}
	private get env(): InstrumentEnvelope { return getEnvelope(this.app.doc, this.app.instrument, this.type); }
	private get maxValue(): number { return envelopeMaxValue(this.app.doc, this.type); }
	private set(settings: EnvelopeSettings): void { setEnvelope(this.app.doc, this.app.instrument, this.type, settings); }
	private get isPitch(): boolean { return this.type === 'pitch' && !(this.env.dwFlags & D.ENV_FILTER); }

	show(type: EnvelopeType): void {
		this.type = type;
		this.point = 0;
		this.update();
	}
	update(): void {
		if(!this.app.snd.Instruments[this.app.instrument]) return;
		if(this.app.snd.m_nType === D.MOD_TYPE_XM && this.type === 'pitch') this.type = 'volume';
		if(this.instrument !== this.app.instrument) this.point = 0;
		this.instrument = this.app.instrument;
		this.point = clamp(this.point, 0, this.env.lastPoint());
		for(const control of this.controls) control.update();
		this.updateInfo();
		this.invalidate();
	}
	private updateInfo(): void {
		const node = this.env.nodes[this.point];
		const value = !node ? '' : this.type === 'volume' ? node.value : this.type === 'panning' || this.isPitch ? `${node.value > 32 ? '+' : ''}${node.value - 32}` : node.value;
		this.info.textContent = node ? `Point ${this.point + 1} of ${this.env.nodes.length}: tick ${node.tick}, value ${value}` : 'No points. Click in the envelope to add one.';
	}
	private selectPoint(point: number): void {
		this.point = clamp(point, 0, this.env.lastPoint());
		this.updateInfo();
		this.invalidate();
	}

	// ---------------------------------------------------------------- Drawing

	private get ticks(): number { return Math.max(48, (this.env.nodes.at(-1)?.tick ?? 0) * 1.15); }
	private x(tick: number): number { return MARGIN + (tick * (this.box.clientWidth - 2 * MARGIN)) / this.ticks; }
	private y(value: number): number { return MARGIN + ((this.maxValue - value) * (this.box.clientHeight - 2 * MARGIN)) / this.maxValue; }
	private position(e: MouseEvent, ticks = this.ticks): { tick: number; value: number } {
		const rect = this.box.getBoundingClientRect(), { clientWidth, clientHeight } = this.box;
		return {
			tick: Math.max(0, Math.round(((e.clientX - rect.left - MARGIN) * ticks) / (clientWidth - 2 * MARGIN))),
			value: clamp(Math.round(this.maxValue - ((e.clientY - rect.top - MARGIN) * this.maxValue) / (clientHeight - 2 * MARGIN)), 0, this.maxValue),
		};
	}

	invalidate(): void {
		if(!this.frame) this.frame = requestAnimationFrame(() => {
			this.frame = 0;
			this.draw();
		});
	}
	animate(): void {
		const ins = this.app.snd.Instruments[this.app.instrument], column = this.type === 'volume' ? 0 : this.type === 'panning' ? 1 : 2;
		const playing = this.app.playback.notes().filter(note => note.instrument === ins).map(note => note.envelopes[column]);
		if(!playing.length && !this.playing.length) return;
		this.playing = playing;
		this.invalidate();
	}
	private draw(): void {
		const { clientWidth: width, clientHeight: height } = this.box;
		if(!width || !height || !this.app.snd.Instruments[this.app.instrument]) return;
		const g = fitCanvas(this.canvas, width, height), style = getComputedStyle(document.documentElement), color = (name: string): string => style.getPropertyValue(`--${name}`), { env, maxValue } = this;
		g.fillStyle = color('pat-bg');
		g.fillRect(0, 0, width, height);
		// Beats of the default speed
		const speed = this.app.doc.order.defaultSpeed;
		for(let step = speed, tick = 0; tick < this.ticks; tick += this.x(step) - this.x(0) < 8 ? step * 4 : step) {
			g.fillStyle = color(tick % (step * 4) === 0 ? 'pat-line' : 'pat-beat');
			g.fillRect(Math.round(this.x(tick)), 0, 1, height);
		}
		g.fillStyle = color('wave-centre');
		g.fillRect(0, Math.round(this.y(this.type === 'volume' ? 0 : Math.ceil(maxValue / 2))), width, 1);
		const { nodes } = env, isOn = (env.dwFlags & D.ENV_ENABLED) !== 0;
		const span = (from: number, to: number, name: string, label: string, top: number): void => {
			const x1 = this.x(nodes[from].tick), x2 = this.x(nodes[to].tick);
			g.fillStyle = color(name);
			g.fillRect(x1, 0, 1, height);
			g.fillRect(x2, 0, 1, height);
			g.globalAlpha = 0.1;
			g.fillRect(x1, 0, x2 - x1, height);
			g.globalAlpha = 1;
			g.font = `11px ${style.getPropertyValue('--sans')}`;
			g.fillText(label, Math.min(x1 + 4, width - 50), top);
		};
		if(nodes.length && env.dwFlags & D.ENV_LOOP) span(env.nLoopStart, env.nLoopEnd, 'loop', 'Loop', height - 4);
		if(nodes.length && env.dwFlags & D.ENV_SUSTAIN) span(env.nSustainStart, env.nSustainEnd, 'sustain', 'Sustain', 12);
		if(env.nReleaseNode !== D.ENV_RELEASE_NODE_UNSET && nodes[env.nReleaseNode]) span(env.nReleaseNode, env.nReleaseNode, 'play-line', 'Release', 24);
		g.globalAlpha = isOn ? 1 : 0.45;
		g.strokeStyle = g.fillStyle = color('wave');
		g.lineWidth = 1.5;
		g.beginPath();
		for(const node of nodes) g.lineTo(this.x(node.tick), this.y(node.value));
		g.stroke();
		nodes.forEach((node, i) => {
			const r = i === this.point ? RADIUS + 1 : RADIUS - 1;
			g.fillStyle = color(i === this.point ? 'pat-cursor' : 'wave');
			g.fillRect(this.x(node.tick) - r, this.y(node.value) - r, 2 * r, 2 * r);
		});
		g.globalAlpha = 1;
		g.fillStyle = color('play-line');
		for(const tick of this.playing) g.fillRect(this.x(Math.min(tick, this.ticks)), 0, 1, height);
	}

	// ---------------------------------------------------------------- Editing

	private hit(e: MouseEvent): number {
		const rect = this.box.getBoundingClientRect(), distance = this.env.nodes.map(node => Math.hypot(this.x(node.tick) - e.clientX + rect.left, this.y(node.value) - e.clientY + rect.top));
		const closest = Math.min(...distance);
		return closest <= RADIUS * 2.5 ? distance.indexOf(closest) : -1;
	}
	private pointerDown(e: PointerEvent): void {
		if(e.button !== 0) return;
		const { app, box } = this, merge = newMergeKey();
		box.focus({ preventScroll: true });
		let point = this.hit(e);
		if(point < 0) {
			const { tick, value } = this.position(e);
			const added = attempt(() => (this.env.empty() ? this.insertFirst(value) : insertEnvelopePoint(app.doc, app.instrument, this.type, tick, value)));
			if(added === undefined) return;
			point = added;
		}
		this.selectPoint(point);
		// The scale stays the same while a point is moved.
		const { ticks } = this;
		box.setPointerCapture(e.pointerId);
		const move = (ev: PointerEvent): void => {
			attempt(() => moveEnvelopePoint(app.doc, app.instrument, this.type, point, this.position(ev, ticks), { moveTail: ev.shiftKey, merge }));
			this.updateInfo();
		};
		const up = (): void => {
			box.removeEventListener('pointermove', move);
			box.removeEventListener('pointerup', up);
			box.removeEventListener('pointercancel', up);
			app.doc.history.endMerge();
		};
		box.addEventListener('pointermove', move);
		box.addEventListener('pointerup', up);
		box.addEventListener('pointercancel', up);
	}
	private insertFirst(value: number): number {
		const { app } = this;
		return app.doc.edit('Insert Envelope Point', `instrument:${app.instrument}`, () => {
			enableEnvelope(app.doc, app.instrument, this.type, true);
			if(!this.env.empty()) {
				moveEnvelopePoint(app.doc, app.instrument, this.type, 0, { value });
				return 0;
			}
			return insertEnvelopePoint(app.doc, app.instrument, this.type, 0, value);
		});
	}
	private insertAfter(): void {
		const { app, env, point } = this, node = env.nodes[point], next = env.nodes[point + 1];
		if(!node) return void this.insertFirst(envelopeDefaultValue(env, this.type));
		const tick = next ? Math.round((node.tick + next.tick) / 2) : node.tick + app.doc.order.defaultSpeed;
		this.selectPoint(insertEnvelopePoint(app.doc, app.instrument, this.type, tick, next ? Math.round((node.value + next.value) / 2) : node.value));
	}

	private menu(): MenuItem[] {
		const { app, env, point } = this, run = (fn: () => void) => () => { attempt(fn); }, none = env.empty(), isXM = app.snd.m_nType === D.MOD_TYPE_XM;
		return [
			{ label: 'Insert Point', hint: 'Ins', run: run(() => this.insertAfter()) },
			{ label: 'Remove Point', hint: 'Del', disabled: none, run: run(() => removeEnvelopePoint(app.doc, app.instrument, this.type, point)) },
			'-',
			{ label: 'Loop Start', hint: 'Home', disabled: none, run: run(() => this.set({ loop: true, loopStart: point })) },
			{ label: 'Loop End', hint: 'End', disabled: none, run: run(() => this.set({ loop: true, loopEnd: point })) },
			{ label: isXM ? 'Sustain Point' : 'Sustain Start', hint: 'Ctrl+Home', disabled: none, run: run(() => this.set({ sustain: true, sustainStart: point })) },
			...(isXM ? [] : [{ label: 'Sustain End', hint: 'Ctrl+End', disabled: none, run: run(() => this.set({ sustain: true, sustainEnd: point })) }]),
			{ label: 'Release Node', hint: 'Ctrl+R', disabled: none || !app.doc.specs.hasReleaseNode, checked: env.nReleaseNode === point, run: run(() => this.set({ releaseNode: env.nReleaseNode === point ? null : point })) },
			'-',
			{ label: 'Scale…', disabled: none, run: () => {
				void formDialog('Scale Envelope', {
					ticks: { label: 'Length (%)', type: 'number', value: 100, min: 1, max: 10000 }, values: { label: 'Values (%)', type: 'number', value: 100, min: 0, max: 1000 }, offset: { label: 'Offset', type: 'number', value: 0, min: -64, max: 64 },
				}, 'Scale').then(v => v && attempt(() => scaleEnvelope(app.doc, app.instrument, this.type, { ticks: v.ticks / 100, values: v.values / 100, offset: v.offset })));
			} },
			{ label: 'Copy Envelope', disabled: none, run: () => { void app.copyText(envelopeToText(env)); } },
			{ label: 'Paste Envelope', run: () => { void app.readText().then(text => attempt(() => pasteEnvelope(app.doc, app.instrument, this.type, text))); } },
		];
	}
	get hasFocus(): boolean { return document.activeElement === this.box; }
	copyText(): string | null { return this.env.empty() ? null : envelopeToText(this.env); }
	pasteText(text: string): void { pasteEnvelope(this.app.doc, this.app.instrument, this.type, text); }

	private keyDown(e: KeyboardEvent): void {
		const { app, point, env } = this, node = env.nodes[point], isCtrl = e.ctrlKey || e.metaKey;
		const move = (ticks: number, value: number) => (): void => {
			if(!node) return;
			moveEnvelopePoint(app.doc, app.instrument, this.type, point, { tick: Math.max(0, node.tick + ticks), value: clamp(node.value + value, 0, this.maxValue) }, { moveTail: e.shiftKey, merge: `envelope${this.type}${point}` });
			this.updateInfo();
		};
		const actions: Record<string, (() => void) | undefined> = {
			ArrowLeft: isCtrl ? () => this.selectPoint(point - 1) : move(-1, 0), ArrowRight: isCtrl ? () => this.selectPoint(point + 1) : move(1, 0),
			ArrowUp: move(0, isCtrl ? 8 : 1), ArrowDown: move(0, isCtrl ? -8 : -1),
			Insert: () => this.insertAfter(), Delete: () => removeEnvelopePoint(app.doc, app.instrument, this.type, point),
			Home: () => this.set(isCtrl ? { sustain: true, sustainStart: point } : { loop: true, loopStart: point }), End: () => this.set(isCtrl ? { sustain: true, sustainEnd: point } : { loop: true, loopEnd: point }),
			// Leaves the envelope at the first and last points
			Tab: !isCtrl && (e.shiftKey ? point > 0 : point < env.lastPoint()) ? () => this.selectPoint(point + (e.shiftKey ? -1 : 1)) : undefined,
			r: isCtrl ? () => this.set({ releaseNode: env.nReleaseNode === point ? null : point }) : undefined,
		};
		const action = e.altKey ? undefined : actions[e.key];
		if(!action) return;
		e.preventDefault();
		e.stopPropagation();
		attempt(action);
	}
}
