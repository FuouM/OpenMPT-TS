// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Commands that measure how a module sounds and look for mistakes in it.

import * as D from '../defs.ts';
import { isEmptyCell, noteName, type RenderOptions, SongRenderer } from '../editor/index.ts';
import type { SongDocument } from '../editor/index.ts';
import { hasCommand, hasVolCommand } from '../specifications.ts';
import { decibels, percent, round, seconds, table } from './common.ts';
import { type Result, specsOf } from './view.ts';

const BLOCK = 4096;
/** Upper limits of the low and middle frequency bands in Hz */
const BANDS = [250, 2500];

const WINDOW = Float64Array.from({ length: BLOCK }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / BLOCK));

/** In-place radix-2 FFT */
export function fft(re: Float64Array, im: Float64Array): void {
	const n = re.length;
	for(let i = 1, j = 0; i < n; i++) {
		let bit = n >> 1;
		for(; j & bit; bit >>= 1) j ^= bit;
		j ^= bit;
		if(i < j) [re[i], re[j], im[i], im[j]] = [re[j], re[i], im[j], im[i]];
	}
	for(let size = 2; size <= n; size *= 2) {
		const half = size / 2, step = (-2 * Math.PI) / size;
		for(let k = 0; k < half; k++) {
			const wr = Math.cos(step * k), wi = Math.sin(step * k);
			for(let a = k; a < n; a += size) {
				const b = a + half, tr = re[b] * wr - im[b] * wi, ti = re[b] * wi + im[b] * wr;
				re[b] = re[a] - tr;
				im[b] = im[a] - ti;
				re[a] += tr;
				im[a] += ti;
			}
		}
	}
}

/** Collects measurements of audio blocks. */
class Meter {
	private readonly rate: number;
	frames = 0;
	private peak = 0;
	private clipped = 0;
	private left = 0;
	private right = 0;
	private cross = 0;
	private readonly bands = [0, 0, 0];

	constructor(rate: number) { this.rate = rate; }
	/** Adds a block of interleaved stereo. Only complete blocks contribute to the frequency bands. */
	add(audio: Float32Array): void {
		const count = audio.length / 2;
		this.frames += count;
		for(let i = 0; i < audio.length; i += 2) {
			const l = audio[i], r = audio[i + 1], peak = Math.max(Math.abs(l), Math.abs(r));
			this.peak = Math.max(this.peak, peak);
			if(peak > 1) this.clipped++;
			this.left += l * l;
			this.right += r * r;
			this.cross += l * r;
		}
		if(count !== BLOCK) return;
		const re = new Float64Array(BLOCK), im = new Float64Array(BLOCK);
		for(let i = 0; i < BLOCK; i++) re[i] = (audio[i * 2] + audio[i * 2 + 1]) * WINDOW[i];
		fft(re, im);
		for(let i = 1; i < BLOCK / 2; i++) {
			const frequency = (i * this.rate) / BLOCK;
			this.bands[frequency < BANDS[0] ? 0 : frequency < BANDS[1] ? 1 : 2] += re[i] * re[i] + im[i] * im[i];
		}
	}
	get result() {
		const total = this.left + this.right, energy = this.bands.reduce((a, b) => a + b, 0);
		return {
			peakDb: decibels(this.peak), rmsDb: decibels(Math.sqrt(total / 2 / Math.max(1, this.frames))), clippedPercent: round((this.clipped / Math.max(1, this.frames)) * 100, 3),
			/** -100 = only left, 100 = only right */
			balance: total ? round(((this.right - this.left) / total) * 100, 1) : 0,
			/** 1 = mono, 0 = unrelated channels, -1 = opposite phase */
			stereoCorrelation: this.left && this.right ? round(this.cross / Math.sqrt(this.left * this.right), 2) : 0,
			lowPercent: energy ? percent(this.bands[0] / energy) : 0, midPercent: energy ? percent(this.bands[1] / energy) : 0, highPercent: energy ? percent(this.bands[2] / energy) : 0,
		};
	}
}
const SILENCE = 10 ** (-60 / 20);
/** Finds parts of at least a second without audible sound. */
class SilenceFinder {
	private readonly rate: number;
	private readonly found: { start: number; end: number }[] = [];
	private frames = 0;
	private since: number | null = 0;

	constructor(rate: number) { this.rate = rate; }
	add(audio: Float32Array): void {
		if(audio.some(v => Math.abs(v) > SILENCE)) this.end();
		else this.since ??= this.frames;
		this.frames += audio.length / 2;
	}
	private end(): void {
		if(this.since !== null && this.frames - this.since >= this.rate) this.found.push({ start: round(this.since / this.rate), end: round(this.frames / this.rate) });
		this.since = null;
	}
	finish(): { start: number; end: number }[] {
		this.end();
		return this.found;
	}
}

const HEAD = ['peak dB', 'rms dB', 'clip %', 'balance', 'stereo', 'low %', 'mid %', 'high %'];
type Measurement = Meter['result'];
const cells = (r: Measurement): number[] => [r.peakDb, r.rmsDb, r.clippedPercent, r.balance, r.stereoCorrelation, r.lowPercent, r.midPercent, r.highPercent];

export type AnalyzeOptions = RenderOptions & { maxSeconds: number; eachChannel?: boolean };

export function analyze(doc: SongDocument, { eachChannel, ...options }: AnalyzeOptions): Result {
	const rate = options.sampleRate ?? 48000;
	const renderer = new SongRenderer(doc.snd, options), total = new Meter(rate), sections: { order: number; pattern: number; start: number; meter: Meter }[] = [], silence = new SilenceFinder(rate);
	let frames = 0;
	for(let audio = renderer.read(BLOCK); audio; audio = renderer.read(BLOCK)) {
		const { order, pattern } = renderer.position;
		let section = sections.at(-1);
		// Positions are only as exact as a block.
		if(section?.order !== order) sections.push(section = { order, pattern, start: frames / rate, meter: new Meter(rate) });
		section.meter.add(audio);
		total.add(audio);
		silence.add(audio);
		frames += audio.length / 2;
	}
	const channels = eachChannel ? doc.snd.ChnSettings.flatMap((_, channel) => {
		if(doc.unusedChannels().includes(channel)) return [];
		const single = new SongRenderer(doc.snd, { ...options, channel }), meter = new Meter(rate);
		for(let audio = single.read(BLOCK); audio; audio = single.read(BLOCK)) meter.add(audio);
		return [{ channel: channel + 1, ...meter.result }];
	}) : undefined;
	const data = {
		seconds: round(frames / rate, 3), complete: frames < Math.floor(options.maxSeconds * rate), ...total.result, silences: silence.finish(),
		sections: sections.map(({ order, pattern, start, meter }) => ({ order, pattern, start: round(start), seconds: round(meter.frames / rate), ...meter.result })), channels,
	};
	return { data, text: [
		`${seconds(data.seconds)} played${data.complete ? '' : ' (stopped at the time limit)'}, bands: low < ${BANDS[0]} Hz, mid < ${BANDS[1]} Hz, high`,
		table(['order', 'pattern', 'start', ...HEAD], [['all', '', '', ...cells(data)], ...data.sections.map(s => [s.order, s.pattern, seconds(s.start), ...cells(s)])]),
		...(channels ? ['', table(['channel', ...HEAD], channels.map(c => [c.channel, ...cells(c)]))] : []), ...silenceText(data.silences),
	].join('\n') };
}
const silenceText = (silences: readonly { start: number; end: number }[]): string[] =>
	(silences.length ? [`Silent (below -60 dB): ${silences.map(s => `${seconds(s.start)}-${seconds(s.end)}`).join(', ')}`] : []);

/** Measures the audio of a WAV file. */
export function analyzeAudio(audio: Float32Array, sampleRate: number): Result {
	const meter = new Meter(sampleRate), silence = new SilenceFinder(sampleRate);
	for(let i = 0; i < audio.length; i += BLOCK * 2) {
		meter.add(audio.subarray(i, i + BLOCK * 2));
		silence.add(audio.subarray(i, i + BLOCK * 2));
	}
	const data = { seconds: round(audio.length / 2 / sampleRate, 3), sampleRate, ...meter.result, silences: silence.finish() };
	return { data, text: [`${seconds(data.seconds)} of audio at ${sampleRate} Hz`, table(HEAD, [cells(data)]), ...silenceText(data.silences)].join('\n') };
}

export interface Problem { severity: 'error' | 'warning' | 'info'; code: string; message: string; pattern?: number; row?: number; channel?: number; count?: number }

/** The three octaves of ProTracker */
const AMIGA_MIN = D.NOTE_MIDDLEC - 12, AMIGA_MAX = D.NOTE_MIDDLEC + 23;

/** Looks for mistakes that are easy to make when a module is written by a program. */
export function check(doc: SongDocument, { audio = true } = {}): Problem[] {
	const { snd } = doc, specs = specsOf(doc), found = new Map<string, Problem>(), hasInstruments = snd.m_nInstruments > 0, kind = hasInstruments ? 'instrument' : 'sample';
	/** Problems of the same kind are counted; the first position is shown. */
	const add = (problem: Problem, key = problem.message): void => {
		const old = found.get(key);
		if(old) old.count = (old.count ?? 1) + 1;
		else found.set(key, problem);
	};
	const used = new Set<number>(), playable = (smp: number): boolean => !!snd.Samples[smp] && (snd.Samples[smp].HasSampleData() || (snd.Samples[smp].uFlags & D.CHN_ADLIB) !== 0);
	for(const [sequence, { orders }] of snd.Sequences.entries()) for(const [order, pat] of orders.entries()) {
		if(pat === D.PATTERNINDEX_SKIP || pat === D.PATTERNINDEX_INVALID) continue;
		if(snd.Patterns[pat]) used.add(pat);
		else add({ severity: 'error', code: 'missing-pattern', message: `Order ${order}${sequence ? ` of sequence ${sequence}` : ''} refers to pattern ${pat}, which does not exist` });
	}
	if(!used.size) add({ severity: 'error', code: 'empty-order-list', message: 'The order list has no patterns, so nothing is played' });
	let notes = 0;
	const isMod = specs.fileExtension === 'mod';
	for(const [pat, pattern] of snd.Patterns.entries()) {
		if(!pattern) continue;
		if(!used.has(pat)) {
			add({ severity: 'info', code: 'unused-pattern', message: `Pattern ${pat} is not in the order list`, pattern: pat });
			continue;
		}
		const lastInstr = new Array<number>(pattern.numChannels).fill(0);
		pattern.forEach((m, row, channel) => {
			if(isEmptyCell(m)) return;
			const at = { pattern: pat, row, channel: channel + 1 }, isPc = m.note === D.NOTE_PC || m.note === D.NOTE_PCS, isNote = m.note >= D.NOTE_MIN && m.note <= D.NOTE_MAX;
			if(isPc) return;
			if(m.instr) {
				lastInstr[channel] = m.instr;
				if(hasInstruments ? !snd.Instruments[m.instr] : !playable(m.instr)) add({ severity: 'error', code: `missing-${kind}`, message: `The patterns use ${kind} ${m.instr}, which is ${hasInstruments ? 'not defined' : 'empty'}`, ...at });
			}
			if(isNote) {
				notes++;
				const ins = hasInstruments ? snd.Instruments[m.instr] : null, smp = ins ? ins.Keyboard[m.note - D.NOTE_MIN] : 0;
				if(ins && !playable(smp) && !ins.nMixPlug) add({ severity: 'error', code: 'silent-note', message: `Instrument ${m.instr} has no sample for some of its notes`, ...at });
				if(m.note < specs.noteMin || m.note > specs.noteMax) add({ severity: 'warning', code: 'note-range', message: `Notes outside of ${noteName(specs.noteMin)} to ${noteName(specs.noteMax)} are not possible in the ${specs.fileExtension} format`, ...at });
			}
			if(isMod && isNote && (m.note < AMIGA_MIN || m.note > AMIGA_MAX)) add({ severity: 'info', code: 'amiga-range', message: `Some notes are outside of ${noteName(AMIGA_MIN)} to ${noteName(AMIGA_MAX)}, which the original Amiga trackers cannot play`, ...at });
			if(m.command && !hasCommand(specs, m.command)) add({ severity: 'warning', code: 'unsupported-effect', message: `Some effects are not possible in the ${specs.fileExtension} format`, ...at });
			if(m.volcmd && !hasVolCommand(specs, m.volcmd)) add({ severity: 'warning', code: 'unsupported-volume', message: `Some volume commands are not possible in the ${specs.fileExtension} format`, ...at });
		});
	}
	// The first note of a channel needs an instrument.
	const started = new Set<number>();
	for(const pat of snd.Order.orders) {
		snd.Patterns[pat]?.forEach((m, row, channel) => {
			if(started.has(channel)) return;
			if(m.instr) started.add(channel);
			else if(m.note >= D.NOTE_MIN && m.note <= D.NOTE_MAX) add({ severity: 'warning', code: 'no-instrument', message: `The first notes of channel ${channel + 1} have no ${kind} number and are silent`, pattern: pat, row, channel: channel + 1 });
		});
	}
	if(used.size && !notes) add({ severity: 'error', code: 'no-notes', message: 'There are no notes in the patterns that are played' });
	if(audio && notes) {
		const { data } = analyze(doc, { maxSeconds: 600 }), { peakDb, clippedPercent } = data as { peakDb: number; clippedPercent: number };
		if(peakDb <= -60) add({ severity: 'error', code: 'silent', message: 'The song is silent' });
		else if(peakDb < -20) add({ severity: 'warning', code: 'quiet', message: `The song is very quiet (peak ${peakDb} dB)` });
		if(clippedPercent > 0.01) add({ severity: 'warning', code: 'clipping', message: `The output is louder than full scale (peak ${peakDb} dB, ${clippedPercent}% of the time)` });
	}
	const order = { error: 0, warning: 1, info: 2 };
	return [...found.values()].sort((a, b) => order[a.severity] - order[b.severity]);
}
export const problemText = (p: Problem): string =>
	`${p.severity}: ${p.message}${p.row === undefined ? '' : ` (pattern ${p.pattern}, row ${p.row}, channel ${p.channel}${p.count ? `, and ${p.count - 1} more` : ''})`} [${p.code}]`;
