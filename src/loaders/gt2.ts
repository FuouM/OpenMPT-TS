// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_gt2.cpp.

import { defaultPlayBehaviour } from '../behaviour.ts';
import * as D from '../defs.ts';
import { MOD2XMFineTune } from '../effects.ts';
import { ModInstrument } from '../instrument.ts';
import { Event, fixupJumpTarget, type SynthEvent } from '../instrumentsynth.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { ModSample } from '../sample.ts';
import { clamp, FileReader, muldivr, roundHalfAway, spacePadded } from '../util.ts';
import { readMessage } from './extensions.ts';
import { convertModCommand, setupMODPanning } from './modtools.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const saturateRoundUint8 = (v: number): number => clamp(roundHalfAway(v), 0, 255);
const enableCutoff = (cutoff: number): number => cutoff | 0x80;

function logToLinearVolume(logVolume: number): number {
	logVolume = Math.min(logVolume, 0xFFF);
	return Math.min(roundHalfAway(Math.pow(2, (logVolume & 0xFF) / 256) * 32768), 0xFFFF) >> (15 - (logVolume >> 8));
}

/** State that is needed for converting effects. GTK files have negative format versions. */
class EffectTranslator {
	private readonly snd: SoundFile;
	private readonly fileVersion: number;
	private readonly lastNote: number[];
	private readonly lastInstr: number[];
	/** In units of 1 / TEMPO_FRACT BPM */
	private currentTempo: number;
	private currentSpeed: number;

	constructor(snd: SoundFile, fileVersion: number) {
		this.snd = snd;
		this.fileVersion = fileVersion;
		this.lastNote = [];
		this.lastInstr = [];
		this.currentTempo = snd.Order.defaultTempo;
		this.currentSpeed = snd.Order.defaultSpeed;
	}
	startPattern(): void { this.lastNote.length = this.lastInstr.length = 0; }

	/** Converts the effect of a cell whose note, instrument and volume are already known. */
	translate(m: ModCommand, chn: number, effect: number, param: number): void {
		if(m.note) this.lastNote[chn] = m.note;
		if(m.instr) this.lastInstr[chn] = m.instr;
		if(!effect || (effect >= 0xB0 && this.fileVersion < 0)) return;
		const { snd } = this;
		m.param = param;

		const isFalcon = this.fileVersion <= 5;
		const param12bit = ((effect & 0x0F) << 8) | param;
		const param4bit = Math.min(param, 0x0F), param4bitSlide = Math.min(param, 0x0E);
		const param4bitDiv32 = Math.min((param + 31) >> 5, 0x0E), param4bitDiv128 = Math.min((param + 127) >> 7, 0x0E);
		switch(effect >> 4) {
		case 0x02: // 2xxx: Set Volume
			m.setVolume(D.VOLCMD_VOLUME, Math.min(param12bit >> 2, 64));
			return;
		case 0x03: // 3xxx: Set Logarithmic Volume
			m.setVolume(D.VOLCMD_VOLUME, param12bit === 0 ? 0 : Math.min(logToLinearVolume(param12bit) >> 2, 64));
			return;
		case 0x04: // 4xxx: Panning
			m.setEffect(D.CMD_PANNING8, param12bit >> 4);
			return;
		case 0x05: // 5xxx: Linear global volume
			m.setEffect(D.CMD_GLOBALVOLUME, (param12bit + 1) >> 5);
			return;
		case 0x06: // 6xxx: Logarithmic global volume
			m.setEffect(D.CMD_GLOBALVOLUME, param12bit === 0 ? 0 : Math.min(logToLinearVolume(param12bit) >> 5, 255));
			return;
		case 0x07: // 7xyy: Roll (x = speed, yy = maximum number of repetitions, 0 = unlimited)
			m.setEffect(D.CMD_RETRIG, effect & 0x0F);
			return;
		case 0x08:
			m.command = D.CMD_RETRIG;
			if(this.fileVersion >= 0) {
				// GT2: 8xyz: Roll + Volume slide + Set balance
				if(m.volcmd === D.VOLCMD_NONE) m.setVolume(D.VOLCMD_PANNING, muldivr(effect & 0x0F, 64, 15));
			} else {
				// GTK: 8xyy: Roll + Set Linear Volume
				m.param = effect & 0x0F;
				m.setVolume(D.VOLCMD_VOLUME, (param + 3) >> 2);
			}
			return;
		case 0x09: { // 9xxx: Offset
			m.command = D.CMD_OFFSET;
			let fullOffset = param12bit;
			if(isFalcon) {
				const sample = snd.GetSampleIndex(this.lastNote[chn] ?? D.NOTE_NONE, this.lastInstr[chn] ?? 0);
				if(!fullOffset) {
					fullOffset = 1; // 9000 didn't recall last offset param
				} else if(sample !== 0) {
					const smp = snd.Samples[sample];
					if(smp.is16Bit) fullOffset >>= 1;
					// Offset beyond sample loop restarted from sample loop rather than cutting sample
					// We could probably also use a compatibility flag for this, but this is what newer GT2 versions do
					// And it avoids writing VOLCMD_OFFSET in case the parameter is very large
					if(smp.uFlags & D.CHN_LOOP && fullOffset * 256 > smp.nLength) {
						fullOffset = Math.min(((smp.nLoopStart + 8) >>> 0) >>> 8, ((smp.nLength - 1) >>> 0) >>> 8);
					}
				}
			}
			m.param = fullOffset & 0xFF;
			if(fullOffset > 0xFF && m.volcmd === D.VOLCMD_NONE) m.setVolume(D.VOLCMD_OFFSET, Math.min(fullOffset >> 8, 9));
			return;
		}
		}

		switch(effect) {
		case 0x01:
		case 0x02:
		case 0x03:
		case 0x04:
		case 0x07:
		case 0x0B:
		case 0x0F:
			convertModCommand(m, effect, param);
			if(m.command === D.CMD_TEMPO) this.currentTempo = m.param * D.TEMPO_FRACT;
			else if(m.command === D.CMD_SPEED && m.param > 0) this.currentSpeed = m.param;
			break;
		case 0x05: // 05xx: Tone portamento + vibrato
			m.command = D.CMD_TONEPORTAMENTO;
			if(m.volcmd === D.VOLCMD_NONE) m.setVolume(D.VOLCMD_VIBRATODEPTH, 0);
			break;
		case 0x06: // 06xx: Vibrato + tone portamento
			m.command = D.CMD_VIBRATO;
			if(m.volcmd === D.VOLCMD_NONE) m.setVolume(D.VOLCMD_TONEPORTAMENTO, 0);
			break;
		case 0x08: // 08xy: Detune
			if(!m.isNote() || !param) break;
			m.setEffect(D.CMD_FINETUNE, (0x80 + ((param & 0xF0) >> 1) - ((param & 0x0F) << 3)) & 0xFF);
			if(!snd.m_nInstruments) {
				// Need instruments for correct pitch wheel depth
				snd.m_nInstruments = Math.min(snd.m_nSamples, D.MAX_INSTRUMENTS - 1);
				for(let smp = 1; smp <= snd.m_nInstruments; smp++) {
					const ins = snd.Instruments[smp] = new ModInstrument(smp);
					ins.name = snd.Samples[smp].name;
					ins.nIFC = enableCutoff(0x7F);
					ins.nIFR = enableCutoff(0);
				}
			}
			break;
		case 0x09: // 09xx: Note Delay
			m.setEffect(D.CMD_MODCMDEX, 0xD0 | param4bit);
			break;
		case 0x0A: // 0Axx: Cut Note / Key Off
			m.command = D.CMD_KEYOFF;
			break;
		case 0x0C: // 0C0x: Vibrato waveform
			if(param <= 2) m.setEffect(D.CMD_MODCMDEX, 0x40 | param);
			break;
		case 0x0D: // 0Dxx: Pattern break
			m.command = D.CMD_PATTERNBREAK;
			break;
		case 0x0E: // 0E0x: Tremolo waveform
			if(param <= 2) m.setEffect(D.CMD_MODCMDEX, 0x70 | param);
			break;
		case 0x10: // 10xy: Arpeggio
			m.command = D.CMD_ARPEGGIO;
			break;
		case 0x11: // 11xx: Fine portamento up
		case 0x12: // 12xx: Fine portamento down
			m.setEffect(D.CMD_MODCMDEX, ((effect << 4) & 0xFF) | param4bitSlide);
			break;
		case 0x13: // 13xy: Roll + Volume Slide
			m.command = D.CMD_RETRIG;
			break;
		case 0x14: // 14xx: Linear volume slide up
			m.setEffect(D.CMD_VOLUMESLIDE, param4bitSlide << 4);
			break;
		case 0x15: // 15xx Linear volume slide down
			m.setEffect(D.CMD_VOLUMESLIDE, param4bitSlide);
			break;
		case 0x16: // 16xx: Logarithmic volume slide up
		case 0x17: // 17xx: Logarithmic volume slide down
			break;
		case 0x18: // 18xx: Linear volume slide up + Tone portamento
			m.setEffect(D.CMD_TONEPORTAVOL, param4bitSlide << 4);
			break;
		case 0x19: // 19xx: Linear volume slide down + Tone portamento
			m.setEffect(D.CMD_TONEPORTAVOL, param4bitSlide);
			break;
		case 0x1A: // 1Axx: Logarithmic volume slide up + Tone portamento
		case 0x1B: // 1Bxx: Logarithmic volume slide down + Tone portamento
			break;
		case 0x1C: // 1Cxx: Linear volume slide up + Vibrato
			m.setEffect(D.CMD_VIBRATOVOL, param4bitSlide << 4);
			break;
		case 0x1D: // 1Dxx: Linear volume slide down + Vibrato
			m.setEffect(D.CMD_VIBRATOVOL, param4bitSlide);
			break;
		case 0x1E: // 1Exx: Logarithmic volume slide up + Vibrato
		case 0x1F: // 1Fxx: Logarithmic volume slide down + Vibrato
			break;
		case 0xA0: // A0xx: Linear master volume slide up
			if(param) m.setEffect(D.CMD_GLOBALVOLSLIDE, param4bitDiv32 << 4);
			break;
		case 0xA1: // A1xx: Linear master volume slide down
			if(param) m.setEffect(D.CMD_GLOBALVOLSLIDE, param4bitDiv32);
			break;
		case 0xA4: // A4xx: Fine linear volume slide up
			m.setEffect(D.CMD_VOLUMESLIDE, (param4bitSlide << 4) | 0x0F);
			break;
		case 0xA5: // A5xx: Fine linear volume slide down
			m.setEffect(D.CMD_VOLUMESLIDE, param4bitSlide | 0xF0);
			break;
		case 0xA6: // A6xx: Fine linear master volume slide up
			if(param) m.setEffect(D.CMD_GLOBALVOLSLIDE, (param4bitDiv32 << 4) | 0x0F);
			break;
		case 0xA7: // A7xx: Fine linear master volume slide down
			if(param) m.setEffect(D.CMD_GLOBALVOLSLIDE, param4bitDiv32 | 0xF0);
			break;
		case 0xA8: // A8xx: Set number of ticks
			if(param) {
				m.command = D.CMD_SPEED;
				this.currentSpeed = param;
			}
			break;
		case 0xA9: // A9xx: Set fine tempo (fractional)
			// GT2 Windows version (not supported): Add xx/256 to tempo
			if(isFalcon && this.currentTempo >= D.TEMPO_FRACT) {
				// GTK / GT2 Falcon version (assuming 49170 Hz sample rate, the best possible. bigbigbt.gtk and twenty five-twenty.gtk require this sample rate)
				const samplesPerTick = (49170 * 2.5) / (this.currentTempo / D.TEMPO_FRACT) + (param * 2 - 256);
				m.setEffect(D.CMD_TEMPO, saturateRoundUint8((49170 * 5) / (samplesPerTick * 2)));
			}
			break;
		case 0xAA: // AAxx: Pattern delay
			m.setEffect(D.CMD_MODCMDEX, 0xE0 | param4bit);
			break;
		case 0xAC: // ACxx: Extra fine portamento up
			m.setEffect(D.CMD_XFINEPORTAUPDOWN, 0x10 | param4bit);
			break;
		case 0xAD: // ADxx: Extra fine portamento down
			m.setEffect(D.CMD_XFINEPORTAUPDOWN, 0x20 | param4bit);
			break;
		case 0xAE: // AExx: Pan slide left
			m.setEffect(D.CMD_PANNINGSLIDE, (param4bitSlide >> 1) << 4); // approximation
			break;
		case 0xAF: // AFxx: Pan slide right
			m.setEffect(D.CMD_PANNINGSLIDE, param4bitSlide >> 1); // approximation
			break;
		case 0xB0: // B0xy: Tremor
			m.command = D.CMD_TREMOR;
			break;
		case 0xB1: // B1xx: Pattern Loop
			m.setEffect(D.CMD_MODCMDEX, 0xB0 | param4bit);
			break;
		case 0xB2: // B2xx: Per-channel interpolation flags
		case 0xB3: // B3xx: Set Volume Envelope (we have no way to use another envelope)
			m.setEffect(D.CMD_S3MCMDEX, 0x77 + (param ? 1 : 0));
			break;
		case 0xB4: // B4xx: Set Tone Envelope (ditto)
			m.setEffect(D.CMD_S3MCMDEX, 0x7B + (param ? 2 : 0));
			break;
		case 0xB5: // B5xx: Set Panning Envelope (ditto)
			m.setEffect(D.CMD_S3MCMDEX, 0x79 + (param ? 1 : 0));
			break;
		case 0xB6: // B6xx: Set Cutoff Envelope (ditto)
			m.setEffect(D.CMD_S3MCMDEX, 0x7B + (param ? 3 : 0));
			break;
		case 0xB7: // B7xx: Set Resonance Envelope (ditto)
			break;
		case 0xBA: // BAxx: Fine Offset
			m.setEffect(D.CMD_OFFSET, (param + 15) >> 4);
			break;
		case 0xBB: // BBxx: Very Fine Offset
			m.setEffect(D.CMD_OFFSET, 1);
			break;
		case 0xBE: // BExx: Auto Tempo (adjusts tempo so that a C-2 played by the current sample will last exactly xx rows)
		case 0xBF: // BFxx: Auto Period (adjusts note frequency so that the note will last exactly xx rows)
			this.translateAutoTempo(m, chn, effect === 0xBE, param);
			break;
		case 0xC0: { // C0xy: Change sample direction after y ticks (x: 0 = invert current direction, 1 = forward, 2 = backward)
			const direction = param >> 4;
			if(direction === 1 || direction === 2) m.setEffect(D.CMD_S3MCMDEX, 0x9D + direction);
			break;
		}
		case 0xC2: // C2xx: Set linear track volume (0x10 = 0dB)
			m.setEffect(D.CMD_CHANNELVOLUME, (param * 4) & 0xFF);
			break;
		case 0xC3: // C2xx: Set logarithmic track volume (0xC0 = 0dB)
			m.setEffect(D.CMD_CHANNELVOLUME, Math.min(logToLinearVolume(param << 4) >> 6, 255));
			break;
		case 0xC4: // C4xx: Linear track volume slide up
		case 0xC6: // C6xx: Logarithmic track volume slide up
			m.setEffect(D.CMD_CHANNELVOLSLIDE, param4bitDiv128 << 4);
			break;
		case 0xC5: // C5xx: Linear track volume slide down
		case 0xC7: // C7xx: Logarithmic track volume slide down
			m.setEffect(D.CMD_CHANNELVOLSLIDE, param4bitDiv128);
			break;
		case 0xC8: // C8xx: Fine logarithmic track volume slide up
			m.setEffect(D.CMD_CHANNELVOLSLIDE, (param4bitSlide << 4) | 0x0F);
			break;
		case 0xC9: // C9xx: Fine logarithmic track volume slide down
			m.setEffect(D.CMD_CHANNELVOLSLIDE, param4bitSlide | 0xF0);
			break;
		}
	}

	private translateAutoTempo(m: ModCommand, chn: number, setTempo: boolean, param: number): void {
		// Auto Tempo crashes GT2 for Windows. Differences from GT2 for Falcon are based on the source code (assuming no crash)
		const { snd, currentTempo, currentSpeed } = this, isFalcon = this.fileVersion <= 5;
		const lastNote = this.lastNote[chn] ?? D.NOTE_NONE, lastInstr = this.lastInstr[chn] ?? 0;
		if(param === 0 || lastNote === D.NOTE_NONE || lastInstr === 0 || currentTempo < D.TEMPO_FRACT || currentSpeed <= 0) return;
		const sample = snd.GetSampleIndex(lastNote, lastInstr);
		if(!sample) return;
		const smp = snd.Samples[sample];
		let length = smp.nLength;
		if(smp.uFlags & D.CHN_LOOP) {
			length = smp.nLoopEnd;
			if(isFalcon) length = (length - smp.nLoopStart) >>> 0;
			else if(smp.uFlags & D.CHN_PINGPONGLOOP) length = (length * 2) >>> 0;
		}
		if((isFalcon && length < 1024) || !length || !smp.nC5Speed) return;

		const ins = lastInstr <= snd.m_nInstruments ? snd.Instruments[lastInstr] : null;
		const transpose = ins ? ins.NoteMap[lastNote - D.NOTE_MIN] - lastNote : 0;
		const finetune = isFalcon && setTempo ? smp.nFineTune : 0;
		const sampleRate = smp.nC5Speed * Math.pow(2, finetune / (-128 * 12) + transpose / 12);

		if(setTempo) {
			// Note: This assumes that the middle-C frequency was doubled when converting the samples
			const tempo = (2.5 * (currentSpeed * param) * (sampleRate * 0.5)) / length;
			// GT2 would divide the tempo by 2 while it's greater than 999 but we cannot store tempos above 255 here anyway
			m.setEffect(D.CMD_TEMPO, saturateRoundUint8(tempo));
			this.currentTempo = m.param * D.TEMPO_FRACT;
			return;
		}
		const sampleDurationMiddleC = length / sampleRate;
		const wantedDuration = (param * currentSpeed * 2.5) / (currentTempo / D.TEMPO_FRACT);
		const note = clamp(D.NOTE_MIDDLEC + Math.log2(sampleDurationMiddleC / wantedDuration) * 12, D.NOTE_MIN, D.NOTE_MAX);

		const hadNote = m.isNote();
		m.note = Math.floor(note);
		m.param = Math.floor(0x80 + (note - Math.floor(note)) * 64);
		if(m.param !== 0x80) m.command = D.CMD_FINETUNE;
		if(!hadNote) {
			if(m.volcmd === D.VOLCMD_NONE) m.setVolume(D.VOLCMD_TONEPORTAMENTO, 9);
			else m.setEffect(D.CMD_TONEPORTA_DURATION, 0);
		}
	}
}

function readOrders(snd: SoundFile, file: FileReader, count: number): void {
	for(const pat of file.array(count, 'u16be')) snd.Order.orders.push(pat);
}

function readSongMessage(snd: SoundFile, comment: Uint8Array): void {
	let length = comment.length;
	while(length > 0 && comment[length - 1] === 0x20) length--;
	snd.m_songMessage = readMessage(new FileReader(comment), length);
}

function setFinetune(smp: ModSample, finetune: number): void { // -8...7
	if(finetune !== 0) smp.Transpose(finetune / (12 * 8));
	smp.nFineTune = MOD2XMFineTune(finetune); // We store this because we need to undo the finetune for the auto-tempo command
}

export function loadGTK(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(206) || !file.magic('GTK')) return null;
	const fileVersion = file.u8(), songName = file.str(32), smallComment = file.bytes(160);
	const numSamples = file.u16be(), numRows = file.u16be(), numChannels = file.u16be(), numOrders = file.u16be(), restartPos = file.u16be();
	if(fileVersion < 1 || fileVersion > 4 || numSamples > 255 || !numRows || numRows > 256 || !numChannels || numChannels > 32) return null;
	if(numOrders > 256 || restartPos >= numOrders) return null;
	const eventSize = fileVersion < 4 ? 4 : 5, patternSize = eventSize * numRows * numChannels;
	if(!file.canRead((fileVersion < 3 ? 48 : 64) * numSamples + 512 + patternSize)) return null;

	const snd = create(D.MOD_TYPE_MPT, numChannels);
	snd.m_SongFlags |= D.SONG_IMPORTED;
	snd.m_playBehaviour = defaultPlayBehaviour(D.MOD_TYPE_IT);
	snd.m_playBehaviour[D.kApplyOffsetWithoutNote] = 1;
	setupMODPanning(snd);

	snd.trackerName = 'Graoumf Tracker';
	snd.formatName = `Graoumf Tracker v${fileVersion}`;
	snd.formatType = 'gtk';
	snd.charset = 'latin1_no_c1';
	snd.m_songName = spacePadded(songName);
	readSongMessage(snd, smallComment);

	snd.setNumSamples(numSamples);
	for(let i = 1; i <= numSamples; i++) {
		const smp = snd.Samples[i] = new ModSample(D.MOD_TYPE_MOD);
		smp.set16BitCuePoints();
		smp.name = spacePadded(file.str(fileVersion === 1 ? 32 : 28));
		if(fileVersion >= 3) {
			file.skip(14); // reserved
			const defaultPan = file.i16be(); // -1 = use track panning, 0...4095 otherwise
			if(defaultPan >= 0) {
				smp.uFlags |= D.CHN_PANNING;
				smp.nPan = muldivr(defaultPan, 256, 4095);
			}
		}
		let bytesPerSample = 1;
		if(fileVersion >= 2) {
			bytesPerSample = file.u16be();
			smp.nC5Speed = file.u16be();
		}
		smp.nLength = file.u32be();
		smp.nLoopStart = file.u32be();
		const loopLength = file.u32be();
		smp.nLoopEnd = (smp.nLoopStart + loopLength) >>> 0;
		if(smp.nLoopStart > 0 || loopLength > 2) smp.uFlags |= D.CHN_LOOP;
		if(bytesPerSample === 2) {
			smp.uFlags |= D.CHN_16BIT;
			smp.nLength >>>= 1;
			smp.nLoopStart >>>= 1;
			smp.nLoopEnd >>>= 1;
		}
		smp.nVolume = file.u16be();
		setFinetune(smp, file.i16be());
	}

	snd.Order.restartPos = restartPos;
	readOrders(snd, file.chunk(512), numOrders);
	const numPatterns = (Math.max(...snd.Order.orders) + 1) & 0xFFFF;

	const effects = new EffectTranslator(snd, -fileVersion), m = new ModCommand();
	for(let pat = 0; pat < numPatterns && file.canRead(patternSize); pat++) {
		const pattern = snd.insertPattern(pat, numRows);
		effects.startPattern();
		for(let row = 0; row < numRows; row++) {
			for(let chn = 0; chn < numChannels; chn++) {
				const d = file.bytes(eventSize);
				m.clear();
				if(d[0] >= 24 && d[0] < 84) m.note = d[0] + D.NOTE_MIN + 12;
				m.instr = d[1];
				effects.translate(m, chn, d[2], d[3]);
				if(d[4]) m.setVolume(D.VOLCMD_VOLUME, (d[4] + 1) >> 2);
				pattern.set(row, chn, m);
			}
		}
	}

	for(let i = 1; i <= numSamples; i++) {
		readSample(snd.Samples[i], file, { bits: snd.Samples[i].is16Bit ? 16 : 8, stereo: false, encoding: 'signed', bigEndian: true });
	}
	return snd;
}

/** Translates an "envelope", which is actually a script, and adds it to the instrument. */
function convertScriptEnvelope(instr: ModInstrument, envNum: number, envChunks: FileReader[]): void {
	if(!envNum) return;
	const chunk = envChunks.find(c => {
		c.seek(0);
		return c.u16be() === envNum;
	});
	if(!chunk) return;
	chunk.skip(20); // Name
	const keyoffOffset = chunk.u16be();
	let jumpOffset = 0;

	const offsetToIndex = new Map<number, number>();
	const events: SynthEvent[] = [Event.GTK_KeyOff(keyoffOffset)];
	const param = (): number => Math.max(chunk.u8(), 1);
	while(chunk.canRead(1)) {
		const chunkPos = (chunk.position - 24) & 0xFFFF;
		if(!jumpOffset && chunkPos >= keyoffOffset) {
			events.push(Event.StopScript());
			jumpOffset = keyoffOffset;
		}

		offsetToIndex.set(chunkPos, events.length);
		switch(chunk.u8()) {
		case 0x00: // 00: End
			events.push(Event.StopScript());
			break;
		case 0x01: // 01: Unconditional Jump
			events.push(Event.Jump(jumpOffset + chunk.u16be()));
			break;
		case 0x02: // 02: Wait
			events.push(Event.Delay(Math.max(chunk.u16be(), 1) - 1));
			break;
		case 0x03: // 03: Set Counter
			events.push(Event.SetLoopCounter(param() - 1, true));
			break;
		case 0x04: // 04: Loop
			events.push(Event.EvaluateLoopCounter(jumpOffset + chunk.u16be()));
			break;
		case 0x05: // 05: Key Off
			events.push(Event.Jump(keyoffOffset));
			break;

		case 0x80: // 80: Set Volume (16384 = 100%, max = 32767)
			events.push(Event.GTK_SetVolume(chunk.u16be()));
			break;
		case 0xA0: // A0: Set Tone (4096 = normal period)
			events.push(Event.GTK_SetPitch(chunk.u16be()));
			break;
		case 0xC0: // C0: Set Panning (2048 = normal position)
			events.push(Event.GTK_SetPanning(chunk.u16be()));
			break;

		case 0x81: // 81: Set Volume step
			events.push(Event.GTK_SetVolumeStep(chunk.i16be()));
			break;
		case 0xA1: // A1: Set Tone step
			events.push(Event.GTK_SetPitchStep(chunk.i16be()));
			break;
		case 0xC1: // C1: Set Pan step
			events.push(Event.GTK_SetPanningStep(chunk.i16be()));
			break;
		case 0x82: // 82: Set Volume speed
		case 0xA2: // A2: Set Tone speed
		case 0xC2: // C2: Set Pan speed
			events.push(Event.GTK_SetSpeed(param()));
			break;

		case 0x87: // 87: Tremor On
			events.push(Event.GTK_EnableTremor(1));
			break;
		case 0x88: // 88: Tremor Off
			events.push(Event.GTK_EnableTremor(0));
			break;
		case 0x89: // 89: Set Tremor Time 1
			events.push(Event.GTK_SetTremorTime(param(), 0));
			break;
		case 0x8A: // 8A: Set Tremor Time 2
			events.push(Event.GTK_SetTremorTime(0, param()));
			break;

		case 0x83: // 83: Tremolo On
			events.push(Event.GTK_EnableTremolo(1));
			break;
		case 0x84: // 84: Tremolo Off
			events.push(Event.GTK_EnableTremolo(0));
			break;
		case 0xA3: // A3: Vibrato On
			events.push(Event.GTK_EnableVibrato(1));
			break;
		case 0xA4: // A4: Vibrato Off
			events.push(Event.GTK_EnableVibrato(0));
			break;
		case 0x85: // 85: Set Tremolo Width
		case 0xA5: // A5: Set Vibrato Width
			events.push(Event.GTK_SetVibratoParams(param(), 0));
			break;
		case 0x86: // 86: Set Tremolo Speed
		case 0xA6: // A6: Set Vibrato Speed
			events.push(Event.GTK_SetVibratoParams(0, param()));
			break;
		}
	}
	const sorted = [...offsetToIndex].sort((a, b) => a[0] - b[0]);
	for(const e of events) fixupJumpTarget(e, sorted);
	instr.synthScripts.push(events);
}

// Flags of envelopes
const ENV_FADEOUT = 0x01, ENV_LFO = 0x02, ENV_IS_LOOPED = 0x10, ENV_HAS_SUSTAIN = 0x20;
const ENVELOPE_SIZE = 282, MAX_ENVELOPE_POINTS = 64;

interface GT2Envelope {
	numPoints: number; lfoDepth: number; lfoSpeed: number; lfoSweep: number; lfoWaveform: number; fadeOut: number; flags: number;
	loopStart: number; loopEnd: number; sustainStart: number; sustainEnd: number;
	points: { duration: number; value: number }[];
}

function readEnvelope(file: FileReader): GT2Envelope {
	const f = file.struct(ENVELOPE_SIZE);
	const [numPoints, lfoDepth, lfoSpeed, lfoSweep, lfoWaveform, fadeOut, flags, loopStart, loopEnd, , sustainStart, sustainEnd] = f.array(13, 'u16be');
	const points = Array.from({ length: MAX_ENVELOPE_POINTS }, () => ({ duration: f.u16be(), value: f.i16be() }));
	return { numPoints, lfoDepth, lfoSpeed, lfoSweep, lfoWaveform, fadeOut, flags, loopStart, loopEnd, sustainStart, sustainEnd, points };
}

function convertEnvelope(src: GT2Envelope, instr: ModInstrument, type: number): void {
	const env = instr.GetEnvelope(type);
	const [minValue, maxValue] = type === D.ENV_PANNING ? [-128, 127] : type === D.ENV_PITCH ? [-1616, 1616] : [0, 4096]; // Pitch: 9999 * 16 / 99
	let tick = 0;
	env.nodes = src.points.slice(0, src.numPoints).map(({ duration, value }) => {
		const node = { tick, value: clamp(muldivr(value + minValue, D.ENVELOPE_MAX, maxValue - minValue), 0, 255) };
		tick = (tick + Math.max(duration, 1)) & 0xFFFF;
		return node;
	});
	env.nLoopStart = src.loopStart & 0xFF;
	env.nLoopEnd = src.loopEnd & 0xFF;
	env.nSustainStart = src.sustainStart & 0xFF;
	env.nSustainEnd = src.sustainEnd & 0xFF;
	env.setFlag(D.ENV_ENABLED, !env.empty());
	env.setFlag(D.ENV_LOOP, (src.flags & ENV_IS_LOOPED) !== 0);
	env.setFlag(D.ENV_SUSTAIN, (src.flags & ENV_HAS_SUSTAIN) !== 0);
}

function createSample(snd: SoundFile, smpNum: number): ModSample {
	if(smpNum > snd.m_nSamples) snd.setNumSamples(smpNum);
	const smp = new ModSample(D.MOD_TYPE_IT);
	smp.uFlags |= snd.Samples[smpNum].uFlags & (D.CHN_16BIT | D.CHN_STEREO); // Only matters if the sample number is not unique
	smp.set16BitCuePoints();
	return (snd.Samples[smpNum] = smp);
}

function readSampleV2(chunk: FileReader, snd: SoundFile): void {
	if(!chunk.canRead(78)) return;
	const smpNum = chunk.u16be(), name = chunk.str(28);
	const type = chunk.u16be(); // 0 = memory-based, 1 = disk-based
	const bits = chunk.u16be(), endian = chunk.u16be(), numChannels = chunk.u16be();
	const defaultPan = chunk.i16be(); // -1 = use track panning, 0...4095 otherwise
	const volume = chunk.u16be(); // 0...4095, 256 = 0dB
	const finetune = chunk.i16be();
	const loopType = chunk.u16be(); // 0 = no, 1 = forward, 2 = ping-pong
	chunk.skip(2); // MIDI note
	const sampleCoding = chunk.u16be(); // 0 = PCM in module, 1 = PCM in separate file
	const filenameLen = chunk.u16be();
	chunk.skip(2); // Y panning
	const sampleFreq = chunk.u32be(); // Sample frequency of reference note
	const length = chunk.u32be(), loopStart = chunk.u32be(), loopLength = chunk.u32be();
	chunk.skip(4); // Loop buffer length
	const dataOffset = chunk.u32be();
	if(!smpNum || smpNum >= D.MAX_SAMPLES || sampleCoding > 1 || type > 1) return;

	const smp = createSample(snd, smpNum);
	smp.nGlobalVol = volume >> 2;
	if(defaultPan > 0) {
		smp.uFlags |= D.CHN_PANNING;
		smp.nPan = muldivr(defaultPan, 256, 4095);
	}
	smp.nLength = length;
	smp.nLoopStart = loopStart;
	smp.nLoopEnd = (loopStart + loopLength) >>> 0;
	smp.setFlag(D.CHN_LOOP, loopType !== 0);
	smp.setFlag(D.CHN_PINGPONGLOOP, (loopType & 2) !== 0);
	smp.nC5Speed = (sampleFreq * 2) >>> 0;
	setFinetune(smp, finetune);
	smp.name = spacePadded(name);

	if(!chunk.seek((dataOffset - 8) >>> 0)) return;
	// Loading external samples is not supported
	if(type === 0) readSample(smp, chunk, { bits: bits === 8 ? 8 : 16, stereo: numChannels !== 1, interleaved: true, encoding: 'signed', bigEndian: endian === 0 });
	smp.filename = chunk.cstr(filenameLen).slice(0, 21);
}

function readSampleV1(chunk: FileReader, snd: SoundFile): void {
	if(!chunk.canRead(56)) return;
	const smpNum = chunk.u16be(), name = chunk.str(28);
	const flags = chunk.u16be(); // 1 = stereo, 2 = ping-pong
	const defaultPan = chunk.i16be(); // -1 = use track panning, 0...4095 otherwise
	const bits = chunk.u16be(), sampleFreq = chunk.u16be();
	const length = chunk.u32be(), loopStart = chunk.u32be();
	const loopLength = chunk.u32be(); // Loop is deactivated if loopStart = 0 and loopLength = 2
	const volume = chunk.i16be(); // 0...255
	const finetune = chunk.i16be(), sampleCoding = chunk.u16be();
	if(!smpNum || smpNum >= D.MAX_SAMPLES || sampleCoding !== 0) return;

	const smp = createSample(snd, smpNum);
	smp.nGlobalVol = (volume >>> 2) & 0xFFFF;
	if(defaultPan > 0) {
		smp.uFlags |= D.CHN_PANNING;
		smp.nPan = muldivr(defaultPan, 256, 4095);
	}
	const shift = bits === 16 ? 1 : 0;
	smp.nLength = length >>> shift;
	smp.nLoopStart = loopStart >>> shift;
	smp.nLoopEnd = (loopStart + loopLength) >>> shift;
	smp.setFlag(D.CHN_LOOP, loopStart > 0 || loopLength > 2);
	smp.setFlag(D.CHN_PINGPONGLOOP, (flags & 2) !== 0);
	smp.nC5Speed = sampleFreq * 2;
	setFinetune(smp, finetune);
	smp.name = spacePadded(name);
	readSample(smp, chunk, { bits: bits === 8 ? 8 : 16, stereo: (flags & 1) !== 0, interleaved: true, encoding: 'signed', bigEndian: true });
}

/** Parses the number at the start of a string. Invalid numbers are zero. */
function parseNumber(s: string): number {
	const v = Number(/^[ \t\n\v\f\r]*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d*)?)/.exec(s)?.[1] ?? 0);
	return Number.isFinite(v) ? v : 0;
}

// Flags of the instrument filter
const FLT_ENABLED = 0x01, FLT_VEL_TO_CUTOFF = 0x02, FLT_VEL_TO_RESO = 0x04, FLT_TYPE_MASK = 0x18, FLT_TYPE_LOWPASS = 0x00, FLT_TYPE_HIGHPASS = 0x08;

function readInstrument(chunk: FileReader, snd: SoundFile, envChunks: { volume: FileReader[]; pitch: FileReader[]; panning: FileReader[] }): void {
	if(!chunk.canRead(308)) return;
	const insNum = chunk.u16be(), name = chunk.str(28);
	const type = chunk.u16be(); // 0 = sample-based
	const defaultVelocity = chunk.u16be(); // 0...256
	const defaultPan = chunk.i16be(); // -1 = use track panning, 0...4095 otherwise
	const volEnv = chunk.u16be(), toneEnv = chunk.u16be(), panEnv = chunk.u16be(), cutoffEnv = chunk.u16be(); // 0 = no envelope
	chunk.skip(6); // Resonance envelope, reserved
	const version = chunk.u16be(); // 0...2
	const samples = Array.from({ length: 128 }, () => ({ num: chunk.u8(), transpose: chunk.i8() }));
	if(type !== 0 || !insNum || insNum >= D.MAX_INSTRUMENTS) return;

	const instr = new ModInstrument();
	while(snd.Instruments.length < insNum) snd.Instruments.push(null);
	snd.Instruments[insNum] = instr;
	snd.m_nInstruments = Math.max(snd.m_nInstruments, insNum);
	instr.name = spacePadded(name);
	if(defaultPan > 0) {
		instr.dwFlags |= D.INS_SETPANNING;
		instr.nPan = muldivr(defaultPan, 256, 4095);
	}
	samples.forEach(({ num, transpose }, i) => {
		instr.Keyboard[i] = num;
		instr.NoteMap[i] = clamp(instr.NoteMap[i] + transpose, D.NOTE_MIN, D.NOTE_MAX);
	});
	const usedSamples = [...new Set(instr.Keyboard)].filter(smp => smp > 0 && smp <= snd.m_nSamples).map(smp => snd.Samples[smp]);
	for(const smp of usedSamples) smp.nVolume = defaultVelocity;

	instr.nIFC = enableCutoff(0x7F);
	instr.nIFR = enableCutoff(0);

	if(version === 0) {
		// Old "envelopes"
		instr.nFadeOut = volEnv ? 0 : 32768;
		convertScriptEnvelope(instr, volEnv, envChunks.volume);
		convertScriptEnvelope(instr, panEnv, envChunks.panning);
		convertScriptEnvelope(instr, toneEnv, envChunks.pitch);
		return;
	}

	const ext = new FileReader(version === 1 ? chunk.bytes(98) : chunk.bytes(102));
	const filterFlags = ext.u16be();
	const maxVelFreq = ext.str(24); // Cutoff frequency for the minimum velocity (256); <= 20: Multiple of the note frequency, > 20: Fixed frequency in Hz
	ext.skip(24); // Cutoff frequency for the maximum velocity (0); ditto
	const maxVelReso = ext.str(24); // Q (resonance) value for the minimum velocity (256)
	ext.skip(24); // Q (resonance) value for the maximum velocity (0)
	ext.skip(3); // Pitch / pan center, pitch / pan separation, accent (all unused)
	const numEnvelopes = ext.u8();

	const filterEnabled = (filterFlags & FLT_ENABLED) !== 0;
	if(filterEnabled) {
		const filterType = filterFlags & FLT_TYPE_MASK;
		if(filterType === FLT_TYPE_LOWPASS) instr.filterMode = D.FilterMode.LowPass;
		else if(filterType === FLT_TYPE_HIGHPASS) instr.filterMode = D.FilterMode.HighPass;
		if(filterFlags & FLT_VEL_TO_CUTOFF) {
			// Note: we're missing the velocity to cutoff modulation here, and also the envelope is added on top of this in GT2, while we multiply it.
			const maxCutoff = parseNumber(maxVelFreq);
			// Inverse of the cutoff formula with extended filter range
			if(maxCutoff > 20) instr.nIFC = enableCutoff(roundHalfAway(clamp((Math.log(maxCutoff) - 4.8737671609324025) * (20 / Math.LN2), 0, 127)));
		}
		if(filterFlags & FLT_VEL_TO_RESO) {
			instr.nIFR = enableCutoff(Math.min(saturateRoundUint8((parseNumber(maxVelReso) * 127) / 24), 0x7F));
		}
	}

	const envEnabled = [volEnv !== 0, toneEnv !== 0, panEnv !== 0, cutoffEnv !== 0 && filterEnabled];
	const envType = [D.ENV_VOLUME, D.ENV_PITCH, D.ENV_PANNING, D.ENV_PITCH];
	for(let i = 0; i < numEnvelopes; i++) {
		const envelope = readEnvelope(chunk);
		if(!envEnabled[i]) continue;
		// Only import cutoff envelope if it wouldn't overwrite pitch envelope
		if(i === 3 && instr.PitchEnv.dwFlags & D.ENV_ENABLED) continue;
		convertEnvelope(envelope, instr, envType[i]);
		if(i === 3) instr.PitchEnv.setFlag(D.ENV_FILTER);

		if(envType[i] === D.ENV_VOLUME) {
			instr.nFadeOut = envelope.flags & ENV_FADEOUT ? envelope.fadeOut & 0x7FFF : 0; // High bit = logarithmic flag
		} else if(envType[i] === D.ENV_PITCH && envelope.flags & ENV_LFO) {
			const vibType = [D.VIB_SINE, D.VIB_SQUARE, D.VIB_SINE, D.VIB_RAMP_UP, D.VIB_RAMP_DOWN, D.VIB_RANDOM][envelope.lfoWaveform] ?? D.VIB_SINE;
			for(const smp of usedSamples) {
				smp.nVibType = vibType;
				smp.nVibSweep = Math.floor(255 / Math.max(envelope.lfoSweep, 1));
				smp.nVibDepth = Math.min(muldivr(envelope.lfoDepth, 64, 100), 255);
				smp.nVibRate = Math.min(Math.floor(256 / Math.max(envelope.lfoSpeed, 1)), 255);
			}
		}
	}
}

function readPattern(chunk: FileReader, snd: SoundFile, effects: EffectTranslator): void {
	if(!chunk.canRead(24)) return;
	const patNum = chunk.u16be(), name = chunk.str(16);
	const codingVersion = chunk.u16be(), numRows = chunk.u16be(), numTracks = chunk.u16be();
	if(!chunk.canRead(5 * numRows * numTracks) || codingVersion > 1) return;
	if(!numRows || numRows > D.MAX_PATTERN_ROWS || patNum === D.PATTERNINDEX_INVALID || snd.Patterns[patNum]) return;

	const pattern = snd.insertPattern(patNum, numRows), m = new ModCommand();
	pattern.name = spacePadded(name);
	effects.startPattern();
	for(let row = 0; row < numRows; row++) {
		for(let chn = 0; chn < numTracks; chn++) {
			const note = chunk.u8(), instr = chunk.u8(), effect = chunk.u8(), param = chunk.u8(), volume = chunk.u8();
			m.clear();
			if(note > 0 && note <= D.NOTE_MAX - D.NOTE_MIN) m.note = note + D.NOTE_MIN;
			m.instr = instr;
			if(volume) {
				m.volcmd = D.VOLCMD_VOLUME;
				if(codingVersion === 0) m.vol = volume >> 2;
				else if(volume >= 0x10 && volume <= 0x50) m.vol = volume - 0x10;
			}
			effects.translate(m, chn, effect, param);
			if(chn < snd.GetNumChannels()) pattern.set(row, chn, m);
		}
	}
}

export function loadGT2(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	const HEADER_SIZE = 236;
	if(!file.canRead(HEADER_SIZE) || !file.magic('GT2')) return null;
	const fileVersion = file.u8(), headerSize = file.u32be(), songName = file.str(32), smallComment = file.bytes(160);
	const day = file.u8(), month = file.u8(), year = file.u16be(), trackerName = file.str(24);
	// The following fields are only present in version 0-5.
	const speed = file.u16be(), tempo = file.u16be(), masterVol = file.u16be(), numPannedTracks = file.u16be();
	if(fileVersion > 9 || year < 1980 || year > 9999) return null;
	const isFalcon = fileVersion <= 5;
	if(isFalcon && (!speed || !tempo || masterVol > 0xFFF || numPannedTracks > 99)) return null;
	if(!file.canRead(Math.max(headerSize, HEADER_SIZE) - HEADER_SIZE + 20)) return null; // 10 bytes each for required PATS and SONG chunks

	const pannedTracks = isFalcon && file.canRead(numPannedTracks * 2) ? file.array(numPannedTracks, 'u16be') : [];
	file.seek(headerSize);

	const chunks: { id: string; data: FileReader }[] = [];
	while(file.canRead(8)) {
		const id = file.str(4), length = Math.max(file.u32be(), 8) - 8;
		chunks.push({ id, data: file.chunk(length) });
		if(id === 'ENDC') break;
	}
	const getChunks = (id: string): FileReader[] => chunks.filter(c => c.id === id).map(c => c.data);
	const getChunk = (id: string): FileReader => getChunks(id)[0] ?? new FileReader(new Uint8Array(0));

	const channels = getChunk('PATS').u16be();
	if(channels < 1 || channels > D.MAX_BASECHANNELS) return null;
	let chunk = getChunk('SONG');
	if(!chunk.canRead(2)) return null;

	const snd = create(D.MOD_TYPE_MPT, channels);
	snd.m_SongFlags |= D.SONG_IMPORTED | D.SONG_EXFILTERRANGE;
	snd.m_playBehaviour = defaultPlayBehaviour(D.MOD_TYPE_IT);
	snd.m_playBehaviour[D.kFT2ST3OffsetOutOfRange] = isFalcon ? 0 : 1;
	snd.m_playBehaviour[D.kApplyOffsetWithoutNote] = 1;
	snd.m_fileHistory.push({ fatDate: (clamp(day, 1, 31) | (clamp(month, 1, 12) << 5) | ((year - 1980) << 9)) & 0xFFFF, fatTime: 0, openTime: 0 });

	snd.trackerName = spacePadded(trackerName).replace(/[\x80-\xFF]/g, '\uFFFD');
	snd.formatName = `Graoumf Tracker ${isFalcon ? '' : '2 '}v${fileVersion}`;
	snd.formatType = 'gt2';
	snd.charset = 'latin1_no_c1';
	snd.m_songName = spacePadded(songName);

	snd.m_nSamplePreAmp = 256;
	snd.m_nDefaultGlobalVolume = Math.floor(384 / (3 + channels)); // See documentation on command 5xxx: Default linear master volume is 12288 / (3 + number of channels)
	if(isFalcon) {
		snd.Order.setDefaultSpeed(speed);
		snd.Order.setDefaultTempoInt(tempo);
		snd.m_nDefaultGlobalVolume = Math.min(muldivr(masterVol, D.MAX_GLOBAL_VOLUME, 4095), D.MAX_GLOBAL_VOLUME);
		pannedTracks.slice(0, channels).forEach((pan, chn) => (snd.ChnSettings[chn].nPan = Math.min(muldivr(pan, 256, 4095), 256)));
	}

	const numOrders = chunk.u16be();
	snd.Order.restartPos = chunk.u16be();
	readOrders(snd, chunk, Math.min(numOrders, chunk.bytesLeft >> 1));

	chunk = getChunk('XCOM');
	if(chunk.canRead(3)) snd.m_songMessage = readMessage(chunk, chunk.u16be());
	else readSongMessage(snd, smallComment);

	chunk = getChunk('TCN1');
	if(chunk.u8() === 0 && chunk.seek(2648)) {
		// Only channel mute status is of interest here
		const muteStatus = chunk.u32be();
		snd.ChnSettings.slice(0, 32).forEach((settings, i) => {
			if(!(muteStatus & (1 << i))) settings.dwFlags |= D.CHN_MUTE;
		});
	}

	chunk = getChunk('TCN2');
	if(chunk.canRead(12)) {
		const [chunkVersion, bpmInt, bpmFract, defaultSpeed, timeSigNum, timeSigDenum] = chunk.array(6, 'u16be');
		snd.Order.setDefaultTempo(clamp(bpmInt, 32, 999) * D.TEMPO_FRACT + muldivr(bpmFract, D.TEMPO_FRACT, 65536));
		snd.Order.setDefaultSpeed(clamp(defaultSpeed, 1, 255));
		snd.m_nDefaultRowsPerBeat = Math.floor(16 / clamp(timeSigDenum, 1, 16));
		snd.m_nDefaultRowsPerMeasure = snd.m_nDefaultRowsPerBeat * clamp(timeSigNum, 1, 16);
		if(chunkVersion >= 1) {
			const periodMode = chunk.u16be();
			if(!periodMode) snd.m_SongFlags |= D.SONG_LINEARSLIDES;
		}
	}

	chunk = getChunk('TVOL');
	if(chunk.canRead(2)) {
		const numChannels = Math.min(chunk.u16be(), channels);
		for(let chn = 0; chn < numChannels; chn++) snd.ChnSettings[chn].nVolume = Math.min(chunk.u16be(), 4096) >> 6;
	}

	// There can be more than one mix preset, but we only care about the first one (which appears to be the one that's always active when loading a file)
	chunk = getChunk('MIXP');
	if(chunk.canRead(56)) {
		chunk.skip(34); // Number, name
		const trackType = chunk.u16be();
		chunk.skip(2); // Track index
		const numTracks = chunk.u16be(), volWet = chunk.u16be(); // 0..1000..FFFF
		chunk.skip(6); // Panning of the wet signal, volume and panning of the dry signal
		const version = chunk.u16be();
		chunk.skip(6); // Stereo flag, reserved
		if(trackType === 4 && version === 0x101) {
			snd.m_nDefaultGlobalVolume = muldivr(Math.min(volWet, 0x4000), D.MAX_GLOBAL_VOLUME, 0x1000);
			for(let i = 0; i < numTracks; i++) {
				const track = chunk.struct(8), type = track.u8();
				track.skip(1); // Effects tracks: 0 = wet, 1 = dry
				const index = track.u16be(), volume = track.u16be(), balance = track.u16be(); // Volume: 0..1000..FFFF, balance: 0..800..FFF
				if(type === 0 && index < channels) {
					snd.ChnSettings[index].nPan = muldivr(balance, 256, 0xFFF);
					snd.ChnSettings[index].nVolume = muldivr(volume, 64, 0x1000) & 0xFF;
				}
			}
		}
	}

	for(const c of getChunks('SAM2')) readSampleV2(c, snd);
	for(const c of getChunks('SAMP')) readSampleV1(c, snd);

	const envChunks = { volume: getChunks('VENV'), pitch: getChunks('TENV'), panning: getChunks('PENV') };
	for(const c of getChunks('INST')) readInstrument(c, snd, envChunks);

	const effects = new EffectTranslator(snd, fileVersion);
	for(const c of getChunks('PATD')) readPattern(c, snd, effects);

	chunk = getChunk('TNAM');
	if(chunk.canRead(2 + 36)) {
		const numNames = chunk.u16be();
		for(let i = 0; i < numNames && chunk.canRead(36); i++) {
			const type = chunk.u16be(), track = chunk.u16be(), name = spacePadded(chunk.str(32));
			if(type === 0 && track < channels) snd.ChnSettings[track].szName = name.slice(0, 19);
		}
	}
	return snd;
}
