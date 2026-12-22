// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_puma.cpp.

import * as D from '../defs.ts';
import { ModInstrument } from '../instrument.ts';
import { Event, type SynthEvent } from '../instrumentsynth.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { FileReader, nullTerminated } from '../util.ts';
import { FC_WAVEFORMS } from './fc.ts';
import { setupMODPanning } from './modtools.ts';
import { readSample, type SampleFormat } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const HEADER_SIZE = 80, PLAYLIST_ENTRY_SIZE = 14, NUM_ROWS = 32, NUM_WAVEFORMS = 42;
const FORMAT: SampleFormat = { bits: 8, stereo: false, encoding: 'signed' };

/** Returns null if the script is invalid. */
function translateScript(instr: ModInstrument, file: FileReader, isVolume: boolean): SynthEvent[] | null {
	const events: SynthEvent[] = [];
	for(let isFirst = true; file.canRead(4); isFirst = false) {
		const data = file.bytes(4);
		if(isFirst && isVolume && data[0] !== 0xC0) return null;
		switch(data[0]) {
		case 0xA0: // Volume ramp / pitch ramp
			events.push(isVolume ? Event.Puma_VolumeRamp(Math.min(data[1], 64), Math.min(data[2], 64), data[3]) : Event.Puma_PitchRamp(data[1], data[2], data[3]));
			break;
		case 0xB0: // Jump
			if(data[1] & 3) return null;
			events.push(Event.Jump(data[1] / 4));
			return events;
		case 0xC0: // Set waveform / -
			if(!isVolume) return null;
			events.push(Event.Puma_SetWaveform(data[1], data[2], data[3]));
			if(isFirst) instr.Keyboard.fill(data[1] + 1);
			break;
		case 0xD0: // - / Set pitch
			// Odd values can be entered in the editor but playback will freeze
			if(data[1] & 1 || isVolume) return null;
			events.push(Event.Puma_SetPitch(data[1], data[3]));
			break;
		case 0xE0: // Stop sound / End of script
			events.push(isVolume ? Event.Puma_StopVoice() : Event.StopScript());
			return events;
		default:
			if(!isVolume && String.fromCharCode(...data) === 'inst') {
				// vimto-02.puma has insf chunks that only consist of a single D0 00 00 01
				file.seek(file.position - 4);
				return events.length ? events : null;
			}
			return null;
		}
	}
	return events.length ? events : null;
}

export function loadPuma(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(HEADER_SIZE)) return null;
	const songName = file.str(12);
	const lastOrder = file.u16be(); // "LoopTrack" in GUI
	const numPatterns = file.u16be(), numInstruments = file.u16be(), unknown = file.u16be();
	const sampleOffset = file.array(10, 'u32be'), sampleLength = file.array(10, 'u16be'); // Length in words
	if(/[\x01-\x1F\x80-\xFF]/.test(songName)) return null;
	if(lastOrder > 255 || !numPatterns || numPatterns > 128 || !numInstruments || numInstruments > 32 || unknown) return null;
	const numOrders = lastOrder + 1;
	const additionalSize = numOrders * PLAYLIST_ENTRY_SIZE + numPatterns * 8 + 4 + numInstruments * 16 + 4;
	for(let i = 0; i < 10; i++) {
		if(sampleLength[i] > 0 && !sampleOffset[i]) return null;
		if(sampleOffset[i] > 0x100000) return null;
		if(sampleOffset[i] > 0 && sampleOffset[i] < HEADER_SIZE + additionalSize) return null;
	}
	if(!file.canRead(additionalSize)) return null;

	const orders = Array.from({ length: numOrders }, () => ({
		channels: Array.from({ length: 4 }, () => ({ pattern: file.u8(), instrTranspose: file.i8(), noteTranspose: file.i8() })),
		speed: file.u8(),
		zero: file.u8(),
	}));

	const patternData: Uint8Array[] = [];
	for(let pat = 0; pat < numPatterns; pat++) {
		if(!file.magic('patt')) return null;
		const pattern = new Uint8Array(NUM_ROWS * 3);
		let row = 0;
		while(row < NUM_ROWS && file.canRead(4)) {
			const d = file.bytes(4);
			if(d[0] & 1 || !d[3] || d[3] > NUM_ROWS - row) return null;
			pattern.set(d.subarray(0, 3), row * 3);
			row += d[3];
		}
		patternData.push(pattern);
	}
	if(!file.magic('patt')) return null;
	for(const { channels, speed, zero } of orders) {
		if(speed > 15 || zero || channels.some(c => c.pattern >= 128 || c.noteTranspose & 1 || Math.abs(c.noteTranspose) > 48)) return null;
	}

	const snd = create(D.MOD_TYPE_MOD, 4);
	setupMODPanning(snd);
	snd.m_SongFlags |= D.SONG_IMPORTED | D.SONG_ISAMIGA | D.SONG_FASTPORTAS;
	snd.setNumSamples(10 + NUM_WAVEFORMS);
	snd.m_nInstruments = numInstruments;
	snd.m_playBehaviour[D.kMODSampleSwap] = 1;
	snd.m_songName = nullTerminated(songName);

	const m = new ModCommand();
	orders.forEach(({ channels, speed }, ord) => {
		snd.Order.orders.push(ord);
		const pattern = snd.insertPattern(ord, NUM_ROWS);
		channels.forEach((info, chn) => {
			const src = patternData[info.pattern];
			if(!src) return;
			// Auto-portmentos appear to stop on pattern transitions and revert to the note's original pitch.
			let autoPorta: number = D.VOLCMD_NONE;
			for(let row = 0; row < NUM_ROWS; row++) {
				const p0 = src[row * 3], p1 = src[row * 3 + 1];
				m.clear();
				if(p0) m.note = (D.NOTE_MIDDLEC - 49 + Math.trunc((p0 + info.noteTranspose) / 2)) & 0xFF;
				if(p1 & 0x1F) m.instr = ((p1 & 0x1F) + info.instrTranspose) & 0x1F;
				if(!m.instr && m.note !== D.NOTE_NONE) m.instr = 99;
				m.param = src[row * 3 + 2];
				switch(p1 >> 5) {
				case 1:
					m.command = D.CMD_VOLUME;
					break;
				case 2:
					autoPorta = m.param ? D.VOLCMD_PORTADOWN : D.VOLCMD_NONE;
					if(m.param) m.command = D.CMD_PORTAMENTODOWN;
					break;
				case 3:
					autoPorta = m.param ? D.VOLCMD_PORTAUP : D.VOLCMD_NONE;
					if(m.param) m.command = D.CMD_PORTAMENTOUP;
					break;
				}
				if(m.command !== D.CMD_PORTAMENTOUP && m.command !== D.CMD_PORTAMENTODOWN) {
					if(m.note !== D.NOTE_NONE) autoPorta = D.VOLCMD_NONE;
					else if(autoPorta !== D.VOLCMD_NONE) m.volcmd = autoPorta;
				}
				pattern.set(row, chn, m);
			}
		});
		if(speed) pattern.writeEffect(0, D.CMD_SPEED, speed, { retryRow: 'next', module: snd });
	});

	for(let ins = 1; ins <= numInstruments; ins++) {
		if(!file.magic('inst')) return null;
		const instr = snd.Instruments[ins] = new ModInstrument();
		const volScript = translateScript(instr, file, true);
		if(!volScript || !file.magic('insf')) return null;
		const pitchScript = translateScript(instr, file, false);
		if(!pitchScript) return null;
		instr.synthScripts = [volScript, pitchScript];
	}
	if(!file.magic('inst')) return null;

	for(let smp = 0; smp < 10; smp++) {
		if(!sampleLength[smp]) continue;
		if(!file.seek(sampleOffset[smp])) return null;
		snd.Samples[smp + 1].nLength = sampleLength[smp] * 2;
		readSample(snd.Samples[smp + 1], file, FORMAT);
	}
	// The waveforms are those of Future Composer, split into chunks of 32 bytes
	const waveforms = new FileReader(FC_WAVEFORMS);
	for(let i = 0; i < NUM_WAVEFORMS; i++) {
		const smp = snd.Samples[i + 11];
		smp.nLength = smp.nLoopEnd = 32;
		smp.uFlags |= D.CHN_LOOP;
		readSample(smp, waveforms, FORMAT);
	}

	snd.formatName = snd.trackerName = 'Puma Tracker';
	snd.formatType = 'puma';
	snd.charset = 'amiga_no_c1';
	return snd;
}
