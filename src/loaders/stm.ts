// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// TypeScript port of soundlib/Load_stm.cpp.

import type { SoundFile } from '../module.ts';
import type { ModuleFactory } from './types.ts';

export function loadSTM(_data: Uint8Array, _create: ModuleFactory): SoundFile | null {
	return null; // Not ported yet
}

export function loadSTX(_data: Uint8Array, _create: ModuleFactory): SoundFile | null {
	return null; // Not ported yet
}
