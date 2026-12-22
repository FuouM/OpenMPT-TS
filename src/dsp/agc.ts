// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of sounddsp/AGC.cpp.

const PRECISION = 10, UNITY = 1 << PRECISION;
const LIMIT = 0x08100000;

/** Automatic gain control: turns the volume down when the output clips and slowly up again afterwards. */
export class AutomaticGainControl {
	private gain = UNITY;
	private recoverCount = 0;
	private timeout = 0;

	initialize(reset: boolean, mixingFreq: number): void {
		if(reset) {
			this.gain = UNITY;
			this.recoverCount = 0;
		}
		this.timeout = mixingFreq >>> (PRECISION - 8 + 1);
	}

	process(buffer: Int32Array, count: number): void {
		let gain = this.gain;
		for(let i = 0; i < count * 2; i += 2) {
			// The products stay below 2^53
			const left = buffer[i] = Math.floor((buffer[i] * gain) / UNITY);
			const right = buffer[i + 1] = Math.floor((buffer[i + 1] * gain) / UNITY);
			if(Math.abs(left) > LIMIT || Math.abs(right) > LIMIT) gain--;
		}
		if(gain >= this.gain && this.gain < UNITY) {
			this.recoverCount += count;
			if(this.recoverCount >= this.timeout) {
				this.recoverCount = 0;
				this.gain++;
			}
		} else {
			this.gain = gain;
			this.recoverCount = 0;
		}
	}
}
