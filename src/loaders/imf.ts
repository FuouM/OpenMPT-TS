// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_imf.cpp.

import * as D from '../defs.ts';
import { type InstrumentEnvelope, ModInstrument } from '../instrument.ts';
import { type Effect, fillInTwoCommands, isGlobalCommand, isNoteOrEmpty, ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { clamp, FileReader, nullTerminated } from '../util.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const INSTRUMENT_HEADER_SIZE = 384;

const EFFECTS: readonly number[] = [
	D.CMD_NONE,
	D.CMD_SPEED, // 0x01 1xx Set Tempo
	D.CMD_TEMPO, // 0x02 2xx Set BPM
	D.CMD_TONEPORTAMENTO, // 0x03 3xx Tone Portamento
	D.CMD_TONEPORTAVOL, // 0x04 4xy Tone Portamento + Volume Slide
	D.CMD_VIBRATO, // 0x05 5xy Vibrato
	D.CMD_VIBRATOVOL, // 0x06 6xy Vibrato + Volume Slide
	D.CMD_FINEVIBRATO, // 0x07 7xy Fine Vibrato
	D.CMD_TREMOLO, // 0x08 8xy Tremolo
	D.CMD_ARPEGGIO, // 0x09 9xy Arpeggio
	D.CMD_PANNING8, // 0x0A Axx Set Pan Position
	D.CMD_PANNINGSLIDE, // 0x0B Bxy Pan Slide
	D.CMD_VOLUME, // 0x0C Cxx Set Volume
	D.CMD_VOLUMESLIDE, // 0x0D Dxy Volume Slide
	D.CMD_VOLUMESLIDE, // 0x0E Exy Fine Volume Slide
	D.CMD_FINETUNE, // 0x0F Fxx Set Finetune
	D.CMD_NOTESLIDEUP, // 0x10 Gxy Note Slide Up
	D.CMD_NOTESLIDEDOWN, // 0x11 Hxy Note Slide Down
	D.CMD_PORTAMENTOUP, // 0x12 Ixx Slide Up
	D.CMD_PORTAMENTODOWN, // 0x13 Jxx Slide Down
	D.CMD_PORTAMENTOUP, // 0x14 Kxx Fine Slide Up
	D.CMD_PORTAMENTODOWN, // 0x15 Lxx Fine Slide Down
	D.CMD_MIDI, // 0x16 Mxx Set Filter Cutoff
	D.CMD_MIDI, // 0x17 Nxy Filter Slide + Resonance
	D.CMD_OFFSET, // 0x18 Oxx Set Sample Offset
	D.CMD_NONE, // 0x19 Pxx Set Fine Sample Offset
	D.CMD_KEYOFF, // 0x1A Qxx Key Off
	D.CMD_RETRIG, // 0x1B Rxy Retrig
	D.CMD_TREMOR, // 0x1C Sxy Tremor
	D.CMD_POSITIONJUMP, // 0x1D Txx Position Jump
	D.CMD_PATTERNBREAK, // 0x1E Uxx Pattern Break
	D.CMD_GLOBALVOLUME, // 0x1F Vxx Set Mastervolume
	D.CMD_GLOBALVOLSLIDE, // 0x20 Wxy Mastervolume Slide
	D.CMD_S3MCMDEX, // 0x21 Xxx Extended Effect
	D.CMD_NONE, // 0x22 Yxx Chorus
	D.CMD_NONE, // 0x23 Zxx Reverb
];

/** Upper nibble of extended effects: glissando, vibrato and tremolo waveform, pattern loop and pattern delay */
const EXTENDED_EFFECTS: Readonly<Record<number, number>> = { 0x3: 0x20, 0x5: 0x30, 0x8: 0x40, 0xA: 0xB0, 0xB: 0xE0 };

function translateEffect(command: number, param: number): Effect {
	switch(command) {
	case 0x0E: // Fine volslide
		// Hackaround to get almost-right behavior for fine slides (i think!)
		if(param === 0xF0) param = 0xEF;
		else if(param === 0x0F) param = 0xFE;
		else if(param & 0xF0) param |= 0x0F;
		else if(param) param |= 0xF0;
		break;
	case 0x0F: // Set finetune
		param ^= 0x80;
		break;
	case 0x14: // Fine slide up
	case 0x15: // Fine slide down
		// This is about as close as we can do...
		param = param >> 4 ? 0xF0 | (param >> 4) : param | 0xE0;
		break;
	case 0x16: // Cutoff
		param = (0xFF - param) >> 1;
		break;
	case 0x17: // Cutoff slide + resonance (cutoff slide is not handled)
		param = 0x80 | (param & 0x0F);
		break;
	case 0x1F: // Set global volume
		param = Math.min(param * 2, 255);
		break;
	case 0x21: {
		const type = param >> 4;
		if(type in EXTENDED_EFFECTS) {
			param = EXTENDED_EFFECTS[type] | (param & 0x0F);
		} else if(type === 0xE) {
			// Ignore envelope: all, volume, panning or filter.
			// Predicament: we can only disable one envelope at a time. Volume is probably most noticeable, so let's go with that.
			param = [0x77, 0x77, 0x79, 0x7B][param & 0x0F] ?? param;
		} else if(type !== 0x0 && type !== 0xC && type !== 0xD) {
			// Set filter, invert loop and undefined effects.
			// X0x is also undefined, but since S0x does nothing in IT anyway, we won't care. C and D are note cut and note delay.
			command = 0;
		}
		break;
	}
	}
	return [EFFECTS[command] ?? D.CMD_NONE, param];
}

function readPattern(snd: SoundFile, pat: number, numRows: number, file: FileReader, ignoreChannels: readonly boolean[]): void {
	const pattern = snd.insertPattern(pat, numRows), m = new ModCommand();
	for(let row = 0; row < numRows;) {
		const mask = file.u8();
		if(mask === 0) {
			row++;
			continue;
		}
		const chn = mask & 0x1F;
		if(chn < pattern.numChannels) pattern.get(row, chn, m);
		if(mask & 0x20) {
			const data = file.struct(2), note = data.u8();
			m.instr = data.u8();
			if(note === 160) {
				m.note = D.NOTE_KEYOFF;
			} else {
				m.note = note === 255 ? D.NOTE_NONE : (note >> 4) * 12 + (note & 0x0F) + 12 + 1;
				if(!isNoteOrEmpty(m.note)) m.note = D.NOTE_NONE;
			}
		}
		if((mask & 0xC0) === 0xC0) {
			// Read both effects and figure out what to do with them
			const data = file.struct(4);
			const effect1 = translateEffect(data.u8(), data.u8()), effect2 = translateEffect(data.u8(), data.u8());
			fillInTwoCommands(m, ...effect1, ...effect2, true);
		} else if(mask & 0xC0) {
			// There's one effect, just stick it in the effect column (unless it's a volume command)
			const data = file.struct(2);
			const [command, param] = translateEffect(data.u8(), data.u8());
			if(command === D.CMD_VOLUME) m.setVolume(D.VOLCMD_VOLUME, param);
			else m.setEffect(command, param);
		}
		if(ignoreChannels[chn] && isGlobalCommand(m.command, m.param)) m.command = D.CMD_NONE;
		if(chn < pattern.numChannels) pattern.set(row, chn, m);
	}
}

function convertEnvelope(env: InstrumentEnvelope, nodes: readonly number[], header: FileReader, shift: number, mirror: number): void {
	const points = header.u8();
	env.nSustainStart = env.nSustainEnd = header.u8();
	env.nLoopStart = header.u8();
	env.nLoopEnd = header.u8();
	const flags = header.u8();
	header.skip(3);
	env.setFlag(D.ENV_ENABLED, (flags & 0x01) !== 0);
	env.setFlag(D.ENV_SUSTAIN, (flags & 0x02) !== 0);
	env.setFlag(D.ENV_LOOP, (flags & 0x04) !== 0);
	let minTick = 0; // Minimum tick value for next node
	for(let i = 0; i < clamp(points, 2, 16); i++) {
		const tick = Math.max(minTick, nodes[i * 2]);
		env.nodes.push({ tick, value: Math.min(((nodes[i * 2 + 1] ^ mirror) & 0xFF) >> shift, D.ENVELOPE_MAX) });
		minTick = (tick + 1) & 0xFFFF;
	}
	env.convert(D.MOD_TYPE_XM, D.MOD_TYPE_IT);
}

/** Reads an instrument header and returns the number of samples that follow it. */
function readInstrumentHeader(h: FileReader, ins: ModInstrument, firstSample: number): number {
	ins.name = nullTerminated(h.str(32).slice(0, 31));
	const map = h.bytes(120);
	h.skip(8);
	const nodes = [h.array(32, 'u16'), h.array(32, 'u16'), h.array(32, 'u16')];
	convertEnvelope(ins.VolEnv, nodes[0], h, 0, 0);
	convertEnvelope(ins.PanEnv, nodes[1], h, 2, 0);
	convertEnvelope(ins.PitchEnv, nodes[2], h, 2, 0xFF);
	if(ins.PitchEnv.dwFlags & D.ENV_ENABLED) ins.PitchEnv.setFlag(D.ENV_FILTER);
	ins.nFadeOut = h.u16();
	ins.midiPWD = 1; // For CMD_FINETUNE
	const numSamples = h.u16();
	if(numSamples) for(let note = 0; note < 128 - 12; note++) ins.Keyboard[note + 12] = firstSample + map[note];
	// Hack to get === to stop notes
	if(!(ins.VolEnv.dwFlags & D.ENV_ENABLED) && !ins.nFadeOut) ins.nFadeOut = 32767;
	return numSamples;
}

export function loadIMF(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(576)) return null;
	const title = file.str(32), numOrders = file.u16(), numPatterns = file.u16(), numInstruments = file.u16(), flags = file.u16();
	file.skip(8);
	const speed = file.u8(), tempo = file.u8(), masterVolume = file.u8(), amplification = file.u8();
	file.skip(8);
	if(!file.magic('IM10') || numOrders > 256 || numInstruments >= D.MAX_INSTRUMENTS || tempo < 32 || masterVolume > 64
		|| amplification < 4 || amplification > 127) return null;
	const channels = Array.from({ length: 32 }, () => {
		const name = nullTerminated(file.str(12).slice(0, 11));
		file.skip(2); // Default chorus and reverb
		return { name, panning: file.u8(), status: file.u8() };
	});
	// Channel status: 0 = enabled, 1 = mute, 2 = disabled (ignore effects!)
	let numChannels = 0;
	channels.forEach((c, i) => { if(c.status < 2) numChannels = i + 1; });
	if(!numChannels || channels.some(c => c.status > 2) || !file.canRead(256 + numPatterns * 4 + numInstruments * INSTRUMENT_HEADER_SIZE)) return null;

	const snd = create(D.MOD_TYPE_IMF, numChannels);
	snd.ChnSettings.forEach((chn, i) => {
		const { name, panning, status } = channels[i];
		chn.nPan = Math.trunc((panning * 256) / 255);
		chn.szName = name;
		if(status) chn.dwFlags = D.CHN_MUTE;
	});
	// BEHIND.IMF: All channels but the first are muted
	// mikmod refers to this as an Orpheus bug, but I haven't seen any other files like this, so maybe it's just an incorrectly saved file?
	if(numChannels === 16 && channels.slice(0, 16).every((c, i) => c.status === (i ? 1 : 0))) {
		for(const chn of snd.ChnSettings) chn.dwFlags = 0;
	}

	snd.m_songName = nullTerminated(title.slice(0, 31));
	snd.setSongFlag(D.SONG_LINEARSLIDES, (flags & 0x01) !== 0);
	snd.Order.setDefaultSpeed(speed);
	snd.Order.setDefaultTempoInt(tempo);
	snd.m_nDefaultGlobalVolume = masterVolume * 4;
	snd.m_nSamplePreAmp = amplification;
	snd.m_nInstruments = numInstruments;
	for(let i = 1; i <= numInstruments; i++) snd.Instruments[i] = null;
	snd.Order.assignBytes(file.bytes(256).subarray(0, numOrders), undefined, 0xFF);

	const ignoreChannels = channels.map(c => c.status === 2);
	for(let pat = 0; pat < numPatterns; pat++) {
		const length = file.u16(), numRows = file.u16();
		const chunk = file.chunk(length < 4 ? Infinity : length - 4); // The length includes the header.
		if(numRows > 0 && numRows <= D.MAX_PATTERN_ROWS) readPattern(snd, pat, numRows, chunk, ignoreChannels);
	}

	for(let i = 1; i <= numInstruments; i++) {
		const ins = (snd.Instruments[i] = new ModInstrument());
		if(!file.canRead(INSTRUMENT_HEADER_SIZE)) break;
		const numSamples = readInstrumentHeader(file.struct(INSTRUMENT_HEADER_SIZE), ins, snd.m_nSamples + 1);
		for(let s = 0; s < numSamples && file.canRead(64); s++) {
			const filename = nullTerminated(file.str(13).slice(0, 12));
			file.skip(3);
			const length = file.u32(), loopStart = file.u32(), loopEnd = file.u32(), c5speed = file.u32(), volume = file.u8(), panning = file.u8();
			file.skip(14);
			const smpFlags = file.u8();
			file.skip(5 + 2 + 4 + 4);
			if(snd.m_nSamples + 1 >= D.MAX_SAMPLES) {
				file.skip(length);
				continue;
			}
			snd.setNumSamples(snd.m_nSamples + 1);
			const smp = snd.Samples[snd.m_nSamples], shift = smpFlags & 0x04 ? 1 : 0;
			smp.name = smp.filename = filename;
			smp.nLength = length >>> shift;
			smp.nLoopStart = loopStart >>> shift;
			smp.nLoopEnd = loopEnd >>> shift;
			smp.nC5Speed = c5speed;
			smp.nVolume = volume * 4;
			smp.nPan = panning;
			smp.setFlag(D.CHN_LOOP, (smpFlags & 0x01) !== 0);
			smp.setFlag(D.CHN_PINGPONGLOOP, (smpFlags & 0x02) !== 0);
			smp.setFlag(D.CHN_16BIT, shift !== 0);
			smp.setFlag(D.CHN_PANNING, (smpFlags & 0x08) !== 0);
			if(length) readSample(smp, file.chunk(length), { bits: shift ? 16 : 8, stereo: false, encoding: 'signed' });
		}
	}

	snd.formatType = 'imf';
	snd.formatName = 'Imago Orpheus';
	snd.charset = 'cp437';
	return snd;
}
