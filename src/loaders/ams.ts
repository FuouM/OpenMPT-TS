// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_ams.cpp.
// Extreme's Tracker (AMS 1.x) and Velvet Studio (AMS 2.x). The sample depacker is in sampleio.ts.

import { decodeText, encodeText, type Charset } from '../charset.ts';
import * as D from '../defs.ts';
import { MOD2XMFineTune } from '../effects.ts';
import { type InstrumentEnvelope, ModInstrument } from '../instrument.ts';
import { combineEffects, convertToVolCommand, effectWeight, ModCommand, type Pattern } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { transposeToFrequency } from '../sample.ts';
import { FileReader, muldivr, spacePadded } from '../util.ts';
import { readFixedLineMessage } from './extensions.ts';
import { convertModCommand } from './modtools.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

/** Extended (non-ProTracker) effects 0x10 to 0x2C */
const EXTENDED_EFFECTS: readonly number[] = [
	D.CMD_S3MCMDEX, // Forward / Backward
	D.CMD_PORTAMENTOUP, // Extra fine slide up
	D.CMD_PORTAMENTODOWN, // Extra fine slide down
	D.CMD_RETRIG,
	D.CMD_NONE,
	D.CMD_TONEPORTAVOL, // Toneporta with fine volume slide
	D.CMD_VIBRATOVOL, // Vibrato with fine volume slide
	D.CMD_NONE,
	D.CMD_PANNINGSLIDE,
	D.CMD_NONE,
	D.CMD_VOLUMESLIDE, // Two times finer volume slide than Axx
	D.CMD_NONE,
	D.CMD_CHANNELVOLUME, // Channel volume (0...127)
	D.CMD_PATTERNBREAK, // Long pattern break (in hex)
	D.CMD_S3MCMDEX, // Fine slide commands
	D.CMD_NONE, // Fractional BPM
	D.CMD_KEYOFF, // Key off at tick xx
	D.CMD_PORTAMENTOUP, // Porta up, but uses all octaves (?)
	D.CMD_PORTAMENTODOWN, // Porta down, but uses all octaves (?)
	D.CMD_NONE, D.CMD_NONE, D.CMD_NONE, D.CMD_NONE, D.CMD_NONE, D.CMD_NONE, D.CMD_NONE,
	D.CMD_GLOBALVOLSLIDE,
	D.CMD_NONE,
	D.CMD_GLOBALVOLUME, // Global volume (0...127)
];

function convertProTrackerEffect(m: ModCommand, effect: number, param: number): void {
	convertModCommand(m, effect, param);
	switch(m.command) {
	case D.CMD_PANNING8: // 4-Bit panning
		m.param = (m.param & 0x0F) * 0x11;
		break;
	case D.CMD_VOLUME:
		m.command = D.CMD_NONE;
		m.setVolume(D.VOLCMD_VOLUME, Math.min((m.param + 1) >> 1, 64));
		break;
	case D.CMD_MODCMDEX:
		if(m.param === 0x80) m.command = D.CMD_NONE; // Break sample loop (cut after loop)
		else m.extendedMODtoS3MEffect();
		break;
	}
}

function convertExtendedEffect(m: ModCommand, effect: number, param: number): void {
	m.setEffect(EXTENDED_EFFECTS[effect - 0x10], param);
	switch(effect) {
	case 0x10: // Play sample forwards / backwards
		if(param <= 0x01) m.param = param | 0x9E;
		else m.command = D.CMD_NONE;
		break;
	case 0x11:
	case 0x12: // Extra fine slides
		m.param = Math.min(0x0F, param) | 0xE0;
		break;
	case 0x15:
	case 0x16: // Fine slides
		m.param = (Math.min(0x10, param + 1) >> 1) | 0xF0;
		break;
	case 0x1C: // Adjust channel volume range
		m.param = Math.min((param + 1) >> 1, 64);
		break;
	case 0x1E: { // More fine slides
		const slide = ((param & 0x0F) + 1) >> 1;
		switch(param >> 4) {
		case 0x1: m.setEffect(D.CMD_PORTAMENTOUP, param | 0xF0); break;
		case 0x2: m.setEffect(D.CMD_PORTAMENTODOWN, param | 0xF0); break;
		case 0xA: m.setEffect(D.CMD_VOLUMESLIDE, (slide << 4) | 0x0F); break;
		case 0xB: m.setEffect(D.CMD_VOLUMESLIDE, slide | 0xF0); break;
		default: m.command = D.CMD_NONE;
		}
		break;
	}
	}
}

/** Reads an AMS or AMS2 pattern. At least this part of the format is more or less identical between the two trackers... */
function readAMSPattern(pattern: Pattern, newVersion: boolean, file: FileReader): void {
	const m = new ModCommand(), orig = new ModCommand();
	for(let row = 0; row < pattern.numRows; row++) {
		while(file.canRead(1)) {
			const flags = file.u8();
			if(flags === 0xFF) break; // Empty row
			const chn = flags & 0x1F;
			if(chn < pattern.numChannels) pattern.get(row, chn, m);
			let moreCommands = true;
			if(!(flags & 0x40)) {
				const data = file.u8(), note = data & 0x7F;
				moreCommands = (data & 0x80) !== 0;
				if(note === 1) m.note = D.NOTE_KEYOFF;
				else if(note >= 2 && note <= 121 && newVersion) m.note = note - 2 + D.NOTE_MIN;
				else if(note >= 12 && note <= 108 && !newVersion) m.note = note + 12 + D.NOTE_MIN;
				m.instr = file.u8();
			}
			while(moreCommands) {
				orig.assign(m);
				const command = file.u8(), effect = command & 0x3F;
				moreCommands = (command & 0x80) !== 0;
				if(command & 0x40) {
					// Compressed volume command
					m.setVolume(D.VOLCMD_VOLUME, effect);
					continue;
				}
				m.param = file.u8();
				if(effect < 0x10) convertProTrackerEffect(m, effect, m.param);
				else if(effect < 0x10 + EXTENDED_EFFECTS.length) convertExtendedEffect(m, effect, m.param);

				// Try merging commands first
				const merged = combineEffects([m.command, m.param], [orig.command, orig.param]);
				if(merged) {
					m.setEffect(...merged);
				} else if(effectWeight(orig.command) > effectWeight(m.command)) {
					// Volume column to the rescue!
					if(m.volcmd === D.VOLCMD_NONE) m.setVolume(...convertToVolCommand(m.command, m.param, true));
					m.setEffect(orig.command, orig.param);
				}
			}
			if(chn < pattern.numChannels) pattern.set(row, chn, m);
			if(flags & 0x80) break; // End of row
		}
	}
}

/** Reads a string that is prefixed with its length. Returns null if there is no data left. */
function sizedString(file: FileReader): string | null {
	if(!file.canRead(1)) return null;
	const size = file.u8(), chunk = file.chunk(size);
	return size && !chunk.length ? null : spacePadded(chunk.str(chunk.length));
}
const shortString = (file: FileReader, maxLength: number): string => (sizedString(file) ?? '').slice(0, maxLength - 1);

/** Packed text doesn't include any line breaks! */
function convertMessage(text: string, charset: Charset, lineLength: number): string {
	const converted = encodeText(decodeText(text, charset), 'cp437');
	return readFixedLineMessage(new FileReader(Uint8Array.from(converted, c => c.charCodeAt(0))), converted.length, lineLength);
}

function readOrders(file: FileReader, snd: SoundFile, numOrders: number): void {
	if(!file.canRead(numOrders * 2)) return;
	for(let i = 0; i < Math.min(numOrders, D.MAX_ORDERS); i++) snd.Order.orders.push(file.u16());
}

function setupPanning(snd: SoundFile): void {
	snd.ChnSettings.forEach((chn, i) => (chn.nPan = (i & 3) === 1 || (i & 3) === 2 ? 0xC0 : 0x40));
}

const convertVolume = (volume: number): number => Math.trunc((Math.min(volume, 127) * 256 + 64) / 127);

/** Extreme's Tracker 1.x */
export function loadAMS(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.magic('Extreme') || !file.canRead(11)) return null;
	const versionLow = file.u8(), versionHigh = file.u8(), channelConfig = file.u8(), numSamples = file.u8(), numPatterns = file.u16(),
		numOrders = file.u16();
	file.skip(1);
	const extraSize = file.u16();
	if(versionHigh !== 1 || !file.canRead(extraSize + 3 + numSamples * (1 + 17) + numOrders * 2 + numPatterns * 4)) return null;
	file.skip(extraSize);

	const snd = create(D.MOD_TYPE_AMS, (channelConfig & 0x1F) + 1);
	snd.m_SongFlags = D.SONG_ITCOMPATGXX | D.SONG_ITOLDEFFECTS;
	setupPanning(snd);

	snd.setNumSamples(numSamples);
	const samples = snd.Samples.slice(1);
	const packed = samples.map(smp => {
		smp.nLength = file.u32();
		smp.nLoopStart = Math.min(file.u32(), smp.nLength);
		smp.nLoopEnd = Math.min(file.u32(), smp.nLength);
		const panFinetune = file.u8(), sampleRate = file.u16();
		smp.nVolume = convertVolume(file.u8());
		if(panFinetune & 0xF0) {
			smp.nPan = panFinetune & 0xF0;
			smp.uFlags = D.CHN_PANNING;
		}
		smp.nC5Speed = Math.trunc(((sampleRate || 8363) * 2 * transposeToFrequency(0, MOD2XMFineTune(panFinetune & 0x0F))) / 8363);
		smp.setFlag(D.CHN_LOOP, smp.nLoopStart < smp.nLoopEnd);
		const flags = file.u8();
		// 04 = AMS 1.0 (at least according to docs, I yet have to find such a file), 80 = AMS 1.1+
		smp.setFlag(D.CHN_16BIT, (flags & 0x84) !== 0);
		return (flags & 0x03) !== 0;
	});

	snd.m_songName = sizedString(file) ?? '';
	for(const smp of samples) smp.name = shortString(file, D.MAX_SAMPLENAME);
	for(const chn of snd.ChnSettings) chn.szName = shortString(file, D.MAX_CHANNELNAME);
	for(let pat = 0; pat < numPatterns; pat++) {
		const name = shortString(file, 11);
		snd.insertPattern(pat, 64).name = name;
	}

	const packedLength = file.u16();
	if(packedLength && file.canRead(packedLength)) {
		let text = '';
		for(const c of file.bytes(packedLength)) text += c & 0x80 ? ' '.repeat(c & 0x7F) : String.fromCharCode(c);
		snd.m_songMessage = convertMessage(text, 'cp437ams', 76);
	}

	readOrders(file, snd, numOrders);
	for(let pat = 0; pat < numPatterns && file.canRead(4); pat++) readAMSPattern(snd.Patterns[pat]!, false, file.chunk(file.u32()));
	samples.forEach((smp, i) => readSample(smp, file, { bits: smp.is16Bit ? 16 : 8, stereo: false, encoding: packed[i] ? 'ams' : 'signed' }));

	snd.formatType = 'ams';
	snd.formatName = "Extreme's Tracker";
	snd.trackerName = `Extreme's Tracker ${versionHigh}.${versionLow}`;
	snd.charset = 'cp437';
	return snd;
}

function readEnvelope(env: InstrumentEnvelope, file: FileReader): void {
	const h = file.struct(5);
	h.skip(1); // Envelope speed (currently not supported, always the same as current BPM)
	const sustain = h.u8(), loopStart = h.u8(), loopEnd = h.u8(), numPoints = h.u8();
	const points = file.chunk(numPoints * 3).bytes(64 * 3);
	if(numPoints <= 1) return; // This is not an envelope.
	env.nLoopStart = loopStart;
	env.nLoopEnd = loopEnd;
	env.nSustainStart = env.nSustainEnd = sustain;
	let tick = 0;
	for(let i = 0; i < Math.min(numPoints, 64); i++) {
		if(i) tick += Math.max(1, points[i * 3] | ((points[i * 3 + 1] & 0x01) << 8));
		env.nodes.push({ tick, value: points[i * 3 + 2] });
	}
}

function setEnvelopeFlags(env: InstrumentEnvelope, envFlags: number, index: number): void {
	const flags = envFlags >> (index * 3), loop = (flags & 0x01) !== 0, sustain = (flags & 0x02) !== 0;
	env.setFlag(D.ENV_ENABLED, (flags & 0x04) !== 0);
	env.setFlag(D.ENV_LOOP, loop);
	env.setFlag(D.ENV_SUSTAIN, sustain);
	// "Break envelope" should stop the envelope loop when encountering a note-off... We can only use the sustain loop to emulate this behaviour.
	if(!sustain && loop && (flags & (1 << (9 - index * 2)))) {
		env.nSustainStart = env.nLoopStart;
		env.nSustainEnd = env.nLoopEnd;
		env.setFlag(D.ENV_SUSTAIN);
		env.setFlag(D.ENV_LOOP, false);
	}
}

/** Velvet Studio 2.0 - 2.02 */
export function loadAMS2(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.magic('AMShdr\x1A')) return null;
	const songName = sizedString(file);
	if(songName === null || !file.canRead(7)) return null;
	const versionLow = file.u8(), versionHigh = file.u8(), numInstruments = file.u8(), numPatterns = file.u16(), numOrders = file.u16();
	if(versionHigh !== 2 || versionLow > 2 || !file.canRead(36 + 11 + numInstruments * 2 + numOrders * 2 + numPatterns * 4)) return null;

	const snd = create(D.MOD_TYPE_AMS, 32);
	snd.m_songName = songName;
	snd.m_nInstruments = numInstruments;
	setupPanning(snd);

	let headerFlags: number;
	if(versionLow >= 2) {
		snd.Order.setDefaultTempo((Math.max(32 << 8, file.u16()) * D.TEMPO_FRACT) >>> 8); // 8.8 tempo
		snd.Order.setDefaultSpeed(Math.max(1, file.u8()));
		file.skip(3); // Default values for pattern editor
		headerFlags = file.u16();
	} else {
		snd.Order.setDefaultTempoInt(Math.max(32, file.u8()));
		snd.Order.setDefaultSpeed(Math.max(1, file.u8()));
		headerFlags = file.u8();
	}
	snd.m_SongFlags = D.SONG_ITCOMPATGXX | D.SONG_ITOLDEFFECTS | (headerFlags & 0x40 ? D.SONG_LINEARSLIDES : 0);

	/** First sample of each instrument */
	const firstSample: number[] = [];
	const sampleSettings: { shadowInstr: number; index: number; packed: boolean }[] = [];
	for(let i = 1; i <= numInstruments; i++) {
		const ins = (snd.Instruments[i] = new ModInstrument());
		const name = sizedString(file);
		if(name === null) break;
		ins.name = name.slice(0, D.MAX_INSTRUMENTNAME - 1);
		const numSamples = file.u8();
		// v2.01+: 120 Notes, v2.0: 96 Notes
		if(numSamples === 0 || !file.canRead(versionLow > 0 ? 120 : 1)) {
			firstSample.push(0);
			continue;
		}
		const sampleMap = new Uint8Array(120); // The lowest and highest octave aren't set in v2.0.
		if(versionLow > 0) sampleMap.set(file.bytes(120));
		else sampleMap.set(file.bytes(96), 12);
		const firstSmp = snd.m_nSamples + 1;
		sampleMap.forEach((s, k) => (ins.Keyboard[k] = s + firstSmp));

		const envelopes = [ins.VolEnv, ins.PanEnv, ins.PitchEnv]; // The last one is a vibrato envelope.
		for(const env of envelopes) readEnvelope(env, file);
		const h = file.struct(5);
		const shadowInstr = h.u8(), vibAmpFadeOut = h.u16(), envFlags = h.u16();
		ins.nFadeOut = vibAmpFadeOut & 0xFFF;
		const vibAmp = 1 << ((vibAmpFadeOut & 0x3000) >> 12);
		envelopes.forEach((env, k) => setEnvelopeFlags(env, envFlags, k));
		for(const p of ins.VolEnv.nodes) p.value = Math.min(D.ENVELOPE_MAX, Math.trunc((p.value * D.ENVELOPE_MAX + 64) / 127));
		for(const p of ins.PanEnv.nodes) p.value = Math.min(D.ENVELOPE_MAX, Math.trunc((p.value * D.ENVELOPE_MAX + 128) / 255));
		// Try to keep as much precision as possible... divide by 8 since that's the highest possible vibAmp factor.
		for(const p of ins.PitchEnv.nodes) p.value = (128 + Math.floor(((p.value - 128) * vibAmp + 4) / 8)) & 0xFF;

		// Sample headers - we will have to read them even for shadow samples, and we will have to load them several times,
		// as it is possible that shadow samples use different sample settings like base frequency or panning.
		snd.setNumSamples(Math.min(D.MAX_SAMPLES - 1, snd.m_nSamples + numSamples));
		let sampleName = '';
		for(let s = 0; s < numSamples; s++) {
			if(file.canRead(1)) sampleName = sizedString(file) ?? '';
			const sh = file.struct(20);
			if(firstSmp + s >= D.MAX_SAMPLES) continue;
			const smp = snd.Samples[firstSmp + s];
			smp.name = sampleName.slice(0, D.MAX_SAMPLENAME - 1);
			smp.nLength = sh.u32();
			smp.nLoopStart = Math.min(sh.u32(), smp.nLength);
			smp.nLoopEnd = Math.min(sh.u32(), smp.nLength);
			sh.skip(2); // Sampled rate. Whyyyy?
			const panFinetune = sh.u8(), c4speed = sh.u16(), relativeTone = sh.i8();
			// Why, oh why, does this format need a c5speed and transpose/finetune at the same time...
			smp.nC5Speed = muldivr((c4speed || 8363) * 2, transposeToFrequency(relativeTone, MOD2XMFineTune(panFinetune & 0x0F)), 8363);
			smp.nVolume = convertVolume(sh.u8());
			if(panFinetune & 0xF0) {
				smp.nPan = panFinetune & 0xF0;
				smp.uFlags = D.CHN_PANNING;
			}
			const flags = sh.u8();
			smp.setFlag(D.CHN_16BIT, (flags & 0x04) !== 0);
			if((flags & 0x08) && smp.nLoopStart < smp.nLoopEnd) {
				smp.setFlag(D.CHN_LOOP);
				if(flags & 0x10) smp.setFlag(D.CHN_PINGPONGLOOP);
				if(flags & 0x40) smp.setFlag(D.CHN_REVERSE);
			}
			sampleSettings.push({ shadowInstr, index: s & 0x7F, packed: (flags & 0x03) !== 0 });
		}
		firstSample.push(firstSmp);
	}

	snd.formatType = 'ams';
	snd.formatName = 'Velvet Studio';
	snd.trackerName = `Velvet Studio ${versionHigh}.${String(versionLow).padStart(2, '0')}`;
	snd.charset = 'cp437';

	snd.m_songArtist = decodeText(sizedString(file) ?? '', 'cp437ams2');
	for(const chn of snd.ChnSettings) chn.szName = shortString(file, D.MAX_CHANNELNAME);

	// RLE-packed description text
	if(!file.canRead(11)) return snd;
	const textLength = file.u32() - 11;
	file.skip(7);
	if(textLength > 0 && file.canRead(textLength)) {
		const packed = file.bytes(textLength);
		let text = '';
		for(let i = 0; i < textLength;) {
			const c = packed[i++];
			if(c === 0xFF && textLength - i >= 2) {
				text += String.fromCharCode(packed[i]).repeat(packed[i + 1]);
				i += 2;
			} else {
				text += String.fromCharCode(c);
			}
		}
		snd.m_songMessage = convertMessage(text, 'cp437ams2', 74);
	}

	readOrders(file, snd, numOrders);
	for(let pat = 0; pat < numPatterns && file.canRead(4); pat++) {
		const chunk = file.chunk(file.u32());
		const pattern = snd.insertPattern(pat, chunk.u8() + 1);
		// We don't need to know the number of channels or commands.
		chunk.skip(1);
		pattern.name = shortString(chunk, 11);
		readAMSPattern(pattern, true, chunk);
	}

	sampleSettings.forEach(({ shadowInstr, packed }, i) => {
		if(shadowInstr) return;
		const smp = snd.Samples[i + 1];
		readSample(smp, file, { bits: smp.is16Bit ? 16 : 8, stereo: false, encoding: packed ? 'ams' : 'signed' });
	});
	// Copy shadow samples
	sampleSettings.forEach(({ shadowInstr, index }, i) => {
		const first = shadowInstr ? firstSample[shadowInstr - 1] : 0;
		if(!first || first + index > snd.m_nSamples) return;
		const smp = snd.Samples[i + 1], source = snd.Samples[first + index];
		if(!source.HasSampleData()) return;
		smp.setFlag(D.CHN_16BIT, source.is16Bit);
		smp.nLength = source.nLength;
		const waveform = source.data!.subarray(source.start, source.start + source.nLength);
		if(smp.allocate()) smp.data!.set(waveform, smp.start);
	});
	return snd;
}
