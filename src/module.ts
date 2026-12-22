// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.

import { defaultChannelSettings, PlayState } from './channel.ts';
import { decodeText } from './charset.ts';
import * as D from './defs.ts';
import type { DspOptions } from './dsp/masterdsp.ts';
import { AdjustMode, getLength, type LengthResult, type LengthTarget } from './length.ts';
import { unpackContainer } from './loaders/containers.ts';
import { LOADERS } from './loaders/index.ts';
import type { ModuleFactory } from './loaders/types.ts';
import { upgradeModule } from './loaders/upgrade.ts';
import { Player } from './player.ts';

const DEFAULT_SAMPLE_RATE = 48000;

/** The complete engine, corresponding to upstream's CSoundFile. {@link Module} is the friendlier interface to it. */
export class SoundFile extends Player {
	setNumChannels(count: number): void {
		count = Math.min(count, D.MAX_BASECHANNELS);
		this.ChnSettings.length = Math.min(this.ChnSettings.length, count);
		while(this.ChnSettings.length < count) this.ChnSettings.push(defaultChannelSettings());
	}

	/** Removes a pattern from the order list and adjusts position jumps and the restart position. */
	removePatternFromOrder(pat: number): void {
		const { orders } = this.Order;
		const length = this.Order.lengthTailTrimmed();
		const newPosition: number[] = [];
		let removed = 0;
		for(let i = 0; i < length; i++) {
			newPosition[i] = i - removed;
			if(orders[i] === pat) removed++;
		}
		if(!removed) return;
		orders.splice(0, orders.length, ...orders.filter(o => o !== pat));
		// Patterns that are used several times are adjusted several times.
		for(const index of orders) {
			this.Patterns[index]?.forEach(m => {
				if(m.command === D.CMD_POSITIONJUMP) m.param = newPosition[m.param] ?? m.param;
			});
		}
		this.Order.restartPos = newPosition[this.Order.restartPos] ?? this.Order.restartPos;
	}

	/** See {@link getLength}. */
	GetLength(adjustMode: number, target: LengthTarget = { mode: 'none' }): LengthResult[] {
		return getLength(this, adjustMode, target);
	}

	/** Finds all parts of all sequences that are not played by just starting at the beginning. */
	GetAllSubSongs(): (LengthResult & { sequence: number })[] {
		// The result does not depend on the current playback state or sample rate.
		const { m_PlayState, m_nMixingFreq } = this;
		this.m_PlayState = new PlayState();
		this.m_nMixingFreq = DEFAULT_SAMPLE_RATE;
		try {
			return this.Sequences.flatMap((_, sequence) => this.GetLength(AdjustMode.None, { mode: 'allSubsongs', sequence }).map(song => ({ ...song, sequence })));
		} finally {
			this.m_PlayState = m_PlayState;
			this.m_nMixingFreq = m_nMixingFreq;
		}
	}
}

/** Resampling filters. `sinc` (8 taps with a low-pass filter when downsampling) is the default of libopenmpt. */
export type Interpolation = 'nearest' | 'linear' | 'cubic' | 'sinc';

export interface ModuleOptions {
	/** Output sample rate in Hz. Default: 48000 */
	sampleRate?: number;
	interpolation?: Interpolation;
	/** Stereo separation in percent, 0 to 200. Default: 100 */
	stereoSeparation?: number;
	/** How often the song is repeated after its end; -1 repeats forever. Default: 0 */
	repeatCount?: number;
	/** Additional effects on the output. Default: none */
	dsp?: DspOptions;
}

export interface ModuleMetadata {
	/** File extension of the format, like 'xm'. */
	type: string;
	/** Name of the file format, including its version. */
	format: string;
	/** Program that wrote the file, as far as it is known. */
	tracker: string;
	/** File extension of the compression or package format around the module, or empty. */
	container: string;
	title: string;
	artist: string;
	message: string;
}

export interface Position {
	order: number;
	pattern: number;
	row: number;
	/** Tempo in the unit used by the tracker, which is usually BPM. */
	tempo: number;
	/** Ticks per row. */
	speed: number;
}

/** A part of the module that can be played independently. */
export interface Subsong {
	name: string;
	/** Duration in seconds of playing it once; infinite if its pattern loops are too complex to calculate it. */
	duration: number;
	/** Index of the order list */
	sequence: number;
	startOrder: number;
	startRow: number;
	/** Where playback continues when the subsong is repeated */
	restartOrder: number;
	restartRow: number;
}

/** Selects all subsongs, which are then played one after the other. */
const ALL_SUBSONGS = -1;

const INTERPOLATION: Readonly<Record<Interpolation, number>> = {
	nearest: D.SRCMODE_NEAREST, linear: D.SRCMODE_LINEAR, cubic: D.SRCMODE_CUBIC, sinc: D.SRCMODE_SINC8LP,
};

/** A loaded module that can be rendered to stereo PCM. */
export class Module {
	/** The underlying engine, with access to patterns, samples and instruments. */
	readonly soundFile: SoundFile;
	private cachedSubsongs: Subsong[] | null = null;
	private currentSubsong = 0;
	private currentSeconds = 0;

	/** Loads a module file of any supported format. Throws if the data is not a supported module. */
	constructor(data: Uint8Array | ArrayBuffer, options: ModuleOptions = {}) {
		// Subclasses such as Buffer in Node.js behave differently
		const bytes = data instanceof Uint8Array ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
		const sampleRate = options.sampleRate ?? DEFAULT_SAMPLE_RATE;
		if(!Number.isInteger(sampleRate) || sampleRate < 1000 || sampleRate > 768000) throw new RangeError(`Invalid sample rate: ${sampleRate}`);
		const container = unpackContainer(bytes);
		const create: ModuleFactory = (type, numChannels) => new SoundFile(type, numChannels);
		let snd: SoundFile | null = null;
		for(const load of LOADERS) {
			snd = load(container?.data ?? bytes, create);
			if(snd) break;
		}
		if(!snd) throw new Error('Not a supported module file');
		const loaded = snd;
		if(container) loaded.containerType ||= container.type;
		loaded.finishLoading(() => upgradeModule(loaded));
		if(loaded.currentSequence) {
			// Playback always starts with the first sequence, but using the tempo and speed of the one that was last edited.
			loaded.currentSequence = 0;
			loaded.m_visitedRows.initialize();
		}
		loaded.SetMixingFreq(sampleRate);
		this.soundFile = loaded;
		this.interpolation = options.interpolation ?? 'sinc';
		this.stereoSeparation = options.stereoSeparation ?? 100;
		this.repeatCount = options.repeatCount ?? 0;
		if(options.dsp) this.setDsp(options.dsp);
	}

	get sampleRate(): number { return this.soundFile.m_nMixingFreq; }

	set interpolation(mode: Interpolation) {
		if(!(mode in INTERPOLATION)) throw new RangeError(`Invalid interpolation: ${mode}`);
		this.soundFile.srcMode = INTERPOLATION[mode];
	}
	get interpolation(): Interpolation {
		return (Object.keys(INTERPOLATION) as Interpolation[]).find(k => INTERPOLATION[k] === this.soundFile.srcMode)!;
	}

	set stereoSeparation(percent: number) {
		if(!(percent >= 0 && percent <= 200)) throw new RangeError(`Invalid stereo separation: ${percent}`);
		this.soundFile.stereoSeparation = Math.trunc((percent * 128) / 100);
	}
	get stereoSeparation(): number { return (this.soundFile.stereoSeparation * 100) / 128; }

	/** Enables the given effects on the output and disables all others. */
	setDsp(options: DspOptions): void { this.soundFile.setDsp(options); }

	set repeatCount(count: number) { this.soundFile.m_nRepeatCount = Math.trunc(count); }
	get repeatCount(): number { return this.soundFile.m_nRepeatCount; }

	get metadata(): ModuleMetadata {
		const snd = this.soundFile, text = (s: string): string => decodeText(s, snd.charset);
		return {
			type: snd.formatType, format: snd.formatName, tracker: snd.trackerName, container: snd.containerType,
			title: text(snd.m_songName), artist: snd.m_songArtist, message: text(snd.m_songMessage),
		};
	}
	get numChannels(): number { return this.soundFile.GetNumChannels(); }
	get sampleNames(): string[] {
		return this.soundFile.Samples.slice(1, this.soundFile.m_nSamples + 1).map(s => decodeText(s.name, this.soundFile.charset));
	}
	get instrumentNames(): string[] {
		return this.soundFile.Instruments.slice(1, this.soundFile.m_nInstruments + 1).map(i => decodeText(i?.name ?? '', this.soundFile.charset));
	}

	/** All subsongs. Most modules only have one. */
	get subsongs(): readonly Subsong[] {
		const snd = this.soundFile;
		return this.cachedSubsongs ??= snd.GetAllSubSongs().map(({ duration, sequence, startOrder, startRow, restartOrder, restartRow }) => {
			const order = snd.Sequences[sequence];
			const name = order.name || decodeText(snd.Patterns[order.at(startOrder)]?.name ?? '', snd.charset);
			return { name, duration, sequence, startOrder, startRow, restartOrder, restartRow };
		});
	}
	/** Index of the selected subsong, or -1 if all of them are played. */
	get selectedSubsong(): number { return this.currentSubsong; }

	/** Jumps to the start of a subsong. With -1, all of them are played one after the other. */
	selectSubsong(index: number): void {
		const song = this.subsongs[index === ALL_SUBSONGS ? 0 : index];
		if(!song) throw new RangeError(`Invalid subsong: ${index}`);
		this.currentSubsong = index;
		this.soundFile.setSongFlag(D.SONG_PLAYALLSONGS, index === ALL_SUBSONGS);
		this.soundFile.currentSequence = song.sequence;
		this.seekTo(song.startOrder, song.startRow);
		this.currentSeconds = 0;
	}

	/** Duration in seconds of playing the selected subsong(s) once. */
	get duration(): number {
		if(this.currentSubsong === ALL_SUBSONGS) return this.subsongs.reduce((sum, song) => sum + song.duration, 0);
		return this.subsongs[this.currentSubsong].duration;
	}

	get position(): Position {
		const s = this.soundFile.m_PlayState;
		return { order: s.m_nCurrentOrder, pattern: s.m_nPattern, row: s.m_nRow, tempo: s.m_nMusicTempo / D.TEMPO_FRACT, speed: s.m_nMusicSpeed };
	}

	/**
	 * Renders up to `frames` frames of interleaved stereo. The result is shorter only at the end of the song,
	 * and empty after it. Values can exceed the range from -1 to 1.
	 */
	read(frames: number): Float32Array {
		const out = new Float32Array(frames * 2);
		const rendered = this.readInto(out);
		return rendered === frames ? out : out.subarray(0, rendered * 2);
	}

	/** Renders into an existing buffer of interleaved stereo and returns the number of frames written. */
	readInto(out: Float32Array): number {
		const rendered = this.soundFile.render(out, out.length >> 1);
		this.currentSeconds += rendered / this.sampleRate;
		return rendered;
	}

	/** Playback time in seconds since the start of the subsong. It continues to increase when the song is repeated. */
	get positionSeconds(): number { return this.currentSeconds; }

	/** Restarts from the beginning, with everything reset to the state after loading. */
	rewind(): void {
		const song = this.currentSubsong > 0 ? this.subsongs[this.currentSubsong] : null;
		this.soundFile.currentSequence = song?.sequence ?? 0;
		this.soundFile.resetPlayback();
		if(song) this.seekTo(song.startOrder, song.startRow);
		this.currentSeconds = 0;
	}

	/**
	 * Continues playback at the first row that starts at or after the given time and returns the time of this row.
	 * Beyond the end of the song, this is the last row.
	 * The song is not really played up to there, so notes from previous patterns only sound approximately like in continuous playback.
	 */
	seek(seconds: number): number {
		const snd = this.soundFile, { subsongs } = this;
		seconds = Math.max(0, seconds) || 0;
		let song = subsongs[this.currentSubsong], base = 0;
		if(this.currentSubsong === ALL_SUBSONGS) {
			// Find out which subsong this time belongs to.
			let index = 0;
			while(index < subsongs.length && base + subsongs[index].duration <= seconds) base += subsongs[index++].duration;
			song = subsongs[Math.min(index, subsongs.length - 1)];
			seconds -= base;
		}
		const { sequence, startOrder, startRow } = song;
		snd.SetCurrentOrder(startOrder);
		const result = snd.GetLength(AdjustMode.SamplePositions, { mode: 'seconds', seconds, sequence, startOrder, startRow }).at(-1)!;
		const s = snd.m_PlayState;
		s.m_nNextOrder = s.m_nCurrentOrder = result.targetReached ? result.restartOrder : result.endOrder;
		s.m_nNextRow = result.targetReached ? result.restartRow : result.endRow;
		s.m_nTickCount = D.TICKS_ROW_FINISHED;
		return this.currentSeconds = base + result.duration;
	}

	/**
	 * Continues playback at a row of the current sequence and returns its time in seconds.
	 * An invalid position is ignored. Any other than the selected subsong may be reached by this without selecting it.
	 */
	seekTo(order: number, row = 0): number {
		const snd = this.soundFile, sequence = snd.Order;
		if(!(order >= 0 && order < sequence.lengthTailTrimmed())) return this.currentSeconds;
		const pat = sequence.at(order);
		if(pat >= snd.Patterns.length) row = 0;
		else if(!(row >= 0 && row < (snd.Patterns[pat]?.numRows ?? 0))) return this.currentSeconds;
		const s = snd.m_PlayState;
		s.m_nCurrentOrder = order;
		snd.SetCurrentOrder(order);
		s.m_nNextRow = row;
		s.m_nTickCount = D.TICKS_ROW_FINISHED;
		return this.currentSeconds = snd.GetLength(AdjustMode.SamplePositions, { mode: 'position', order, row }).at(-1)!.duration;
	}

	/** Time in seconds at which a row of the current sequence is played for the first time, or null if it is never played. */
	timeAt(order: number, row = 0): number | null {
		const result = this.soundFile.GetLength(AdjustMode.None, { mode: 'position', order, row }).at(-1)!;
		return result.targetReached ? result.duration : null;
	}
}
