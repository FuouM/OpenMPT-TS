// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_uax.cpp.

import * as D from '../defs.ts';
import type { SoundFile } from '../module.ts';
import { readSampleFromFile } from './sampleformats.ts';
import type { ModuleFactory } from './types.ts';
import { UnrealPackage } from './umx.ts';
import { setSampleName } from './wavtools.ts';

/** Unreal Engine sound package; every sound becomes a sample. */
export function loadUAX(data: Uint8Array, create: ModuleFactory): SoundFile | null {
	const pkg = UnrealPackage.open(data, 'sound');
	if(!pkg) return null;
	const snd = create(D.MOD_TYPE_MPT, 4);
	snd.formatName = `Unreal Package v${pkg.version}`;
	snd.formatType = 'uax';
	snd.charset = 'windows-1252';

	for(const object of pkg.objects('sound')) {
		if(snd.m_nSamples >= D.MAX_SAMPLES - 1) break;
		const smp = readSampleFromFile(object.data.data, snd.charset, true);
		if(!smp) continue;
		snd.setNumSamples(snd.m_nSamples + 1);
		snd.Samples[snd.m_nSamples] = smp;
		if(object.name !== null) setSampleName(smp, object.name);
	}
	if(!snd.m_nSamples) return null;
	snd.containerType = 'uax';
	snd.insertPattern(0, 64);
	snd.Order.orders.push(0);
	return snd;
}
