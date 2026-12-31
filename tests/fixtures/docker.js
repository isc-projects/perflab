#!/usr/bin/env node
'use strict';

// Minimal Docker CLI fixture for exercising the real Executor process handling.
let fs = require('fs'), path = require('path');
let root = __dirname;
let args = process.argv.slice(2);
fs.appendFileSync(path.join(root, 'commands'), JSON.stringify(args) + '\n');
switch (args[0]) {
case 'image':
	if (!fs.existsSync(path.join(root, 'image'))) {
		process.exit(1);
	}
	console.log(JSON.stringify([{Id: 'sha256:abc', RepoDigests: ['test/bind@sha256:abc']}]));
	break;
case 'pull':
	fs.writeFileSync(path.join(root, 'image'), '');
	break;
case 'run':
	console.log('BIND 9.20.0 <test>');
	break;
case 'create':
	fs.writeFileSync(path.join(root, 'container'), '');
	console.log('test-container');
	break;
case 'start':
	if (fs.existsSync(path.join(root, 'fail-start'))) {
		console.error('BIND configuration failed');
		process.exit(1);
	}
	console.error('BIND running');
	setInterval(() => {
		if (fs.existsSync(path.join(root, 'stop'))) {
			process.exit(0);
		}
	}, 20);
	break;
case 'stop':
	fs.writeFileSync(path.join(root, 'stop'), '');
	break;
case 'rm':
	fs.unlinkSync(path.join(root, 'container'));
	break;
default:
	process.exit(1);
}
