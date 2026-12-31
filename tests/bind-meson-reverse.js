'use strict';

let assert = require('assert'),
	fs = require('fs-extra'),
	path = require('path'),
	os = require('os'),
	Agents = require('../lib/agents/_base'),
	BindMesonReverse = require('../lib/agents/bind-meson-reverse');

function script(file, body) {
	fs.outputFileSync(file, '#!/bin/sh\n' + body);
	fs.chmodSync(file, 0o755);
}

// fake tools: ssh runs the "remote" command locally, rsync and ldd only
// record or report, and named behaves like 'named -f' until SIGINT
function fixtures(root) {
	script(path.join(root, 'ssh'), `printf 'ssh %s\\n' "$(printf '%s' "$*" | tr '\\n' ';')" >> '${root}/commands'
while [ "$1" = -o ]; do shift 2; done
shift
case "$1" in
	*setsid*)
		if [ -f '${root}/missing-pid.test' ] || [ -f '${root}/stuck-proxy.test' ]; then
			# Simulate an open SSH connection with no remote PID file.
			echo 'server running'
			exec sleep 60
		fi
		;;
	p=*'/bin/kill -KILL'*)
		# A successful kill command need not close the original SSH session.
		if [ -f '${root}/stuck-proxy.test' ]; then exit 0; fi
		;;
esac
exec /bin/sh -c "$1"
`);
	script(path.join(root, 'rsync'), `printf 'rsync %s\\n' "$*" >> '${root}/commands'\n`);
	script(path.join(root, 'ldd'), `cat <<EOF
	linux-vdso.so.1 (0x00007ffd00000000)
	libisc.so => ${root}/instance/run/lib/libisc.so (0x00007f0000000000)
	libuv.so.1 => ${root}/syslib/libuv.so.1 (0x00007f0000001000)
	libc.so.6 => /lib64/libc.so.6 (0x00007f0000002000)
	/lib64/ld-linux-x86-64.so.2 (0x00007f0000003000)
EOF
`);
	script(path.join(root, 'wrapper'), `"$@"
echo done > '${root}/wrapper-stopped'
`);
	script(path.join(root, 'named'), `[ "$1" = -V ] && { echo 'BIND 9.21.0 <test>'; exit 0; }
[ -f '${root}/fail-start.test' ] && { echo 'loading configuration failed' >&2; exit 1; }
echo $$ > '${root}/named-pid'
echo "$LD_LIBRARY_PATH $*" > '${root}/named-args'
trap "echo stopped > '${root}/named-stopped'; exit 0" INT
for z in 1 2 3; do echo "zone $z.example/IN: loaded serial 1" >&2; done
echo 'all zones loaded' >&2
echo 'server running' >&2
while :; do sleep 0.05; done
`);
	fs.outputFileSync(path.join(root, 'syslib/libuv.so.1'), 'libuv');
	fs.outputFileSync(path.join(root, 'zones/named-root.ca'), 'root hints');
	fs.copySync(path.join(__dirname, '../config/bind'), path.join(root, 'config/bind'));
}

async function check(scenario) {
	let root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'perflab-reverse-')));
	let instance = path.join(root, 'instance');
	let run = path.join(instance, 'run');
	let agent;
	try {
		fixtures(root);
		fs.writeFileSync(path.join(root, scenario + '.test'), '');

		let settings = {
			path: root,
			mesonBinary: 'meson',
			hosts: {dns: {tester: 'client.example'}},
			agents: {
				bind: {repo: {vcs: 'git', url: 'unused'}},
				bind_meson_reverse: {
					sshBinary: path.join(root, 'ssh'),
					rsyncBinary: path.join(root, 'rsync'),
					lddBinary: path.join(root, 'ldd')
				}
			}
		};
		let config = {
			mode: 'authoritative', zoneset: 'kilo-records',
			options: 'minimal-responses yes;', args: {server: ['-n', '2']}
		};
		if (scenario === 'wrapper') {
			config.wrapper = [path.join(root, 'wrapper')];
		}
		agent = new BindMesonReverse(settings, config, instance);

		// Exercise all cold build targets without fetching or compiling BIND.
		let build = [];
		agent.build_phase = async (cmd, args) => {
			if (cmd === 'meson') {
				build.push(args);
				if (args[0] === 'install') {
					fs.copySync(path.join(root, 'named'), path.join(run, 'sbin/named'));
				}
			}
			return {stdout: 'test commit'};
		};
		let mem = [], relayed = '';
		agent.on('mem', data => mem.push(data));
		agent.on('stdout', data => relayed += data);
		agent.on('stderr', data => relayed += data);
		let exited = new Promise(resolve => agent.once('exit', (code, signal) => resolve(signal)));

		if (scenario === 'fail-start') {
			let failed = false;
			try {
				await agent.run();
			} catch (err) {
				failed = true;
			}
			assert(failed, 'startup must reject when BIND exits before readiness');
			assert(relayed.includes('loading configuration failed'), relayed);
		} else if (scenario === 'missing-pid' || scenario === 'stuck-proxy') {
			await agent.run();
			await assert.rejects(agent.stop(), /Failed to stop .* on client.example/);
			assert.strictEqual(await exited, 'SIGKILL');
			assert.strictEqual(mem.length, 0);
		} else {
			let res = await agent.run();
			assert.deepStrictEqual(build, [
				['setup', '--buildtype=release', `--prefix=${run}`, './builddir'],
				['compile', '-C', './builddir'],
				['install', '-C', './builddir']
			]);
			assert.strictEqual(res.version, '9.21.0');
			assert.strictEqual(res.host, 'client.example');
			assert(res.logMatched >= res.started);

			let pid = fs.readFileSync(path.join(run, 'named.remote-pid'), 'utf8').trim();
			let namedPid = fs.readFileSync(path.join(root, 'named-pid'), 'utf8').trim();
			if (scenario === 'wrapper') {
				assert.notStrictEqual(namedPid, pid, 'wrapper must fork named');
			}
			let args = fs.readFileSync(path.join(root, 'named-args'), 'utf8').trim();
			assert(args.endsWith(`:${run}/lib/perflab-bundle -f -p 8053 -n 2`), args);
			assert.strictEqual(fs.readFileSync(path.join(run, 'lib/perflab-bundle/libuv.so.1'), 'utf8'), 'libuv');
			assert.deepStrictEqual(fs.readdirSync(path.join(run, 'lib/perflab-bundle')), ['libuv.so.1']);

			await agent.stop();
			assert.strictEqual(fs.readFileSync(path.join(root, 'named-stopped'), 'utf8').trim(), 'stopped');
			assert(!fs.existsSync(`/proc/${pid}`));
			assert(!fs.existsSync(`/proc/${namedPid}`));
			assert.strictEqual(mem.length, 0, 'the local ssh process must not be sampled');

			// Zone loading chatter stays on the remote host.
			assert(relayed.includes('server running'), relayed);
			assert(!relayed.includes('loaded serial') && !relayed.includes('all zones loaded'), relayed);
		}
		await exited;
		await agent.stop(); // Cleanup is idempotent.

		let commands = fs.readFileSync(path.join(root, 'commands'), 'utf8').trim().split('\n');
		let rsyncs = commands.filter(cmd => cmd.startsWith('rsync '));
		assert.deepStrictEqual(rsyncs, [
			`rsync -a -e ${root}/ssh -o BatchMode=yes ${root}/zones/ client.example:${root}/zones/`,
			`rsync -a --delete -e ${root}/ssh -o BatchMode=yes ${run}/ client.example:${run}/`
		]);
		assert(commands.every(cmd => cmd.startsWith('rsync ') || cmd.startsWith('ssh -o BatchMode=yes client.example ')));
		assert.strictEqual(fs.readFileSync(path.join(run, 'etc/named-options.conf'), 'utf8'), config.options);
	} finally {
		if (agent) {
			await agent.stop();
		}
		fs.removeSync(root);
	}
}

(async () => {
	assert.strictEqual(require('../lib/agents').servers.bind_meson_reverse, BindMesonReverse);
	assert.strictEqual(BindMesonReverse.configuration.reverse, true);

	// clients run locally when the tester host is unset
	let local = await new Agents.Executor('echo').ssh(null, '/bin/sh', ['-c', 'echo $X'], {quiet: true, env: {X: 'local'}});
	assert.strictEqual(local.stdout, 'local\n');

	await assert.rejects(new Agents.Executor('dnsperf').ssh(null, '/missing/dnsperf', []),
		err => err.status === 255 && err.stderr.includes('ENOENT'));

	await check('success');
	await check('fail-start');
	await check('wrapper');
	await check('missing-pid');
	await check('stuck-proxy');
	console.log('BIND meson reverse integration checks passed');
})().catch(err => {
	console.error(err);
	process.exitCode = 1;
});
