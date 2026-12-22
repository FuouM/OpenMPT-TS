// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of the rendering loops of mptrack/Mod2wave.cpp, mptrack/Moddoc.cpp, mptrack/SampleTrimmer.cpp and mptrack/CleanupSong.cpp.

import * as D from '../defs.ts';
import { AdjustMode } from '../length.ts';
import { type Interpolation, SoundFile } from '../module.ts';
import { OPL } from '../opl.ts';
import { ModSample } from '../sample.ts';
import { clamp } from '../util.ts';
import { encodeWav } from '../wav.ts';
import { type SongDocument, fail } from './document.ts';
import { cloneInstrument, copySample } from './undo.ts';

/** State of the playback, which every player needs for itself. */
const PLAYBACK_FIELDS = new Set(['m_plugins', 'm_opl', 'm_PlayState', 'stateBeforeSeek', 'm_nRepeatCount', 'm_visitedRows', 'prng', 'm_dryLOfsVol', 'm_dryROfsVol',
	'reverb', 'originalFinetune', 'originalSampleData', 'm_nMixChannels', 'vibratoFactor', 'arpeggioSteps', 'masterDsp', 'channelMixed', 'anyChannelMixed', 'mixBuffer']);

/**
 * Creates a second player for the same module, which does not affect the playback of the original.
 * Both use the same patterns and waveforms, so the new one must not be used anymore after editing the module.
 */
export function createPlayer(snd: SoundFile, create: (type: number) => SoundFile = type => new SoundFile(type, 0)): SoundFile {
	const player = create(snd.m_nType);
	// Changes the waveform
	const invertsLoops = snd.Patterns.some(pat => pat?.cells.some((v, i, cells) => i % 6 === 3 && v === D.CMD_MODCMDEX && cells[i + 2] >= 0xF0));
	for(const [key, value] of Object.entries(snd)) if(!PLAYBACK_FIELDS.has(key)) (player as unknown as Record<string, unknown>)[key] = value;
	Object.assign(player, {
		ChnSettings: snd.ChnSettings.map(chn => ({ ...chn })),
		Samples: snd.Samples.map(smp => copySample(new ModSample(), smp, invertsLoops)),
		Instruments: snd.Instruments.map(ins => ins && cloneInstrument(ins)),
		m_MixPlugins: snd.m_MixPlugins.slice(),
		m_playBehaviour: snd.m_playBehaviour.slice(),
	});
	if(snd.m_opl) player.m_opl = new OPL(snd.m_nMixingFreq);
	player.setSongFlag(D.SONG_PLAYALLSONGS, false);
	player.resetPlayback();
	return player;
}

/** Starts playing at a position, with the tempo, volume etc. that result from playing the song up to there. */
export function startAt(snd: SoundFile, sequence: number, order: number, row: number): void {
	snd.currentSequence = sequence;
	snd.ResetPlayPos();
	snd.SetCurrentOrder(order);
	if(order || row) snd.GetLength(AdjustMode.SamplePositions, { mode: 'position', order, row, startOrder: 0, startRow: 0 });
	const s = snd.m_PlayState;
	s.m_nCurrentOrder = s.m_nNextOrder = order;
	s.m_nNextRow = row;
	s.m_nTickCount = D.TICKS_ROW_FINISHED;
}

// ---------------------------------------------------------------- Rendering

export interface RenderOptions {
	/** Default: 48000 */
	sampleRate?: number;
	/** Default: as in the current playback */
	interpolation?: Interpolation;
	/** Order list; default: the current one */
	sequence?: number;
	/** Renders only the part from the first to the last order position. */
	orders?: readonly [first: number, last: number];
	/** Number of additional times that the song is played */
	repeatCount?: number;
	/** The song is cut off after this time. */
	maxSeconds?: number;
	/** Renders only one channel (starting at 0). */
	channel?: number;
	/** Renders only one instrument, or sample if the module has no instruments (starting at 1). */
	instrument?: number;
}

const INTERPOLATION: Readonly<Record<Interpolation, number>> = {
	nearest: D.SRCMODE_NEAREST, linear: D.SRCMODE_LINEAR, cubic: D.SRCMODE_CUBIC, sinc: D.SRCMODE_SINC8LP,
};

/** Renders a song step by step, so that long songs do not block the caller. The song must not be edited in the meantime. */
export class SongRenderer {
	readonly sampleRate: number;
	/** Expected number of frames */
	readonly totalFrames: number;
	/** Number of frames that have been rendered */
	frames = 0;
	private readonly snd: SoundFile;
	private readonly orders: readonly [number, number] | null;
	private readonly maxFrames: number;
	private finished = false;

	constructor(source: SoundFile, options: RenderOptions = {}) {
		const snd = this.snd = createPlayer(source), { sampleRate = 48000, sequence = source.currentSequence, orders, repeatCount = 0, maxSeconds = 7 * 24 * 3600, channel, instrument } = options;
		if(!(sampleRate >= 1000 && sampleRate <= 768000)) fail('Invalid sample rate.');
		if(!snd.Sequences[sequence]) fail(`Sequence ${sequence} does not exist.`);
		this.sampleRate = Math.round(sampleRate);
		snd.SetMixingFreq(this.sampleRate);
		if(options.interpolation) snd.srcMode = INTERPOLATION[options.interpolation];
		snd.m_nRepeatCount = Math.max(0, Math.trunc(repeatCount));
		if(channel !== undefined) {
			const flag = snd.m_playBehaviour[D.kST3NoMutedChannels] ? D.CHN_SYNCMUTE : D.CHN_MUTE;
			snd.ChnSettings.forEach((chn, i) => { if(i !== channel) chn.dwFlags |= flag; });
		}
		if(instrument !== undefined) {
			if(snd.m_nInstruments) snd.Instruments.forEach((ins, i) => { if(ins && i !== instrument) ins.dwFlags |= D.INS_MUTE; });
			else snd.Samples.forEach((smp, i) => { if(i !== instrument) smp.uFlags |= D.CHN_MUTE; });
		}
		const { length } = snd.Sequences[sequence];
		this.orders = orders ? [clamp(orders[0], 0, length), clamp(orders[1], 0, length)] : null;
		this.maxFrames = Math.floor(maxSeconds * this.sampleRate);
		startAt(snd, sequence, this.orders?.[0] ?? 0, 0);
		const seconds = this.orders
			? (timeAt(snd, sequence, this.orders[1] + 1) ?? songLength(snd, sequence)) - (timeAt(snd, sequence, this.orders[0]) ?? 0)
			: songLength(snd, sequence) * (snd.m_nRepeatCount + 1);
		this.totalFrames = Math.min(this.maxFrames, Math.max(0, Math.round(Number.isFinite(seconds) ? seconds * this.sampleRate : 0)));
	}

	/** Current position; the last one of the song stays while it fades out. */
	get position(): { order: number; pattern: number; row: number } {
		const { m_nCurrentOrder: order, m_nPattern: pattern, m_nRow: row, m_flags } = this.snd.m_PlayState;
		if(!(m_flags & D.SONG_FADINGSONG)) this.lastPosition = { order, pattern, row };
		return this.lastPosition;
	}
	private lastPosition = { order: 0, pattern: 0, row: 0 };

	/** Renders up to `count` frames of interleaved stereo. Returns null after the end of the song. */
	read(count = 16384): Float32Array | null {
		const { snd, orders } = this, out = new Float32Array(count * 2);
		let done = 0;
		count = Math.min(count, this.maxFrames - this.frames);
		while(done < count && !this.finished) {
			// The position is only known after the first frame of a tick.
			const isNewTick = !snd.m_PlayState.m_nBufferCount, chunk = isNewTick ? 1 : Math.min(count - done, snd.m_PlayState.m_nBufferCount);
			const rendered = snd.render(out.subarray(done * 2, (done + chunk) * 2), chunk);
			const { m_nCurrentOrder: order, m_flags } = snd.m_PlayState;
			if(rendered < chunk || (isNewTick && orders && !(m_flags & D.SONG_FADINGSONG) && (order < orders[0] || order > orders[1]))) this.finished = true;
			else done += rendered;
		}
		this.frames += done;
		if(this.frames >= this.maxFrames) this.finished = true;
		return done ? out.subarray(0, done * 2) : null;
	}
}

const songLength = (snd: SoundFile, sequence: number): number =>
	snd.GetLength(AdjustMode.None, { mode: 'none', sequence, startOrder: 0, startRow: 0 }).at(-1)?.duration ?? 0;
function timeAt(snd: SoundFile, sequence: number, order: number): number | null {
	if(order >= snd.Sequences[sequence].length) return null;
	const result = snd.GetLength(AdjustMode.None, { mode: 'position', order, row: 0, sequence, startOrder: 0, startRow: 0 }).at(-1);
	return result?.targetReached ? result.duration : null;
}

/** Renders a song at once and returns interleaved stereo. */
export function renderSong(snd: SoundFile, options?: RenderOptions): Float32Array {
	const renderer = new SongRenderer(snd, options), chunks: Float32Array[] = [];
	for(let chunk = renderer.read(); chunk; chunk = renderer.read()) chunks.push(chunk);
	const out = new Float32Array(renderer.frames * 2);
	let pos = 0;
	for(const chunk of chunks) {
		out.set(chunk, pos);
		pos += chunk.length;
	}
	return out;
}

/** Scales the samples so that the loudest one has full scale. */
export function normalizeAudio(audio: Float32Array): Float32Array {
	let peak = 0;
	for(const v of audio) peak = Math.max(peak, Math.abs(v));
	if(peak) for(let i = 0; i < audio.length; i++) audio[i] /= peak;
	return audio;
}

/** Renders a song to a WAV file. */
export function renderWav(snd: SoundFile, options: RenderOptions & { format?: 'float32' | 'int16'; normalize?: boolean } = {}): Uint8Array {
	const audio = renderSong(snd, options);
	if(options.normalize) normalizeAudio(audio);
	return encodeWav(audio, options.sampleRate ?? 48000, options.format ?? 'int16');
}

/** Channels or instruments that are worth rendering separately, for use with {@link RenderOptions}. */
export function renderableParts(doc: SongDocument, by: 'channel' | 'instrument'): { index: number; name: string }[] {
	const { snd } = doc;
	if(by === 'channel') {
		const unused = new Set(doc.unusedChannels());
		return snd.ChnSettings.flatMap((chn, index) => (unused.has(index) || chn.dwFlags & D.CHN_MUTE ? [] : [{ index, name: chn.szName }]));
	}
	const used = usedInstruments(snd);
	return [...used].sort((a, b) => a - b).flatMap(index => {
		const object = snd.m_nInstruments ? snd.Instruments[index] : snd.Samples[index].HasSampleData() ? snd.Samples[index] : null;
		return object ? [{ index, name: object.name }] : [];
	});
}

/** Renders (a part of) the song to a sample, which can replace existing patterns to save channels. Returns the index of the sample. */
export function renderToSample(doc: SongDocument, options: RenderOptions = {}): number {
	const { snd } = doc, rate = options.sampleRate ?? 48000, audio = normalizeAudio(renderSong(snd, options)), length = Math.min(audio.length / 2, D.MAX_SAMPLE_LENGTH);
	if(!length) fail('Nothing has been rendered.');
	return doc.edit('Render to Sample', ['sample:count', 'sample:*', 'instrument:count', 'instrument:*'], () => {
		const index = doc.insertSample(), smp = snd.Samples[index];
		smp.name = 'Render To Sample';
		smp.nLength = length;
		smp.uFlags |= D.CHN_16BIT | D.CHN_STEREO;
		if(!smp.allocate()) fail('The sample would be too long.');
		for(let i = 0; i < length * 2; i++) smp.data![smp.start + i] = clamp(Math.round(audio[i] * 32768), -32768, 32767);
		smp.nC5Speed = rate;
		smp.frequencyToTranspose();
		if(snd.m_nInstruments) doc.insertInstrument({ sample: index });
		return index;
	});
}

// ---------------------------------------------------------------- Analysis

/** Numbers in the instrument column of all patterns; those of parameter control events are plugins and not included. */
export function usedInstruments(snd: SoundFile): Set<number> {
	const used = new Set<number>();
	for(const pat of snd.Patterns) pat?.forEach(m => { if(m.instr && m.note !== D.NOTE_PC && m.note !== D.NOTE_PCS) used.add(m.instr); });
	return used;
}

export interface SampleUsage {
	/** Number of frames that are played of each sample, starting with sample 0 (which does not exist); 0 = the sample is not played. */
	playedLength: number[];
	/** Patterns that are never played */
	unplayedPatterns: Set<number>;
}

/** Plays all subsongs to find out how much of every sample is needed. This takes a while; `progress` is called with values from 0 to 1. */
export function analyzeSampleUsage(source: SoundFile, progress?: (part: number) => void): SampleUsage {
	const snd = createPlayer(source), index = new Map(snd.Samples.map((smp, i) => [smp, i]));
	const playedLength = new Array<number>(source.m_nSamples + 1).fill(0);
	const unplayedPatterns = new Set(snd.Patterns.flatMap((pat, i) => (pat ? [i] : [])));
	// Plugins do not influence the samples.
	snd.m_plugins = [];
	snd.m_opl = null;
	snd.srcMode = D.SRCMODE_NEAREST;
	const subsongs = snd.GetAllSubSongs(), total = subsongs.reduce((sum, song) => sum + song.duration, 0) * snd.m_nMixingFreq;
	const buffer = new Float32Array(8192 * 2);
	let done = 0;
	for(const { sequence, startOrder, startRow } of subsongs) {
		snd.resetPlayback();
		snd.m_plugins = [];
		snd.m_opl = null;
		startAt(snd, sequence, startOrder, startRow);
		const state = snd.m_PlayState;
		for(;;) {
			const isNewTick = !state.m_nBufferCount;
			// Render the first frame to process the tick
			const rendered = snd.render(buffer, isNewTick ? 1 : Math.min(state.m_nBufferCount, buffer.length >> 1));
			if(!rendered || state.m_flags & D.SONG_FADINGSONG) break;
			done += rendered;
			unplayedPatterns.delete(state.m_nPattern);
			for(const chn of state.Chn) {
				if(!chn.pModSample) continue;
				const smp = index.get(chn.pModSample) ?? 0;
				if(!smp || smp >= playedLength.length) continue;
				let pos = chn.nLength;
				if(chn.pCurrentSample && !(chn.dwFlags & D.CHN_PINGPONGFLAG)) {
					// Position at the end of the tick
					pos = Math.min(pos, Number(chn.position + (chn.increment < 0n ? 0n : chn.increment * BigInt(state.m_nBufferCount)) >> 32n));
				}
				playedLength[smp] = Math.max(playedLength[smp], pos, 1);
			}
		}
		progress?.(total ? Math.min(1, done / total) : 1);
	}
	return { playedLength, unplayedPatterns };
}
