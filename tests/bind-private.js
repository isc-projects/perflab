'use strict';

const assert = require('assert');
const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const {servers} = require('../lib/agents');
const sample = require('../etc/settings.js-sample');

async function check() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'perflab-bind-private-'));
	const settings = {path: root, agents: sample.agents};
	const publicRepo = 'https://gitlab.isc.org/isc-projects/bind9.git';
	const privateRepo = 'https://git.example.invalid/bind9.git';
	const branch = 'test-branch';
	try {
		fs.ensureDirSync(path.join(root, 'zones'));
		for (const [type, url] of [
			['bind', publicRepo],
			['bind_meson', publicRepo],
			['bind_private', privateRepo],
			['bind_meson_private', privateRepo]
		]) {
			assert(sample.queueFilter.type.$in.includes(type));
			const agent = new servers[type](settings, {branch}, path.join(root, type));
			const commands = [];
			agent.build_phase = async (program, args) => commands.push([program, ...args]);
			await agent.targets.checkout();
			assert.deepStrictEqual(commands, [
				['/usr/bin/git', 'clone', '--depth', 1, '-b', branch, url, '.']
			]);
		}

		const publicOnly = {path: root, agents: {bind: sample.agents.bind}};
		for (const type of ['bind_private', 'bind_meson_private']) {
			assert.throws(() => new servers[type](publicOnly, {branch}, path.join(root, type)),
				/agents\.bind_private\.repo\.url/);
		}
	} finally {
		fs.removeSync(root);
	}
}

check().then(() => console.log('BIND private repository checks passed')).catch(err => {
	console.error(err);
	process.exitCode = 1;
});
