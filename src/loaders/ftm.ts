// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_ftm.cpp.

import * as D from '../defs.ts';
import { decodeText } from '../charset.ts';
import { Event, fixupJumpTarget } from '../instrumentsynth.ts';
import { ModCommand } from '../modcommand.ts';
import type { SoundFile } from '../module.ts';
import { FileReader, muldivr, nullTerminated, saturateRoundUint32 } from '../util.ts';
import { readSample } from './sampleio.ts';
import type { ModuleFactory } from './types.ts';

const HEADER_SIZE = 82, SAMPLE_HEADER_SIZE = 32, NUM_CHANNELS = 8, STOP_INDEX = 0xFFFE, MAX_NESTED_LOOPS = 16;

/** Translates the effect scripts, which all become part of the global script. Returns the defined effects, or null if the data is invalid. */
function translateScripts(file: FileReader, numEffects: number, rowsPerMeasure: number, snd: SoundFile): Set<number> | null {
	const events = snd.m_globalScript, offsetToIndex = new Map<number, number>(), effectDefined = new Set<number>();
	for(let effect = 0; effect < numEffects; effect++) {
		const effectHeader = file.struct(4), numLines = effectHeader.u16be(), index = effectHeader.u16be();
		if(numLines > 0x200 || index > 63 || offsetToIndex.has(index << 10)) return null;
		effectDefined.add(index);
		events.push(Event.Jump(STOP_INDEX), Event.JumpMarker(index), Event.FTM_SetWorkTrack(0xFF, false), Event.FTM_SetInterrupt(0xFFFF, 0xFF));

		const items = file.exact(numLines * 4);
		for(let i = 0; i < numLines; i++) {
			const [type, d0, d1, d2] = items.subarray(i * 4);
			const u24 = (d0 << 16) | (d1 << 8) | d2, u16 = u24 & 0xFFFF, lo = u24 & 0xFFF, hi = u24 >> 12;
			const jumpTarget = (index << 10) | Math.min(lo, 0x200);
			offsetToIndex.set((index << 10) | i, events.length);
			switch(type) {
			case 0: // NOP [......]
				break;
			case 1: // WAIT t TICKS [..tttt]
				events.push(u16 ? Event.Delay(u16 - 1) : Event.StopScript());
				break;
			case 2: // GOTO LINE l [...lll]
				events.push(Event.Jump(jumpTarget));
				break;
			case 3: // LOOP x TIMES TO l [xxxlll]
				events.push(Event.SetLoopCounter(hi, false), Event.EvaluateLoopCounter(jumpTarget));
				break;
			case 4: // GOTO EFF e / LINE l [eeelll]
				events.push(Event.Jump((hi << 10) | (jumpTarget & 0x3FF)));
				break;
			case 5: // END OF EFFECT [......]
				events.push(Event.Jump(STOP_INDEX));
				break;
			case 6: // IF PITCH=v GOTO l [ppplll]
			case 7: // IF PITCH<v GOTO l [ppplll]
			case 8: // IF PITCH>v GOTO l [ppplll]
			case 9: // IF VOLUM=v GOTO l [vvvlll]
			case 10: // IF VOLUM<v GOTO l [vvvlll]
			case 11: // IF VOLUM>v GOTO l [vvvlll]
				events.push(Event.FTM_SetCondition(hi, type - 6), Event.JumpIfTrue(jumpTarget));
				break;
			case 12: // ON NEWPIT. GOTO l [...lll]
			case 13: // ON NEWVOL. GOTO l [...lll]
			case 14: // ON NEWSAM. GOTO l [...lll]
			case 15: // ON RELEASE GOTO l [...lll]
			case 16: // ON PB GOTO l [...lll]
			case 17: // ON VD GOTO l [...lll]
				events.push(Event.FTM_SetInterrupt(jumpTarget, 1 << (type - 12)));
				break;
			case 18: // PLAY CURR. SAMPLE [......]
				events.push(Event.FTM_PlaySample());
				break;
			case 19: // PLAY QUIET SAMPLE [......]
				events.push(Event.NoteCut());
				break;
			case 20: // PLAYPOSITION = [.ppppp]
				events.push(Event.SampleOffset((u24 & 0xFFFFF) << 1));
				break;
			case 21: // PLAYPOSITION ADD [.ppppp]
				events.push(Event.SampleOffsetAdd((u24 & 0xFFFFF) << 1));
				break;
			case 22: // PLAYPOSITION SUB [.ppppp]
				events.push(Event.SampleOffsetSub((u24 & 0xFFFFF) << 1));
				break;
			case 23: // PITCH = [...ppp]
				events.push(Event.FTM_SetPitch(Math.min(lo, 0x10F)));
				break;
			case 24: // DETUNE = [...ddd]
				events.push(Event.FTM_SetDetune(lo));
				break;
			case 25: // DETUNE/PITCH ADD [dddppp]
			case 26: { // DETUNE/PITCH SUB [dddppp]
				const sign = type === 26 ? -1 : 1;
				events.push(Event.FTM_AddDetune(hi * sign), Event.FTM_AddPitch(lo * sign));
				break;
			}
			case 27: // VOLUME = [....vv]
				events.push(Event.FTM_SetVolume(d2));
				break;
			case 28: // VOLUME ADD [....vv]
			case 29: // VOLUME SUB [....vv]
				events.push(Event.FTM_AddVolume(type === 29 ? -d2 : d2));
				break;
			case 30: // CURRENT SAMPLE = [....ss]
				events.push(Event.FTM_SetSample(d2));
				break;
			case 31: // SAMPLESTART = [.sssss]
			case 32: // SAMPLESTART ADD [.sssss]
			case 33: // SAMPLESTART SUB [.sssss]
				events.push(Event.FTM_SetSampleStart(Math.min((u24 & 0xFFFFF) >> 1, 0xFFFF), type - 31));
				break;
			case 34: // ONESHOTLENGTH = [..oooo]
			case 35: // ONESHOTLENGTH ADD [..oooo]
			case 36: // ONESHOTLENGTH SUB [..oooo]
				events.push(Event.FTM_SetOneshotLength(u16, type - 34));
				break;
			case 37: // REPEATLENGTH = [..rrrr]
			case 38: // REPEATLENGTH ADD [..rrrr]
			case 39: // REPEATLENGTH SUB [..rrrr]
				events.push(Event.FTM_SetRepeatLength(u16, type - 37));
				break;
			case 40: // GET PIT.OF TRACK [.....t]
			case 41: // GET VOL.OF TRACK [.....t]
			case 42: // GET SAM.OF TRACK [.....t]
			case 43: // CLONE TRACK [.....t]
				events.push(Event.FTM_CloneTrack(d2 & 0x07, 1 << (type - 40)));
				break;
			case 44: // 1ST LFO START [mfssdd]
			case 45: // 1ST LFO SP/DE ADD [..ssdd]
			case 46: // 1ST LFO SP/DE SUB [..ssdd]
			case 47: // 2ND LFO START [mfssdd]
			case 48: // 2ND LFO SP/DE ADD [..ssdd]
			case 49: // 2ND LFO SP/DE SUB [..ssdd]
			case 50: // 3RD LFO START [mfssdd]
			case 51: // 3RD LFO SP/DE ADD [..ssdd]
			case 52: // 3RD LFO SP/DE SUB [..ssdd]
			case 53: // 4TH LFO START [mfssdd]
			case 54: // 4TH LFO SP/DE ADD [..ssdd]
			case 55: { // 4TH LFO SP/DE SUB [..ssdd]
				const lfo = Math.floor((type - 44) / 3), action = (type - 44) % 3;
				if(action === 0) events.push(Event.FTM_StartLFO(lfo, d0));
				events.push(Event.FTM_LFOAddSub(lfo | (action === 2 ? 4 : 0), d1, d2));
				break;
			}
			case 56: // WORK ON TRACK t [.....t]
			case 57: // WORKTRACK ADD [.....t]
				events.push(Event.FTM_SetWorkTrack(d2 & 0x07, type === 57));
				break;
			case 58: // GLOBAL VOLUME = [....vv]
				events.push(Event.FTM_SetGlobalVolume(muldivr(d2, D.MAX_GLOBAL_VOLUME, 64)));
				break;
			case 59: // GLOBAL SPEED = [..ssss]
				events.push(Event.FTM_SetTempo(u16));
				break;
			case 60: // TICKS PER LINE = [....tt]
				events.push(Event.FTM_SetSpeed(d2));
				break;
			case 61: // JUMP TO SONGLINE [..llll]
				events.push(Event.FTM_SetPlayPosition(Math.floor(u16 / rowsPerMeasure), u16 % rowsPerMeasure));
				break;
			}
		}
	}
	if(numEffects) {
		events.push(Event.JumpMarker(64));
		offsetToIndex.set(STOP_INDEX, events.length);
		events.push(Event.FTM_SetInterrupt(0xFFFF, 0xFF));
	}
	const sorted = [...offsetToIndex].sort((a, b) => a[0] - b[0]);
	for(const e of events) fixupJumpTarget(e, sorted);
	return effectDefined;
}

interface PatternLoopPoint { order: number; row: number; channel: number; param: number }

/** Unrolls the pattern loops in the order list. There can be 16 nested loops at most. */
function evaluatePatternLoops(loopPoints: PatternLoopPoint[], snd: SoundFile): void {
	loopPoints.sort((a, b) => a.order - b.order || a.row - b.row || a.channel - b.channel);
	const { orders } = snd.Order, activeLoops: { start: number; count: number }[] = [];
	let ordersInserted = 0;
	for(const { order, param } of loopPoints) {
		const ord = (order + ordersInserted) & 0xFFFF;
		if(param) {
			if(activeLoops.length < MAX_NESTED_LOOPS) activeLoops.push({ start: ord, count: param });
		} else if(activeLoops.length) {
			const { start, count } = activeLoops.pop()!;
			const ordersToCopy = orders.slice(start, ord + 1);
			for(let rep = 1; rep < count; rep++) {
				const inserted = Math.min(ordersToCopy.length, D.MAX_ORDERS - orders.length);
				orders.splice(ord + 1, 0, ...ordersToCopy.slice(0, inserted));
				if(inserted < ordersToCopy.length) return;
				ordersInserted += inserted;
			}
		}
	}
}

export function loadFTM(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const file = new FileReader(data);
	if(!file.canRead(HEADER_SIZE) || !file.magic('FTMN')) return null;
	const version = file.u8(), numSamples = file.u8(), numMeasures = file.u16be();
	const tempo = file.u16be(); // Smaller values = faster, the default of 14209 is ~125.098 BPM (though it seems to fluctuate and *sometimes* it drops to 124.307 BPM?)
	const tonality = file.u8(); // Not relevant for playback (0 = C/a, 1 = Db/bb, etc.)
	const muteStatus = file.u8(), globalVolume = file.u8();
	const flags = file.u8(); // 1 = module (embedded samples), 2 = enable LED filter
	const ticksPerRow = file.u8(), rowsPerMeasure = file.u8();
	const title = file.str(32), artist = file.str(32), numEffects = file.u8(), padding = file.u8();
	if(version !== 3 || numSamples >= 64 || tempo < 0x1000 || tempo > 0x4FFF || tonality >= 12 || globalVolume >= 64) return null;
	if(!(flags & 0x01) || flags & 0xFC) return null; // Songs with external samples are not supported
	if(ticksPerRow < 1 || ticksPerRow > 24 || rowsPerMeasure !== Math.floor(96 / ticksPerRow) || numEffects > 64 || padding !== 0) return null;
	if(!file.canRead(numSamples * SAMPLE_HEADER_SIZE + numEffects * 4)) return null;

	const snd = create(D.MOD_TYPE_MOD, NUM_CHANNELS);
	snd.ChnSettings.forEach((settings, chn) => {
		settings.nPan = chn < 2 || chn > 5 ? 64 : 192;
		if(!(muteStatus & (1 << chn))) settings.dwFlags |= D.CHN_MUTE;
	});
	snd.m_SongFlags |= D.SONG_LINEARSLIDES | D.SONG_ISAMIGA | D.SONG_IMPORTED | D.SONG_FORMAT_NO_VOLCOL;
	for(const behaviour of [D.kContinueSampleWithoutInstr, D.kST3NoMutedChannels, D.kApplyUpperPeriodLimit]) snd.m_playBehaviour[behaviour] = 1;
	snd.Order.setDefaultSpeed(ticksPerRow);
	snd.Order.setDefaultTempo(saturateRoundUint32((1777517.482 / tempo) * D.TEMPO_FRACT));
	snd.m_nDefaultRowsPerMeasure = rowsPerMeasure;
	snd.m_nDefaultRowsPerBeat = Math.floor(rowsPerMeasure / ([2, 4, 8, 16].includes(ticksPerRow) ? 3 : 4));
	snd.m_nDefaultGlobalVolume = muldivr(globalVolume, D.MAX_GLOBAL_VOLUME, 63);
	snd.m_nMinPeriod = 3208;
	snd.m_nMaxPeriod = 5376;

	snd.formatName = snd.trackerName = 'Face The Music';
	snd.formatType = 'ftm';
	snd.charset = 'amiga_no_c1';
	snd.m_songName = nullTerminated(title.slice(0, 31));
	snd.m_songArtist = decodeText(nullTerminated(artist.slice(0, 31)), 'amiga_no_c1');

	snd.setNumSamples(numSamples);
	for(let i = 1; i <= numSamples; i++) {
		const smp = snd.Samples[i];
		smp.name = nullTerminated(file.str(SAMPLE_HEADER_SIZE).slice(0, 29)); // FTM cannot load samples with a filename longer than 29 characters
		smp.nC5Speed = 8287;
	}

	const effectDefined = translateScripts(file, numEffects, rowsPerMeasure, snd);
	if(!effectDefined) return null;

	for(let measure = 0; measure < numMeasures; measure++) {
		snd.insertPattern(measure, rowsPerMeasure);
		snd.Order.orders.push(measure);
	}
	if(numMeasures) {
		const loopPoints: PatternLoopPoint[] = [], m = new ModCommand();
		for(let chn = 0; chn < NUM_CHANNELS; chn++) {
			const defaultSpacing = file.u16be(), channelChunk = file.chunk(file.u32be());
			let globalRow = 0, spacing = defaultSpacing;
			while(channelChunk.canRead(2)) {
				const d0 = channelChunk.u8(), d1 = channelChunk.u8();
				if(d0 >= 0xF0) {
					spacing = d1 | ((d0 & 0x0F) << 8);
					continue;
				}

				const pat = Math.floor((globalRow + spacing) / rowsPerMeasure), row = (globalRow + spacing) % rowsPerMeasure;
				if(pat >= numMeasures) break;
				const param = ((d0 & 0x0F) << 2) | (d1 >> 6); // 0...63
				m.clear();
				switch(d0 >> 4) {
				case 0x0: // Set instrument, no effect
					m.instr = param;
					break;
				case 0xB: // SEL effect
					m.setEffect(D.CMD_MED_SYNTH_JUMP, effectDefined.has(param) ? param : 64);
					break;
				case 0xC: // Pitch bend
					m.setEffect(D.CMD_TONEPORTA_DURATION, param);
					break;
				case 0xD: // Volume down
					m.setEffect(D.CMD_VOLUMEDOWN_DURATION, param);
					break;
				case 0xE: // Loop
					loopPoints.push({ order: pat, row, channel: chn, param });
					break;
				default:
					m.setEffect(D.CMD_CHANNELVOLUME, muldivr((d0 >> 4) - 1, 64, 9));
					m.instr = param;
					break;
				}
				const note = d1 & 0x3F;
				if(note >= 35) m.note = D.NOTE_KEYOFF;
				else if(note !== 0) m.note = D.NOTE_MIDDLEC - 13 + note;
				snd.Patterns[pat]!.set(row, chn, m);
				globalRow += 1 + spacing;
				spacing = defaultSpacing;
			}
		}

		if(flags & 0x02) snd.Patterns[0]!.writeEffect(0, D.CMD_MODCMDEX, 0, { retryRow: 'next', module: snd });
		evaluatePatternLoops(loopPoints, snd);
	}

	for(let i = 1; i <= numSamples; i++) {
		const smp = snd.Samples[i];
		if(!smp.name) continue;
		const loopStart = file.u16be() * 2, loopLength = file.u16be() * 2;
		smp.nLength = loopStart + loopLength;
		if(!smp.nLength) continue;
		if(loopLength) {
			smp.nLoopStart = loopStart;
			smp.nLoopEnd = loopStart + loopLength;
			smp.uFlags |= D.CHN_LOOP;
		}
		readSample(smp, file, { bits: 8, stereo: false, encoding: 'signed' });
	}
	return snd;
}
