/** Creates a WAV file from interleaved samples, either as 32-bit floating point or as 16-bit integer with clipping. */
export function encodeWav(samples: Float32Array, sampleRate: number, format: 'float32' | 'int16' = 'float32', channels = 2): Uint8Array {
	const isFloat = format === 'float32', bytes = isFloat ? 4 : 2;
	const dataSize = samples.length * bytes;
	const out = new Uint8Array(44 + dataSize), view = new DataView(out.buffer);
	const tag = (pos: number, s: string): void => { for(let i = 0; i < 4; i++) out[pos + i] = s.charCodeAt(i); };
	tag(0, 'RIFF');
	view.setUint32(4, 36 + dataSize, true);
	tag(8, 'WAVE');
	tag(12, 'fmt ');
	view.setUint32(16, 16, true);
	view.setUint16(20, isFloat ? 3 : 1, true);
	view.setUint16(22, channels, true);
	view.setUint32(24, sampleRate, true);
	view.setUint32(28, sampleRate * channels * bytes, true);
	view.setUint16(32, channels * bytes, true);
	view.setUint16(34, bytes * 8, true);
	tag(36, 'data');
	view.setUint32(40, dataSize, true);
	for(let i = 0, pos = 44; i < samples.length; i++, pos += bytes) {
		if(isFloat) view.setFloat32(pos, samples[i], true);
		else view.setInt16(pos, Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32768))), true);
	}
	return out;
}
