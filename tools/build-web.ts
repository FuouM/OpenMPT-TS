// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Copies the static files of the browser version next to the compiled modules.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..'), target = join(root, 'dist-web');
mkdirSync(target, { recursive: true });
for(const name of ['index.html', 'style.css', 'icon.svg']) copyFileSync(join(root, 'web', name), join(target, name));
