// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Draws the waveform and spectrogram of a module as a PNG image.

import { crc32, deflateSync } from 'node:zlib';
import { fft } from './analyze.ts';

/** Creates a PNG file from RGB pixels. */
export function encodePng(width: number, height: number, rgb: Uint8Array): Uint8Array {
	const rows = new Uint8Array(height * (width * 3 + 1));
	for(let y = 0; y < height; y++) rows.set(rgb.subarray(y * width * 3, (y + 1) * width * 3), y * (width * 3 + 1) + 1);
	const chunk = (type: string, data: Uint8Array): Buffer => {
		const body = Buffer.concat([Buffer.from(type, 'latin1'), data]), out = Buffer.alloc(body.length + 8);
		out.writeUInt32BE(data.length, 0);
		body.copy(out, 4);
		out.writeUInt32BE(crc32(body), body.length + 4);
		return out;
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header.set([8, 2, 0, 0, 0], 8);
	return Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', new Uint8Array(0))]);
}

const FFT_SIZE = 4096, WAVE_HEIGHT = 160, SPECTRUM_HEIGHT = 480, GAP = 8;
const COLORS = [[8, 8, 20], [70, 20, 110], [190, 50, 90], [250, 150, 50], [255, 250, 200]];

/** The upper part has the waveform, the lower one the spectrogram with a logarithmic frequency axis from 30 Hz to 20 kHz (-90 to 0 dB). */
export function drawAudio(audio: Float32Array, sampleRate: number, width = 1200): Uint8Array {
	const height = WAVE_HEIGHT + GAP + SPECTRUM_HEIGHT, rgb = new Uint8Array(width * height * 3).fill(8), frames = audio.length / 2, perColumn = frames / width;
	const set = (x: number, y: number, color: readonly number[]): void => { rgb.set(color, (y * width + x) * 3); };
	const window = Float64Array.from({ length: FFT_SIZE }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FFT_SIZE));
	const top = Math.min(20000, sampleRate / 2), frequency = (y: number): number => 30 * (top / 30) ** (1 - y / SPECTRUM_HEIGHT);
	for(let x = 0; x < width; x++) {
		const first = Math.floor(x * perColumn), last = Math.max(first + 1, Math.floor((x + 1) * perColumn));
		let min = 0, max = 0;
		for(let i = first; i < last && i < frames; i++) {
			const v = (audio[i * 2] + audio[i * 2 + 1]) / 2;
			min = Math.min(min, v);
			max = Math.max(max, v);
		}
		const middle = WAVE_HEIGHT / 2, line = (v: number): number => Math.max(0, Math.min(WAVE_HEIGHT - 1, Math.round(middle - v * middle)));
		for(let y = line(max); y <= line(min); y++) set(x, y, max > 1 || min < -1 ? [255, 90, 90] : [110, 190, 255]);

		const re = new Float64Array(FFT_SIZE), im = new Float64Array(FFT_SIZE), start = Math.floor((first + last - FFT_SIZE) / 2);
		for(let i = 0; i < FFT_SIZE; i++) {
			const pos = (start + i) * 2;
			if(pos >= 0 && pos < audio.length) re[i] = (audio[pos] + audio[pos + 1]) * window[i];
		}
		fft(re, im);
		for(let y = 0; y < SPECTRUM_HEIGHT; y++) {
			const low = Math.floor((frequency(y + 1) * FFT_SIZE) / sampleRate), high = Math.max(low + 1, Math.floor((frequency(y) * FFT_SIZE) / sampleRate));
			let peak = 0;
			for(let bin = low; bin < high && bin < FFT_SIZE / 2; bin++) peak = Math.max(peak, re[bin] ** 2 + im[bin] ** 2);
			// A sine with full scale has an amplitude of a quarter of the size, twice for both channels.
			const level = Math.max(0, Math.min(1, 1 + (10 * Math.log10(peak + 1e-30) - 20 * Math.log10(FFT_SIZE / 2)) / 90)) * (COLORS.length - 1);
			const index = Math.min(COLORS.length - 2, Math.floor(level)), part = level - index;
			set(x, WAVE_HEIGHT + GAP + y, COLORS[index].map((c, i) => c + (COLORS[index + 1][i] - c) * part));
		}
	}
	return encodePng(width, height, rgb);
}
