// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_dbm.cpp.

import { decodeText } from '../charset.ts';
import * as D from '../defs.ts';
import { type InstrumentEnvelope, ModInstrument } from '../instrument.ts';
import { MixPluginSlot, PluginRouting } from '../mixplugin.ts';
import { type Effect, fillInTwoCommands, isGlobalCommand, ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { ModSample } from '../sample.ts';
import { ModSequence } from '../sequence.ts';
import { FileReader, hex, muldivr, nullTerminated } from '../util.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const SMP_LOOP = 0x01, SMP_PINGPONG = 0x02;
const ENV_ENABLED = 0x01, ENV_SUSTAIN1 = 0x02, ENV_LOOP = 0x04, ENV_SUSTAIN2 = 0x08;

// Note: Unlike in MOD, 1Fx, 2Fx, 5Fx / 5xF, 6Fx / 6xF and AFx / AxF are fine slides.
const EFFECTS = [
	D.CMD_ARPEGGIO, D.CMD_PORTAMENTOUP, D.CMD_PORTAMENTODOWN, D.CMD_TONEPORTAMENTO,
	D.CMD_VIBRATO, D.CMD_TONEPORTAVOL, D.CMD_VIBRATOVOL, D.CMD_TREMOLO,
	D.CMD_PANNING8, D.CMD_OFFSET, D.CMD_VOLUMESLIDE, D.CMD_POSITIONJUMP,
	D.CMD_VOLUME, D.CMD_PATTERNBREAK, D.CMD_MODCMDEX, D.CMD_TEMPO,
	D.CMD_GLOBALVOLUME, D.CMD_GLOBALVOLSLIDE, D.CMD_NONE, D.CMD_NONE,
	D.CMD_KEYOFF, D.CMD_SETENVPOSITION, D.CMD_NONE, D.CMD_NONE,
	D.CMD_NONE, D.CMD_PANNINGSLIDE, D.CMD_NONE, D.CMD_NONE,
	D.CMD_NONE, D.CMD_NONE, D.CMD_NONE,
	D.CMD_DBMECHO, // Toggle DSP
	D.CMD_MIDI, // Wxx Echo Delay
	D.CMD_MIDI, // Xxx Echo Feedback
	D.CMD_MIDI, // Yxx Echo Mix
	D.CMD_MIDI, // Zxx Echo Cross
];

function convertEffect(cmd: number, param: number): Effect {
	const command = EFFECTS[cmd] ?? D.CMD_NONE;
	switch(command) {
	case D.CMD_ARPEGGIO:
		if(param === 0) return [D.CMD_NONE, 0];
		break;
	case D.CMD_PATTERNBREAK:
		return [command, (param >> 4) * 10 + (param & 0x0F)];
	// Volume slide nibble priority - first nibble (slide up) has precedence.
	case D.CMD_VOLUMESLIDE:
	case D.CMD_TONEPORTAVOL:
	case D.CMD_VIBRATOVOL:
		if((param & 0xF0) !== 0x00 && (param & 0xF0) !== 0xF0 && (param & 0x0F) !== 0x0F) param &= 0xF0;
		break;
	case D.CMD_GLOBALVOLUME:
		return [command, param <= 64 ? param * 2 : 128];
	case D.CMD_MODCMDEX:
		switch(param & 0xF0) {
		case 0x30: // Play backwards
			return [D.CMD_S3MCMDEX, 0x9F];
		case 0x40: // Turn off sound in channel (volume / portamento commands after this can't pick up the note anymore)
			return [D.CMD_S3MCMDEX, 0xC0];
		case 0x50: // Turn on/off channel
			if(param <= 0x51) return [D.CMD_CHANNELVOLUME, param === 0x50 ? 0x00 : 0x40];
			break;
		case 0x70: // Coarse offset
			return [D.CMD_S3MCMDEX, 0xA0 | (param & 0x0F)];
		}
		break;
	case D.CMD_TEMPO:
		if(param <= 0x1F) return [D.CMD_SPEED, param];
		break;
	case D.CMD_MIDI:
		// Encode echo parameters into fixed MIDI macros
		return [command, 128 + (cmd - 32) * 32 + (param >> 3)];
	}
	return [command, param];
}

interface InstrumentHeader {
	name: string;
	/** Sample reference */
	sample: number;
	volume: number;
	sampleRate: number;
	loopStart: number;
	loopLength: number;
	/** -128...128 */
	panning: number;
	flags: number;
}
function readInstrumentHeader(chunk: FileReader): InstrumentHeader {
	const h = chunk.struct(50);
	return {
		name: nullTerminated(h.str(30)), sample: h.u16be(), volume: h.u16be(), sampleRate: h.i32be(),
		loopStart: h.u32be(), loopLength: h.u32be(), panning: h.i16be(), flags: h.u16be(),
	};
}
function convertSample(h: InstrumentHeader): ModSample {
	const smp = new ModSample(D.MOD_TYPE_DBM);
	smp.name = h.name;
	smp.nVolume = Math.min(h.volume, 64) * 4;
	smp.nC5Speed = muldivr(h.sampleRate, 8303, 8363) >>> 0;
	if(h.loopLength && h.flags & (SMP_LOOP | SMP_PINGPONG)) {
		smp.nLoopStart = h.loopStart;
		smp.nLoopEnd = (h.loopStart + h.loopLength) >>> 0;
		smp.setFlag(D.CHN_LOOP);
		if(h.flags & SMP_PINGPONG) smp.setFlag(D.CHN_PINGPONGLOOP);
	}
	return smp;
}

function readEnvelope(h: FileReader, env: InstrumentEnvelope, scale: boolean): void {
	const flags = h.u8(), numSegments = h.u8(), sustain1 = h.u8();
	env.nLoopStart = h.u8();
	env.nLoopEnd = h.u8();
	const sustain2 = h.u8();
	if(numSegments) {
		if(flags & ENV_ENABLED) env.setFlag(D.ENV_ENABLED);
		if(flags & (ENV_SUSTAIN1 | ENV_SUSTAIN2)) env.setFlag(D.ENV_SUSTAIN);
		if(flags & ENV_LOOP) env.setFlag(D.ENV_LOOP);
	}
	const sustain = flags & (ENV_SUSTAIN1 | ENV_SUSTAIN2);
	env.nSustainStart = env.nSustainEnd = sustain === ENV_SUSTAIN1 ? sustain1 : sustain === ENV_SUSTAIN2 ? sustain2 : Math.min(sustain1, sustain2);
	env.nodes = Array.from({ length: Math.min(numSegments, 31) + 1 }, () => {
		const tick = h.u16be();
		let value = h.u16be();
		// Panning envelopes are -128...128 in DigiBooster Pro 3.x
		if(scale) value = (value + 128) >> 2;
		return { tick, value: Math.min(value, 64) };
	});
}
function readEnvelopeChunk(chunk: FileReader, envType: number, snd: SoundFile, scale: boolean): void {
	const numEnvs = chunk.u16be();
	for(let i = 0; i < numEnvs && chunk.canRead(136); i++) {
		const h = chunk.struct(136);
		const ins = snd.Instruments[h.u16be()];
		if(ins) readEnvelope(h, ins.GetEnvelope(envType), scale);
	}
}

/** DigiBooster Pro */
export function loadDBM(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(8) || !file.magic('DBM0')) return null;
	const versionHi = file.u8(), versionLo = file.u8();
	if(versionHi > 3) return null;
	file.skip(2);
	const chunks = new Map<string, FileReader>();
	while(file.canRead(8)) {
		const id = file.str(4), chunk = file.chunk(file.u32be());
		if(!chunks.has(id)) chunks.set(id, chunk);
	}
	const getChunk = (id: string): FileReader => chunks.get(id) ?? new FileReader(new Uint8Array(0));

	const info = getChunk('INFO');
	if(!info.canRead(10)) return null;
	const numInstruments = Math.min(info.u16be(), D.MAX_INSTRUMENTS - 1), numSamples = Math.min(info.u16be(), D.MAX_SAMPLES - 1);
	const numSongs = info.u16be(), numPatterns = info.u16be(), numChannels = Math.min(Math.max(info.u16be(), 1), D.MAX_BASECHANNELS);

	const snd = create(D.MOD_TYPE_DBM, numChannels);
	snd.m_SongFlags = D.SONG_ITCOMPATGXX | D.SONG_ITOLDEFFECTS;
	snd.m_nInstruments = numInstruments;
	snd.setNumSamples(numSamples);
	// Samples without an instrument don't get the default cue points of the format.
	for(let i = 1; i <= numSamples; i++) snd.Samples[i] = new ModSample();
	const behaviour = snd.m_playBehaviour;
	behaviour[D.kSlidesAtSpeed1] = 1;
	for(const b of [D.kITVibratoTremoloPanbrello, D.kITArpeggio, D.kITInstrWithNoteOff, D.kITInstrWithNoteOffOldEffects]) behaviour[b] = 0;
	snd.formatName = 'DigiBooster Pro';
	snd.formatType = 'dbm';
	snd.trackerName = `DigiBooster Pro ${versionHi.toString(16)}.${versionLo.toString(16)}`;
	snd.charset = 'amiga_no_c1';

	const nameChunk = getChunk('NAME');
	snd.m_songName = nullTerminated(nameChunk.str(nameChunk.length));

	const songChunk = getChunk('SONG');
	for(let i = 0; i < numSongs && songChunk.canRead(46); i++) {
		const name = nullTerminated(songChunk.str(44)).slice(0, 43);
		if(!snd.m_songName) snd.m_songName = name;
		const numOrders = songChunk.u16be();
		if(snd.Order.length) {
			// Add a new sequence for this song
			if(snd.Sequences.length >= D.MAX_SEQUENCES) break;
			snd.Sequences.push(new ModSequence());
			snd.currentSequence = snd.Sequences.length - 1;
		}
		snd.Order.name = decodeText(name, snd.charset);
		if(songChunk.canRead(numOrders * 2)) snd.Order.orders.splice(0, Infinity, ...songChunk.array(numOrders, 'u16be'));
	}
	snd.currentSequence = 0;

	/** Samples that share the waveform of another sample */
	const copySample = new Map<number, number>();
	const instChunk = getChunk('INST');
	if(instChunk.length) {
		const sampleUsed = new Set<number>();
		for(let i = 1; i <= numInstruments; i++) {
			const h = readInstrumentHeader(instChunk);
			const smp = convertSample(h);
			let mappedSample = h.sample;
			if(sampleUsed.has(mappedSample) && snd.m_nSamples < D.MAX_SAMPLES - 1) {
				const orig = snd.Samples[mappedSample];
				if(smp.nVolume !== orig.nVolume || smp.uFlags !== orig.uFlags || smp.nLoopStart !== orig.nLoopStart
					|| smp.nLoopEnd !== orig.nLoopEnd || smp.nC5Speed !== orig.nC5Speed) {
					// Need to duplicate
					snd.setNumSamples(snd.m_nSamples + 1);
					mappedSample = snd.m_nSamples;
					copySample.set(mappedSample, h.sample);
				}
			}
			const ins = snd.Instruments[i] = new ModInstrument(mappedSample);
			if(mappedSample >= D.MAX_SAMPLES) continue;
			ins.name = h.name;
			ins.nFadeOut = 0;
			ins.nPan = Math.min((h.panning + 128) & 0xFFFF, 256);
			ins.dwFlags |= D.INS_SETPANNING;
			while(snd.Samples.length <= mappedSample) snd.Samples.push(new ModSample());
			snd.Samples[mappedSample] = smp;
			sampleUsed.add(mappedSample);
		}
		readEnvelopeChunk(getChunk('VENV'), D.ENV_VOLUME, snd, false);
		readEnvelopeChunk(getChunk('PENV'), D.ENV_PANNING, snd, versionHi > 2);
		// Note-Off cuts samples if there's no envelope.
		for(const ins of snd.Instruments) if(ins && !(ins.VolEnv.dwFlags & D.ENV_ENABLED)) ins.nFadeOut = 32767;
	}

	let hasEchoEnable = false, hasEchoParams = false;
	const patternChunk = getChunk('PATT');
	if(patternChunk.length) {
		const nameChunk = getChunk('PNAM');
		nameChunk.skip(1); // Encoding (0 = unspecified ASCII-compatible 8-bit encoding, 106 = UTF-8)
		const m = new ModCommand();
		for(let pat = 0; pat < numPatterns; pat++) {
			const numRows = patternChunk.u16be();
			const chunk = patternChunk.chunk(patternChunk.u32be());
			if(numRows === 0 || numRows > D.MAX_PATTERN_ROWS) continue;
			const pattern = snd.insertPattern(pat, numRows);
			pattern.name = nullTerminated(nameChunk.str(Math.min(nameChunk.u8(), nameChunk.bytesLeft)));

			let lostGlobalCommands: Effect[] = [];
			let row = 0;
			while(chunk.canRead(1)) {
				const ch = chunk.u8();
				if(!ch) {
					// End Of Row
					for(const [command, param] of lostGlobalCommands) pattern.writeEffect(row, command, param);
					lostGlobalCommands = [];
					if(++row >= numRows) break;
					continue;
				}
				if(ch <= numChannels) pattern.get(row, ch - 1, m);
				else m.clear();
				const b = chunk.u8();
				if(b & 0x01) {
					const note = chunk.u8();
					if(note === 0x1F) m.note = D.NOTE_KEYOFF;
					else if(note > 0 && note < 0xFE) m.note = (note >> 4) * 12 + (note & 0x0F) + 13;
				}
				if(b & 0x02) m.instr = chunk.u8();
				if(b & 0x3C) {
					const c2 = b & 0x04 ? chunk.u8() : 0, p2 = b & 0x08 ? chunk.u8() : 0;
					const c1 = b & 0x10 ? chunk.u8() : 0, p1 = b & 0x20 ? chunk.u8() : 0;
					let [cmd1, param1] = convertEffect(c1, p1), [cmd2, param2] = convertEffect(c2, p2);
					if(cmd2 === D.CMD_VOLUME || (cmd2 === D.CMD_NONE && cmd1 !== D.CMD_VOLUME)) {
						[cmd1, param1, cmd2, param2] = [cmd2, param2, cmd1, param1];
					} else if(cmd1 === D.CMD_TONEPORTAMENTO && cmd2 === D.CMD_OFFSET && param2 === 0) {
						// Offset + Portamento: Ignore portamento. If the offset command has a non-zero parameter, keep it for effect memory.
						cmd2 = D.CMD_NONE;
					} else if(cmd2 === D.CMD_TONEPORTAMENTO && cmd1 === D.CMD_OFFSET && param1 === 0) {
						// Ditto
						cmd1 = D.CMD_NONE;
					}
					const lost = fillInTwoCommands(m, cmd1, param1, cmd2, param2, true);
					if(isGlobalCommand(...lost)) lostGlobalCommands.unshift(lost); // Insert at front so that the last command of same type "wins"
					if(m.command === D.CMD_DBMECHO) hasEchoEnable = true;
					else if(m.command === D.CMD_MIDI) hasEchoParams = true;
				}
				if(ch <= numChannels) pattern.set(row, ch - 1, m);
			}
		}
	}

	// Echo DSP
	if(hasEchoEnable) {
		// If there are any Vxx effects to dynamically enable / disable echo, use the CHN_NOFX flag.
		for(const chn of snd.ChnSettings) {
			chn.nMixPlugin = 1;
			chn.dwFlags |= D.CHN_NOFX;
		}
	}
	let anyEnabled = hasEchoEnable;
	// DBP 3 Documentation says that the defaults are 64/128/128/255, but they appear to be 80/150/80/255 in DBP 2.21
	let settings: Uint8Array = Uint8Array.of(0, 80, 0, 150, 0, 80, 0, 255);
	const dspChunk = getChunk('DSPE');
	if(dspChunk.length) {
		const maskLen = dspChunk.u16be();
		for(let i = 0; i < maskLen; i++) {
			const enabled = dspChunk.u8() === 0;
			if(i >= numChannels) continue;
			const chn = snd.ChnSettings[i];
			if(hasEchoEnable) {
				chn.dwFlags = enabled ? chn.dwFlags & ~D.CHN_NOFX : chn.dwFlags | D.CHN_NOFX;
			} else if(enabled) {
				chn.nMixPlugin = 1;
				anyEnabled = true;
			}
		}
		settings = dspChunk.exact(8);
	}
	if(anyEnabled) {
		// Note: DigiBooster Pro 3 has a more versatile per-channel echo effect.
		// In this case, we'd have to create one plugin per channel.
		const plugin = snd.m_MixPlugins[0] = new MixPluginSlot();
		plugin.pluginId1 = 0x304D4244; // "DBM0"
		plugin.pluginId2 = 0x6F686345; // "Echo"
		plugin.routingFlags = PluginRouting.AutoSuspend;
		plugin.gain = 10;
		plugin.name = 'Echo';
		plugin.libraryName = 'DigiBooster Pro Echo';
		// "Echo", followed by delay, feedback, mix and cross echo
		plugin.pluginData = Uint8Array.of(0x45, 0x63, 0x68, 0x6F, settings[1], settings[3], settings[5], settings[7]);
	}
	// Encode echo parameters into fixed MIDI macros
	if(hasEchoParams) {
		for(let i = 0; i < 128; i++) snd.m_MidiCfg.Zxx[i] = `F0F08${i >> 5}${hex(Math.trunc(((i & 31) * 127) / 32), 2)}`;
	}

	const sampleChunk = getChunk('SMPL');
	if(sampleChunk.length) {
		for(let i = 1; i <= snd.m_nSamples; i++) {
			const smp = snd.Samples[i];
			const copyFrom = copySample.get(i);
			if(copyFrom !== undefined) {
				smp.nLength = snd.Samples[copyFrom].nLength;
				smp.copyWaveform(snd.Samples[copyFrom]);
				continue;
			}
			const flags = sampleChunk.u32be(), length = sampleChunk.u32be();
			if(flags & 7) {
				smp.nLength = length;
				readSample(smp, sampleChunk, { bits: flags & 4 ? 32 : flags & 2 ? 16 : 8, stereo: false, encoding: 'signed', bigEndian: true });
			}
		}
	}
	return snd;
}
