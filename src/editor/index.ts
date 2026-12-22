// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.

/**
 * Editing functions without a user interface. {@link SongDocument} holds a module with its undo history; all functions that take a document
 * can be undone, and throw an {@link EditError} with a message for the user if something is not possible.
 */
export * from './autotune.ts';
export * from './cleanup.ts';
export * from './document.ts';
export * from './effectinfo.ts';
export * from './entry.ts';
export * from './envelope.ts';
export * from './fade.ts';
export * from './keybindings.ts';
export * from './keyboard.ts';
export * from './macros.ts';
export * from './midiexport.ts';
export * from './oplpatch.ts';
export * from './patternformat.ts';
export * from './playbehaviour.ts';
export * from './preview.ts';
export * from './render.ts';
export * from './samplefiles.ts';
export * from './samplegen.ts';
export * from './swing.ts';
export * from './timestretch.ts';
export * from './tunings.ts';
export * from './undo.ts';
/** Pattern operations, clipboard and search */
export * as clipboard from './clipboard.ts';
export * as findReplace from './findreplace.ts';
export * as pattern from './pattern.ts';
/** Operations on waveforms */
export * as sample from './sampleedit.ts';
