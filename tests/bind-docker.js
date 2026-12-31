'use strict';

let assert = require('assert'),
	fs = require('fs-extra'),
	path = require('path'),
	os = require('os'),
	BindDocker = require('../lib/agents/bind-docker');

async function check(mode, pull, failStart) {
	let root = fs.mkdtempSync(path.join(os.tmpdir(), 'perflab-docker-'));
	let agent;
	try {
		let docker = path.join(root, 'docker');
		fs.copySync(path.join(__dirname, 'fixtures/docker.js'), docker);
		fs.chmodSync(docker, 0o755);
		fs.ensureDirSync(path.join(root, 'zones'));
		fs.writeFileSync(path.join(root, 'zones/named-root.ca'), 'root hints');
		fs.copySync(path.join(__dirname, '../config/bind'), path.join(root, 'config/bind'));
		if (!pull) {
			fs.writeFileSync(path.join(root, 'image'), '');
		}
		if (failStart) {
			fs.writeFileSync(path.join(root, 'fail-start'), '');
		}
		let config = {
			branch: 'test/bind:latest', mode, zoneset: 'kilo-records',
			flags: {checkout: pull === 'always'}, options: 'minimal-responses yes;',
			args: {server: ['-n', '2']}
		};
		agent = new BindDocker({path: root, agents: {bind_docker: {dockerBinary: docker}}}, config, path.join(root, 'instance'));
		let daemon = agent.daemon;
		agent.daemon = (cmd, args, opts, match) => {
			assert.strictEqual(opts.memStats, false, 'the Docker client must not be sampled');
			return daemon(cmd, args, opts, match);
		};
		let exited = new Promise(resolve => agent.once('exit', resolve));
		if (failStart) {
			let failed = false;
			try {
				await agent.run();
			} catch (err) {
				failed = true;
				assert.strictEqual(err.status, 1);
			}
			assert(failed, 'startup must reject when BIND exits before readiness');
		} else {
			let run = await agent.run();
			assert.strictEqual(run.version, '9.20.0');
			assert.strictEqual(run.imageId, 'sha256:abc');
			assert(run.commit.includes('test/bind@sha256:abc'));
			assert(run.logMatched >= run.started);
		}
		await agent.stop();
		await exited;
		await agent.stop(); // Cleanup is idempotent.
		assert(!fs.existsSync(path.join(root, 'container')));
		assert.strictEqual(fs.readFileSync(path.join(agent.path.etc, 'named-options.conf'), 'utf8'), config.options);
		assert.strictEqual(fs.readFileSync(path.join(agent.path.zone, 'named-root.ca'), 'utf8'), 'root hints');
		let commands = fs.readFileSync(path.join(root, 'commands'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
		assert.strictEqual(commands.filter(cmd => cmd[0] === 'pull').length, pull ? 1 : 0);
		let create = commands.find(cmd => cmd[0] === 'create');
		assert.strictEqual(create[create.indexOf('--network') + 1], 'host');
		assert.strictEqual(create[create.indexOf('--user') + 1], `${process.geteuid()}:${process.getegid()}`);
		assert.strictEqual(create[create.indexOf('--tmpfs') + 1], '/run:rw,mode=1777');
		assert(create.includes(`${root}/zones:${root}/zones:ro`));
		assert(create.includes(`${agent.path.run}:${agent.path.run}`));
		assert(create.includes('sha256:abc'));
		assert.deepStrictEqual(create.slice(-2), ['-n', '2']);
		assert.strictEqual(commands.filter(cmd => cmd[0] === 'rm').length, 1);
	} finally {
		if (agent) {
			await agent.stop();
		}
		fs.removeSync(root);
	}
}

(async () => {
	assert.strictEqual(require('../lib/agents').servers.bind_docker, BindDocker);
	await check('authoritative', false, false);
	await check('recursive', 'missing', false);
	await check('authoritative', 'always', false);
	await check('authoritative', false, true);
	console.log('BIND Docker integration checks passed');
})().catch(err => {
	console.error(err);
	process.exitCode = 1;
});
