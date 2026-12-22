// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Copies the static files of the browser version next to the compiled modules.

import { copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bootScript } from 'soulwindow/runtime';
import { SOULWINDOW } from '../web/theme.ts';

const root = join(import.meta.dirname, '..'), target = join(root, 'dist-web'), modules = join(root, 'node_modules');
mkdirSync(target, { recursive: true });
for(const name of ['style.css', 'icon.svg']) copyFileSync(join(root, 'web', name), join(target, name));
const page = readFileSync(join(root, 'web', 'index.html'), 'utf8');
writeFileSync(join(target, 'index.html'), page.replace('<!-- boot script -->', () => `<script>${bootScript(SOULWINDOW)}</script>`));

// The design system and its icons are used as they are, without a bundler.
const copy = (from: string, to: string): void =>
	cpSync(join(modules, from), join(target, to), { recursive: true, filter: file => !/\.d\.ts$|[\\/]vite\.js$/.test(file) });
rmSync(join(target, 'soulwindow'), { recursive: true, force: true });
for(const name of ['css', 'runtime', 'vanilla', 'LICENSE']) copy(`soulwindow/${name}`, `soulwindow/${name}`);
rmSync(join(target, 'icons'), { recursive: true, force: true });
for(const [from, to] of [['font/bootstrap-icons.min.css', 'bootstrap-icons.min.css'], ['font/fonts', 'fonts'], ['LICENSE', 'LICENSE']]) copy(`bootstrap-icons/${from}`, `icons/${to}`);
