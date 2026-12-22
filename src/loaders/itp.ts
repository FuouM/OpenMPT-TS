// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// Copyright (c) 1997-2003, Olivier Lapicque
// BSD-3-Clause, see LICENSE.
// Impulse Tracker Project files, see soundlib/Load_itp.cpp.

import type { SoundFile } from '../module.ts';
import type { ModuleFactory } from './types.ts';

/**
 * ITP files refer to instrument files on the author's computer instead of containing the samples. As in libopenmpt, they are
 * always rejected, because it doesn't make sense to support this format without support for external files.
 */
export function loadITP(_data: Uint8Array, _create: ModuleFactory): SoundFile | null {
	return null;
}
