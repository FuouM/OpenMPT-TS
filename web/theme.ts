// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Options of the SoulWindow design system. tools/build-web.ts uses them, too, for the script that sets the theme before the page is painted.

import { AERO_THEME, DEFAULT_THEMES, type SoulWindowOptions } from 'soulwindow/runtime';

export const SOULWINDOW: SoulWindowOptions = {
	storagePrefix: 'openmpt-ts-', themes: { ...DEFAULT_THEMES, aero: AERO_THEME }, density: 'auto', layout: 'auto', legacyLayoutKey: null,
};
