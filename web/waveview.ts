// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Display of a waveform, and editing with the mouse, based on mptrack/View_smp.cpp.

import * as D from '../src/defs.ts';
import { sample as ops } from '../src/editor/index.ts';
import type { ModSample } from '../src/sample.ts';
import { clamp } from '../src/util.ts';
import type { App } from './app.ts';
import { attempt, fitCanvas, h, newMergeKey } from './dom.ts';

/** Highest zoom in pixels per frame */
const MAX_ZOOM = 24;
/** Distance in pixels at which loop points can be dragged */
const HANDLE = 5;
type LoopPoint = 'start' | 'end' | 'sustainStart' | 'sustainEnd';

export class WaveView {
	readonly el: HTMLElement;
	readonly box: HTMLElement;
	/** Selected frames, or null. A selection without a length is the position of the cursor. */
	selection: ops.SampleSelection | null = null;
	drawing = false;
	/** Frame under the mouse */
	hover: number | null = null;
	onSelect: () => void = () => {};
	private readonly app: App;
	private readonly canvas = h('canvas', { 'aria-hidden': 'true' });
	private readonly thumb = h('div');
	private readonly scroller = h('div', { class: 'wave-scroll', tabindex: '-1' }, this.thumb);
	/** First visible frame, and number of frames per pixel */
	private first = 0;
	private zoom = 1;
	private isFitted = true;
	private frame = 0;
	private playing: number[] = [];

	constructor(app: App, onMenu: (at: { x: number; y: number }) => void) {
		this.app = app;
		this.box = h('div', { class: 'wave-box', tabindex: '0', role: 'application', 'aria-label': 'Waveform', 'aria-describedby': 'wave-info' }, this.canvas);
		this.el = h('div', { class: 'wave-view', style: 'flex: 1 1 200px; display: flex; flex-direction: column; min-height: 0' }, this.box, this.scroller);
		new ResizeObserver(() => this.layout()).observe(this.box);
		this.scroller.addEventListener('scroll', () => {
			const first = this.scroller.scrollLeft * this.zoom;
			if(Math.abs(first - this.first) < this.zoom) return;
			this.first = first;
			this.invalidate();
		});
		this.box.addEventListener('pointerdown', e => this.pointerDown(e));
		this.box.addEventListener('pointermove', e => {
			if(!this.sample) return;
			this.hover = this.frameAt(e.offsetX);
			this.box.style.cursor = this.drawing ? 'crosshair' : this.loopPointAt(e.offsetX) ? 'ew-resize' : 'text';
			this.onSelect();
		});
		this.box.addEventListener('pointerleave', () => { this.hover = null; this.onSelect(); });
		this.box.addEventListener('dblclick', () => this.select(this.sample ? { start: 0, end: this.sample.nLength } : null));
		this.box.addEventListener('contextmenu', e => {
			e.preventDefault();
			const rect = this.box.getBoundingClientRect();
			onMenu(e.button === 2 ? { x: e.clientX, y: e.clientY } : { x: rect.left + 40, y: rect.top + 40 });
		});
		this.box.addEventListener('wheel', e => {
			e.preventDefault();
			if(e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) this.scrollTo(this.first + (e.deltaX || e.deltaY) * this.zoom);
			else this.zoomBy(e.deltaY > 0 ? 1.25 : 0.8, e.offsetX);
		}, { passive: false });
	}

	get sample(): ModSample | null {
		const smp = this.app.snd.Samples[this.app.sample];
		return smp?.HasSampleData() ? smp : null;
	}
	private get width(): number { return this.box.clientWidth; }
	private get height(): number { return this.box.clientHeight; }

	// ---------------------------------------------------------------- Zoom

	/** Shows the whole sample. */
	fit(): void {
		this.isFitted = true;
		this.layout();
	}
	/** Another sample is shown. */
	reset(): void {
		this.selection = null;
		this.fit();
		this.onSelect();
	}
	layout(): void {
		const smp = this.sample;
		if(!this.width || !this.height) return;
		if(smp) {
			const whole = smp.nLength / this.width;
			if(this.isFitted || this.zoom > whole) this.zoom = whole;
			this.first = clamp(this.first, 0, Math.max(0, smp.nLength - this.width * this.zoom));
			if(this.selection) {
				const { start, end, channel } = this.selection;
				this.selection = { start: Math.min(start, smp.nLength), end: Math.min(end, smp.nLength), channel: smp.numChannels > 1 ? channel : undefined };
			}
			// Browsers limit the size of elements.
			this.thumb.style.width = `${Math.min(1e7, Math.round(smp.nLength / this.zoom))}px`;
			this.scroller.scrollLeft = this.first / this.zoom;
		}
		this.scroller.hidden = !smp || this.isFitted;
		this.invalidate();
	}
	private scrollTo(first: number): void {
		this.first = first;
		this.layout();
	}
	/** A factor below 1 zooms in. */
	zoomBy(factor: number, x = this.width / 2): void {
		const smp = this.sample;
		if(!smp) return;
		const frame = this.first + x * this.zoom, whole = smp.nLength / this.width;
		this.zoom = Math.max(this.zoom * factor, 1 / MAX_ZOOM);
		this.isFitted = this.zoom >= whole;
		this.scrollTo(frame - x * Math.min(this.zoom, whole));
	}
	zoomToSelection(): void {
		const { selection } = this;
		if(!selection || selection.end - selection.start < 2) return this.fit();
		this.isFitted = false;
		this.zoom = Math.max((selection.end - selection.start) / this.width, 1 / MAX_ZOOM);
		this.scrollTo(selection.start);
	}
	select(selection: ops.SampleSelection | null): void {
		this.selection = selection;
		this.onSelect();
		this.invalidate();
	}

	private x(frame: number): number { return (frame - this.first) / this.zoom; }
	private frameAt(x: number): number { return clamp(Math.round(this.first + x * this.zoom), 0, this.sample?.nLength ?? 0); }

	// ---------------------------------------------------------------- Drawing

	invalidate(): void {
		if(this.frame) return;
		this.frame = requestAnimationFrame(() => {
			this.frame = 0;
			this.draw();
		});
	}
	/** Shows the positions of playing notes. */
	animate(): void {
		const smp = this.app.snd.Samples[this.app.sample];
		const playing = this.app.playback.notes().filter(note => note.sample === smp).map(note => note.position);
		if(!playing.length && !this.playing.length) return;
		this.playing = playing;
		this.invalidate();
	}

	private draw(): void {
		const { width, height, zoom } = this, smp = this.sample;
		if(!width || !height) return;
		const g = fitCanvas(this.canvas, width, height), style = getComputedStyle(document.documentElement), color = (name: string): string => style.getPropertyValue(`--${name}`);
		g.fillStyle = color('pat-bg');
		g.fillRect(0, 0, width, height);
		if(!smp) return;
		const { numChannels, nLength, is16Bit } = smp, data = ops.waveform(smp), part = height / numChannels, scale = (part / 2 - 3) / (is16Bit ? 32768 : 128);
		const { selection } = this;
		if(selection && selection.end > selection.start) {
			g.fillStyle = color('pat-selection');
			const x = this.x(selection.start), single = selection.channel !== undefined;
			g.fillRect(x, single ? selection.channel! * part : 0, Math.max(1, this.x(selection.end) - x), single ? part : height);
		}
		for(let c = 0; c < numChannels; c++) {
			const middle = part * (c + 0.5);
			g.fillStyle = color('wave-centre');
			g.fillRect(0, Math.round(middle), width, 1);
			if(c) g.fillRect(0, Math.round(part * c), width, 1);
			g.fillStyle = g.strokeStyle = color('wave');
			if(zoom < 2) {
				g.beginPath();
				for(let i = Math.max(0, Math.floor(this.first) - 1); i < nLength && this.x(i - 1) < width; i++) {
					const y = middle - data[i * numChannels + c] * scale;
					g.lineTo(this.x(i), y);
					if(zoom < 0.15) g.fillRect(this.x(i) - 2, y - 2, 4, 4);
				}
				g.stroke();
				continue;
			}
			for(let x = 0; x < width; x++) {
				const from = Math.floor(this.first + x * zoom), to = Math.min(nLength, Math.floor(this.first + (x + 1) * zoom) + 1);
				if(from >= to) break;
				let min = Infinity, max = -Infinity;
				// Very long samples do not need every value.
				const step = Math.max(1, Math.floor((to - from) / 2000));
				for(let i = from; i < to; i += step) {
					const v = data[i * numChannels + c];
					if(v < min) min = v;
					if(v > max) max = v;
				}
				g.fillRect(x, middle - max * scale, 1, Math.max(1, (max - min) * scale));
			}
		}

		const line = (frame: number, name: string, label = '', top = false): void => {
			const x = Math.round(this.x(frame));
			if(x < -20 || x > width + 20) return;
			g.fillStyle = color(name);
			g.fillRect(clamp(x, 0, width - 1), 0, 1, height);
			if(!label) return;
			g.font = `11px ${style.getPropertyValue('--sans')}`;
			const w = g.measureText(label).width + 6, left = clamp(x, 0, width - w), y = top ? 0 : height - 15;
			g.fillRect(left, y, w, 15);
			g.fillStyle = color('pat-bg');
			g.fillText(label, left + 3, y + 11);
		};
		const loop = ops.getLoop(smp), sustain = ops.getLoop(smp, true);
		if(loop.end) {
			line(loop.start, 'loop', loop.enabled ? 'Loop' : '(Loop)');
			line(loop.end, 'loop', 'End');
		}
		if(sustain.end) {
			line(sustain.start, 'sustain', sustain.enabled ? 'Sustain' : '(Sustain)', true);
			line(sustain.end, 'sustain', 'End', true);
		}
		smp.cues.forEach((cue, i) => { if(this.app.doc.specs.volcommands.includes('o') && cue < nLength) line(cue, 'muted', String(i + 1), true); });
		if(selection && selection.start === selection.end) line(selection.start, 'accent');
		for(const pos of this.playing) line(pos, 'play-line');
	}

	// ---------------------------------------------------------------- Mouse

	private loopPointAt(x: number): LoopPoint | null {
		const smp = this.sample;
		if(!smp) return null;
		const points: [LoopPoint, number][] = [];
		if(smp.nLoopEnd) points.push(['end', smp.nLoopEnd], ['start', smp.nLoopStart]);
		if(smp.nSustainEnd) points.push(['sustainEnd', smp.nSustainEnd], ['sustainStart', smp.nSustainStart]);
		// The last frame is at the edge of the view.
		return points.find(([, frame]) => Math.abs(this.x(frame) - x) <= HANDLE)?.[0] ?? null;
	}

	private pointerDown(e: PointerEvent): void {
		const { app, box } = this, smp = this.sample;
		if(e.button !== 0 || !smp) return;
		box.focus({ preventScroll: true });
		box.setPointerCapture(e.pointerId);
		const merge = newMergeKey(), index = app.sample, handle = this.drawing ? null : this.loopPointAt(e.offsetX), part = this.height / smp.numChannels;
		const channel = clamp(Math.floor(e.offsetY / part), 0, smp.numChannels - 1) as 0 | 1, start = this.frameAt(e.offsetX);
		const anchor = e.shiftKey && this.selection ? (Math.abs(start - this.selection.start) > Math.abs(start - this.selection.end) ? this.selection.start : this.selection.end) : start;
		// Ctrl selects only one channel.
		const single = (e.ctrlKey || e.metaKey) && smp.numChannels > 1 ? channel : undefined;
		const point = (ev: PointerEvent): [number, number] => [clamp(this.frameAt(ev.offsetX), 0, smp.nLength - 1), clamp(-(ev.offsetY - part * (channel + 0.5)) / (part / 2 - 3), -1, 1)];
		let last = point(e);
		const move = (ev: PointerEvent): void => {
			const frame = this.frameAt(ev.offsetX);
			if(this.drawing) {
				const next = point(ev);
				attempt(() => ops.drawSample(app.doc, index, channel, last, next, { merge }));
				last = next;
			} else if(handle) {
				const sustain = handle.startsWith('sustain'), { start: from, end: to } = ops.getLoop(smp, sustain), isStart = handle.toLowerCase().endsWith('start');
				attempt(() => ops.setLoop(app.doc, index, isStart ? { start: Math.min(frame, to - 1) } : { end: Math.max(frame, from + 1) }, sustain, { merge }));
			} else {
				if(ev.offsetX < 0 || ev.offsetX > this.width) this.scrollTo(this.first + (ev.offsetX < 0 ? ev.offsetX : ev.offsetX - this.width) * this.zoom);
				this.select({ start: Math.min(anchor, frame), end: Math.max(anchor, frame), channel: single });
			}
		};
		const up = (): void => {
			box.removeEventListener('pointermove', move);
			box.removeEventListener('pointerup', up);
			box.removeEventListener('pointercancel', up);
			app.doc.history.endMerge();
		};
		if(!handle) move(e);
		box.addEventListener('pointermove', move);
		box.addEventListener('pointerup', up);
		box.addEventListener('pointercancel', up);
	}
}
/** Text for a cue point that is not used */
export const cueText = (smp: ModSample, cue: number): string => (cue >= Math.min(smp.nLength, D.MAX_SAMPLE_LENGTH) ? '' : String(cue));
