// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Plays the audio that the main thread has rendered. This file runs in the AudioWorkletGlobalScope, so it cannot import anything.

declare const currentTime: number;
declare class AudioWorkletProcessor { readonly port: MessagePort }
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void;

/** Interleaved stereo, or a command: `flush` drops everything that is still waiting, and `end` announces that nothing will follow for now. */
export type ToWorklet = Float32Array | 'flush' | 'end';
/** Number of frames that have been played, and when. `underruns` counts how often the main thread has been too late. */
export interface FromWorklet { played: number; time: number; underruns: number }

const REPORT_INTERVAL = 4;
/** Length of the fade that avoids clicks when the sound is cut off, in frames */
const FADE = 128;

class Output extends AudioWorkletProcessor {
	private queue: Float32Array[] = [];
	private offset = 0;
	private received = 0;
	private played = 0;
	private underruns = 0;
	private expectsMore = false;
	private isRunning = false;
	private blocks = 0;
	private last: [number, number] = [0, 0];
	private fade = 0;

	constructor() {
		super();
		this.port.onmessage = ({ data }: MessageEvent<ToWorklet>) => {
			if(data === 'flush') {
				this.queue.length = this.offset = 0;
				this.played = this.received;
				this.fade = FADE;
				this.expectsMore = false;
				this.report();
			} else if(data === 'end') {
				this.expectsMore = false;
			} else {
				this.queue.push(data);
				this.received += data.length / 2;
				this.expectsMore = this.isRunning = true;
			}
		};
	}

	private report(): void {
		this.port.postMessage({ played: this.played, time: currentTime, underruns: this.underruns } satisfies FromWorklet);
	}

	process(_inputs: Float32Array[][], [output]: Float32Array[][]): boolean {
		const left = output[0], right = output[1] ?? left;
		let i = 0;
		while(i < left.length && this.queue.length) {
			const [chunk] = this.queue, count = Math.min(left.length - i, chunk.length / 2 - this.offset);
			for(let j = 0; j < count; j++, i++) {
				left[i] = chunk[(this.offset + j) * 2];
				right[i] = chunk[(this.offset + j) * 2 + 1];
			}
			this.offset += count;
			this.played += count;
			if(this.offset * 2 >= chunk.length) {
				this.queue.shift();
				this.offset = 0;
			}
		}
		if(i) {
			this.last = [left[i - 1], right[i - 1]];
			this.fade = FADE;
		}
		if(i < left.length && this.isRunning) {
			if(this.expectsMore) this.underruns++;
			this.isRunning = false;
			this.report();
		}
		for(; i < left.length && this.fade > 0; i++, this.fade--) {
			left[i] = (this.last[0] * this.fade) / FADE;
			right[i] = (this.last[1] * this.fade) / FADE;
		}
		if(++this.blocks % REPORT_INTERVAL === 0 && this.isRunning) this.report();
		return true;
	}
}

registerProcessor('openmpt-output', Output);
