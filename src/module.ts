// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.

import { defaultChannelSettings } from './channel.ts';
import { decodeText } from './charset.ts';
import * as D from './defs.ts';
import { unpackContainer } from './loaders/containers.ts';
import { LOADERS } from './loaders/index.ts';
import type { ModuleFactory } from './loaders/types.ts';
import { upgradeModule } from './loaders/upgrade.ts';
import { Player } from './player.ts';


/** Songs that do not end by themselves within this time are cut off when measuring their duration. */
const MAX_DURATION_SECONDS = 24 * 60 * 60;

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

	/** Plays through the song without rendering anything and returns its duration in seconds. */
	measureDuration(): number {
		return this.withFreshState(() => {
			const limit = MAX_DURATION_SECONDS * this.m_nMixingFreq;
			let total = 0;
			for(let frames = this.processTickOnly(); frames > 0 && total < limit; frames = this.processTickOnly()) total += frames;
			return total / this.m_nMixingFreq;
		});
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
}

export interface ModuleMetadata {
	/** File extension of the format, like 'xm'. */
	type: string;
	/** Name of the file format, including its version. */
	format: string;
	/** Program that wrote the file, as far as it is known. */
	tracker: string;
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

const INTERPOLATION: Readonly<Record<Interpolation, number>> = {
	nearest: D.SRCMODE_NEAREST, linear: D.SRCMODE_LINEAR, cubic: D.SRCMODE_CUBIC, sinc: D.SRCMODE_SINC8LP,
};

/** A loaded module that can be rendered to stereo PCM. */
export class Module {
	/** The underlying engine, with access to patterns, samples and instruments. */
	readonly soundFile: SoundFile;
	private cachedDuration = -1;

	/** Loads a module file of any supported format. Throws if the data is not a supported module. */
	constructor(data: Uint8Array | ArrayBuffer, options: ModuleOptions = {}) {
		const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
		const sampleRate = options.sampleRate ?? 48000;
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

	set repeatCount(count: number) { this.soundFile.m_nRepeatCount = Math.trunc(count); }
	get repeatCount(): number { return this.soundFile.m_nRepeatCount; }

	get metadata(): ModuleMetadata {
		const snd = this.soundFile, text = (s: string): string => decodeText(s, snd.charset);
		return {
			type: snd.formatType, format: snd.formatName, tracker: snd.trackerName,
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

	/** Duration in seconds of playing the song once from the start. */
	get duration(): number {
		if(this.cachedDuration < 0) this.cachedDuration = this.soundFile.measureDuration();
		return this.cachedDuration;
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
		const rendered = this.soundFile.render(out, frames);
		return rendered === frames ? out : out.subarray(0, rendered * 2);
	}

	/** Renders into an existing buffer of interleaved stereo and returns the number of frames written. */
	readInto(out: Float32Array): number {
		return this.soundFile.render(out, out.length >> 1);
	}

	/** Restarts from the beginning. */
	rewind(): void { this.seek(0); }

	/**
	 * Continues playback at the tick that contains the given time and returns the start of this tick in seconds.
	 * Everything before it is processed without rendering, so that all channels are in their correct state.
	 */
	seek(seconds: number): number {
		const snd = this.soundFile;
		const repeat = snd.m_nRepeatCount;
		snd.resetPlayback();
		snd.m_nRepeatCount = repeat;
		const target = Math.max(0, seconds) * this.sampleRate;
		return snd.skipTo(target) / this.sampleRate;
	}
}
