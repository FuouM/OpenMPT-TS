// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Playback and note previews, based on CMainFrame::PlayMod and CModDoc::PlayNote.

import { ResetFlags } from '../src/channel.ts';
import * as D from '../src/defs.ts';
import { startAt } from '../src/editor/index.ts';
import type { ModInstrument } from '../src/instrument.ts';
import { isNote } from '../src/modcommand.ts';
import type { SoundFile } from '../src/index.ts';
import type { ModSample } from '../src/sample.ts';
import { ModSequence } from '../src/sequence.ts';
import type { FromWorklet, ToWorklet } from './worklet.ts';

export const SAMPLE_RATE = 48000;
const BLOCK_SIZE = 512;
/** How far the rendering is ahead of the output in seconds. It increases if the main thread is too slow. */
const MIN_LEAD = 0.05, MAX_LEAD = 0.25, BACKGROUND_LEAD = 0.6;
const SILENCE = 1e-5;

export type PlayMode = 'stopped' | 'song' | 'pattern' | 'row';

/** State of the song at the start of a tick */
export interface PlayPosition {
	/** Number of frames that have been rendered before it */
	frame: number;
	mode: PlayMode;
	order: number;
	pattern: number;
	row: number;
	tick: number;
	ticksPerRow: number;
	tempo: number;
	speed: number;
	seconds: number;
	/** Left and right volume of each channel, 0 to 255 */
	vu: Uint8Array;
	voices: number;
}
/** A playing note, for the cursors in the sample and instrument editors */
export interface PlayingNote {
	sample: ModSample;
	instrument: ModInstrument | null;
	position: number;
	envelopes: readonly [volume: number, panning: number, pitch: number];
}

export interface PreviewOptions {
	/** Instrument, or sample in modules without instruments */
	instr?: number;
	/** Plays a sample directly. */
	sample?: number;
	/** 0 to 256 */
	volume?: number;
	/** Channel whose plugin is used */
	channel?: number;
	/** Start position in frames */
	offset?: number;
}

export interface PlayOptions {
	mode: 'song' | 'pattern' | 'row';
	order: number;
	pattern: number;
	row: number;
}

/** Runs the engine for the current module. Everything is rendered from the module that is being edited, so that changes are audible immediately. */
export class Playback {
	mode: PlayMode = 'stopped';
	/** Called when the song starts, ends or is stopped */
	onStateChange: () => void = () => {};
	/** Called with every block that is sent to the output, for tests */
	onRender: ((block: Float32Array) => void) | null = null;
	/** Portion of the available time that is needed for rendering */
	load = 0;
	/** Highest absolute values since the last call of {@link takePeaks} */
	private peaks: [number, number] = [0, 0];
	context: AudioContext | null = null;
	output: AudioWorkletNode | null = null;
	private gain: GainNode | null = null;
	private starting: Promise<void> | null = null;

	private snd: SoundFile | null = null;
	private originalProcessRow: () => boolean = () => false;
	/** Order list with a single item for playing a pattern repeatedly */
	private loopSequence: ModSequence | null = null;
	private loopOrder = 0;
	private repeats = true;
	private startSeconds = 0;
	private volumeValue = 1;

	private rendered = 0;
	private report: FromWorklet = { played: 0, time: 0, underruns: 0 };
	private lead = MIN_LEAD;
	private streaming = false;
	private silentFrames = 0;
	private positions: PlayPosition[] = [];
	private current: PlayPosition | null = null;

	// ---------------------------------------------------------------- Module

	/** Selects the module to be played. The current one is stopped. */
	attach(snd: SoundFile): void {
		this.stop();
		this.snd = snd;
		snd.SetMixingFreq(SAMPLE_RATE);
		snd.setSongFlag(D.SONG_PLAYALLSONGS, false);
		this.originalProcessRow = snd['ProcessRow'];
		// Not enumerable, so that it does not affect copies of the module for exporting it.
		Object.defineProperty(snd, 'ProcessRow', { value: () => this.processRow(), configurable: true });
		snd.m_PlayState.m_flags |= D.SONG_PAUSED;
	}

	/** Runs a function while the order list only contains the repeated pattern. */
	private withSequence<T>(fn: () => T): T {
		const snd = this.snd!, { Sequences, currentSequence } = snd, original = Sequences[currentSequence];
		if(!this.loopSequence) return fn();
		Sequences[currentSequence] = this.loopSequence;
		try {
			return fn();
		} finally {
			Sequences[currentSequence] = original;
		}
	}

	/** While the song is paused, only the notes that are already playing continue. */
	private processRow(): boolean {
		const snd = this.snd!, s = snd.m_PlayState;
		if(s.m_flags & D.SONG_PAUSED) {
			s.m_nTickCount = 0;
			s.m_nMusicSpeed ||= 6;
			s.m_nMusicTempo ||= 125 * D.TEMPO_FRACT;
			return true;
		}
		const result = this.withSequence(() => this.originalProcessRow.call(snd));
		if(result && this.mode === 'row' && s.m_nTickCount >= s.TicksOnRow() - 1) s.m_flags |= D.SONG_PAUSED;
		return result;
	}

	// ---------------------------------------------------------------- Song

	get isPlaying(): boolean { return this.mode === 'song' || this.mode === 'pattern'; }
	/** Whether the song starts again after its end */
	get repeat(): boolean { return this.repeats; }
	set repeat(on: boolean) {
		this.repeats = on;
		if(this.snd && this.mode === 'song') this.snd.m_nRepeatCount = on ? -1 : 0;
	}
	get volume(): number { return this.volumeValue; }
	set volume(v: number) {
		this.volumeValue = v;
		if(this.gain && this.context) this.gain.gain.setTargetAtTime(v, this.context.currentTime, 0.01);
	}

	/** `seconds` is the time in the song at this position, for the display. */
	play({ mode, order, pattern, row }: PlayOptions, seconds = 0): void {
		const { snd } = this;
		if(!snd) return;
		this.halt();
		if(snd.isPattern(snd.Order.at(order))) startAt(snd, snd.currentSequence, order, row);
		if(mode !== 'song' || !snd.isPattern(snd.Order.at(order))) {
			this.loopSequence = new ModSequence();
			this.loopSequence.orders.push(pattern);
			this.loopOrder = order;
			const s = snd.m_PlayState;
			s.m_nCurrentOrder = s.m_nNextOrder = 0;
			s.m_nNextRow = row;
			s.m_nTickCount = D.TICKS_ROW_FINISHED;
			this.withSequence(() => snd.m_visitedRows.initialize());
		}
		snd.m_nRepeatCount = this.loopSequence || this.repeats ? -1 : 0;
		snd.m_PlayState.m_flags &= ~D.SONG_PAUSED;
		snd.m_PlayState.m_lTotalSampleCount = 0;
		this.startSeconds = seconds;
		this.mode = mode;
		this.onStateChange();
		this.start();
	}

	/** Ends the song and all notes. */
	stop(): void {
		const wasPlaying = this.mode !== 'stopped';
		this.halt();
		if(wasPlaying) this.onStateChange();
	}
	private halt(): void {
		this.mode = 'stopped';
		this.positions = [];
		this.current = null;
		this.streaming = false;
		this.send('flush');
		if(!this.snd) return;
		this.loopSequence = null;
		this.snd.resetPlayback();
		this.snd.m_PlayState.m_flags |= D.SONG_PAUSED;
	}
	/** The song has reached its end. The rest of the audio is still played. */
	private end(): void {
		const snd = this.snd!;
		this.mode = 'stopped';
		this.loopSequence = null;
		snd.resetPlayback();
		snd.m_PlayState.m_flags |= D.SONG_PAUSED;
		this.onStateChange();
	}

	// ---------------------------------------------------------------- Notes

	/** Plays a note independently of the song. Returns the channel that plays it, or -1. */
	noteOn(note: number, { instr = 0, sample = 0, volume, channel = -1, offset = 0 }: PreviewOptions): number {
		const { snd } = this;
		if(!snd || !isNote(note)) return -1;
		const s = snd.m_PlayState, free = snd.GetNNAChannel(D.CHANNELINDEX_INVALID);
		const index = free !== D.CHANNELINDEX_INVALID ? free : snd.GetNumChannels(), chn = s.Chn[index];
		if(!chn) return -1;
		snd['StopOldNNA'](chn, index);
		chn.Reset(ResetFlags.Total, snd, D.CHANNELINDEX_INVALID, D.CHN_MUTE);
		chn.nNewNote = chn.nLastNote = note;
		chn.nVolume = 256;
		if(instr) {
			chn.ResetEnvelopes();
			snd.InstrumentChange(s, index, instr, false, true);
		} else if(sample > 0 && sample <= snd.m_nSamples) {
			const smp = snd.Samples[sample];
			chn.pCurrentSample = smp.HasSampleData();
			chn.pModInstrument = null;
			chn.pModSample = smp;
			chn.nFineTune = smp.nFineTune;
			chn.nC5Speed = smp.nC5Speed;
			chn.nLoopStart = smp.nLoopStart;
			chn.nLoopEnd = smp.nLoopEnd;
			chn.dwFlags = smp.uFlags & (D.CHN_SAMPLEFLAGS & ~D.CHN_MUTE);
			chn.nPan = smp.uFlags & D.CHN_PANNING ? smp.nPan : 128;
			chn.nInsVol = smp.nGlobalVol;
		}
		chn.nFadeOutVol = 0x10000;
		chn.isPreviewNote = true;
		chn.nMasterChn = channel + 1;
		if(chn.dwFlags & D.CHN_ADLIB && chn.pModSample) snd.m_opl?.Patch(index, chn.pModSample.adlib);
		snd.NoteChange(chn, note, false, true, true, index);
		if(volume !== undefined) chn.nVolume = Math.min(volume, 256);
		if(offset > 0 && chn.pModSample) {
			chn.setPos(offset);
			if(chn.nLoopEnd < offset) chn.nLength = chn.nLoopEnd = chn.pModSample.nLength;
		}
		// A previous note in the same channel may still be in the list of channels to be mixed.
		const mixed = s.ChnMix.subarray(0, snd['m_nMixChannels']).filter(i => i !== index);
		s.ChnMix.set(mixed);
		snd['m_nMixChannels'] = mixed.length;
		this.start();
		return index;
	}

	/** Releases a note that has been started with {@link noteOn}. */
	noteOff(note: number, index: number): void {
		const { snd } = this, chn = snd?.m_PlayState.Chn[index];
		if(!snd || !chn?.isPreviewNote || chn.nNewNote !== note || chn.dwFlags & D.CHN_KEYOFF) return;
		snd.KeyOff(chn);
		if(!snd.m_nInstruments || !chn.pModInstrument) {
			chn.dwFlags &= ~(D.CHN_LOOP | D.CHN_PINGPONGFLAG);
			// Without an envelope, the note would continue until the end of the sample.
			chn.dwFlags |= D.CHN_NOTEFADE;
			chn.nFadeOutVol = 0;
		} else if(!chn.pModInstrument.nFadeOut) {
			chn.nFadeOutVol = 0;
		} else {
			chn.dwFlags |= D.CHN_NOTEFADE;
		}
		if(chn.dwFlags & D.CHN_ADLIB) snd.m_opl?.NoteOff(index);
	}

	// ---------------------------------------------------------------- Output

	/** Creates the audio output, which browsers only allow after the user has clicked or pressed a key. */
	private async createOutput(): Promise<void> {
		const context = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' });
		if(!context.audioWorklet) throw new Error('This browser only plays audio on pages that are served over HTTPS or from localhost.');
		await context.audioWorklet.addModule(new URL('./worklet.js', import.meta.url));
		const output = new AudioWorkletNode(context, 'openmpt-output', { numberOfInputs: 0, outputChannelCount: [2] });
		output.port.onmessage = ({ data }: MessageEvent<FromWorklet>) => {
			if(data.underruns > this.report.underruns) this.lead = Math.min(this.lead * 1.5, MAX_LEAD);
			this.report = data;
			this.pump();
		};
		const gain = new GainNode(context, { gain: this.volumeValue });
		output.connect(gain).connect(context.destination);
		[this.context, this.output, this.gain] = [context, output, gain];
	}
	/** Called if the audio output is not available */
	onError: (message: string) => void = () => {};

	private start(): void {
		this.silentFrames = 0;
		if(!this.streaming) {
			this.streaming = true;
			this.rendered = Math.max(this.rendered, this.report.played);
		}
		if(this.output) {
			if(this.context!.state !== 'running') void this.context!.resume();
			this.pump();
			return;
		}
		this.starting ??= this.createOutput().then(() => this.start(), (e: unknown) => {
			this.starting = null;
			this.stop();
			this.onError(`The audio output could not be started. ${(e as Error).message}`);
		});
	}
	private send(message: ToWorklet): void {
		this.output?.port.postMessage(message, message instanceof Float32Array ? [message.buffer] : []);
		if(message === 'flush') this.report = { ...this.report, played: this.rendered };
	}

	private pump(): void {
		if(!this.streaming || !this.snd || !this.output) return;
		const lead = (document.hidden ? BACKGROUND_LEAD : this.lead) * SAMPLE_RATE, start = performance.now(), first = this.rendered;
		while(this.streaming && this.rendered - this.report.played < lead) this.send(this.render());
		if(!this.streaming) this.send('end');
		const frames = this.rendered - first;
		if(frames) this.load += ((performance.now() - start) / ((frames / SAMPLE_RATE) * 1000) - this.load) * 0.1;
	}

	/** Renders more than usual before an operation that takes a while. */
	bufferAhead(): void {
		const { lead } = this;
		this.lead = MAX_LEAD;
		this.pump();
		this.lead = lead;
	}

	private render(): Float32Array {
		const snd = this.snd!, block = new Float32Array(BLOCK_SIZE * 2);
		for(let done = 0; done < BLOCK_SIZE;) {
			const s = snd.m_PlayState, isNewTick = !s.m_nBufferCount;
			if(!snd['prepareTick']()) {
				// A song that is stopped here can still have a preview note in the rest of the block.
				this.end();
				continue;
			}
			if(isNewTick) this.addPosition(this.rendered + done);
			const count = Math.min(BLOCK_SIZE - done, s.m_nBufferCount);
			const frames = snd.render(block.subarray(done * 2, (done + count) * 2), count);
			done += frames || count;
		}
		this.rendered += BLOCK_SIZE;
		let isSilent = true;
		for(let i = 0; i < block.length; i++) {
			const v = Math.abs(block[i]);
			if(v > this.peaks[i & 1]) this.peaks[i & 1] = v;
			if(v > SILENCE) isSilent = false;
		}
		this.silentFrames = isSilent ? this.silentFrames + BLOCK_SIZE : 0;
		// Plugins may have a delay.
		const isPaused = (snd.m_PlayState.m_flags & D.SONG_PAUSED) !== 0;
		if(isPaused && this.silentFrames > SAMPLE_RATE * (snd.m_plugins.length ? 3 : 0.3)) {
			this.streaming = false;
			if(this.mode === 'row') this.end();
		}
		this.onRender?.(block);
		return block;
	}

	// ---------------------------------------------------------------- Position

	private addPosition(frame: number): void {
		const snd = this.snd!, s = snd.m_PlayState, numChannels = snd.GetNumChannels(), vu = new Uint8Array(numChannels * 2);
		for(let i = 0; i < numChannels; i++) {
			vu[i * 2] = s.Chn[i].nLeftVU;
			vu[i * 2 + 1] = s.Chn[i].nRightVU;
		}
		const isPaused = (s.m_flags & D.SONG_PAUSED) !== 0;
		this.positions.push({
			frame, vu, mode: isPaused && this.mode !== 'row' ? 'stopped' : this.mode, order: this.loopSequence ? this.loopOrder : s.m_nCurrentOrder, pattern: s.m_nPattern, row: s.m_nRow,
			tick: s.m_nTickCount, ticksPerRow: s.TicksOnRow(), tempo: s.m_nMusicTempo / D.TEMPO_FRACT, speed: s.m_nMusicSpeed,
			seconds: this.startSeconds + s.m_lTotalSampleCount / SAMPLE_RATE, voices: snd['m_nMixChannels'],
		});
	}

	/** Frame that is heard at the moment */
	private get audibleFrame(): number {
		const { context, report } = this;
		if(!context) return 0;
		const latency = context.outputLatency || context.baseLatency || 0;
		return report.played + Math.max(0, context.currentTime - report.time - latency) * SAMPLE_RATE;
	}
	/** What is heard at the moment, or null if nothing is playing. */
	position(): PlayPosition | null {
		const frame = this.audibleFrame;
		while(this.positions.length && this.positions[0].frame <= frame) this.current = this.positions.shift()!;
		if(!this.streaming && !this.positions.length && frame >= this.rendered) this.current = null;
		return this.current;
	}
	takePeaks(): [number, number] {
		const { peaks } = this;
		this.peaks = [0, 0];
		return peaks;
	}
	/** Notes that are being rendered */
	notes(): PlayingNote[] {
		const { snd } = this;
		if(!snd || !this.streaming) return [];
		return snd.m_PlayState.Chn.flatMap(chn => (chn.pModSample && chn.nLength && chn.pCurrentSample ? [{
			sample: chn.pModSample, instrument: chn.pModInstrument, position: chn.posUInt(),
			envelopes: [chn.VolEnv.nEnvPosition, chn.PanEnv.nEnvPosition, chn.PitchEnv.nEnvPosition] as const,
		}] : []));
	}
}
