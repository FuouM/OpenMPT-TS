// Copyright (c) 2004-2026, OpenMPT Project Developers and Contributors
// BSD-3-Clause, see LICENSE.
// Serves the browser version on this computer. Usage: node tools/serve.ts [port]

import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';

const TYPES: Readonly<Record<string, string>> = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
const root = join(import.meta.dirname, '..', 'dist-web'), port = Number(process.argv[2] ?? 8080);

const server = createServer((req, res) => {
	const send = (status: number, type: string, body: string | Uint8Array): void => {
		res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-cache' }).end(body);
	};
	let path: string;
	try {
		path = normalize(join(root, decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname)));
	} catch {
		return send(400, 'text/plain', 'Bad request');
	}
	if(path.endsWith(sep)) path += 'index.html';
	if(!path.startsWith(root + sep)) return send(404, 'text/plain', 'Not found');
	readFile(path).then(data => send(200, TYPES[extname(path)] ?? 'application/octet-stream', data), () => send(404, 'text/plain', 'Not found'));
});
server.on('error', e => {
	console.error(`The server could not be started: ${e.message}. Another port can be given: npm run web -- 8081`);
	process.exitCode = 1;
});
server.listen(port, '127.0.0.1', () => console.log(`OpenMPT-TS: http://localhost:${port}/`));
