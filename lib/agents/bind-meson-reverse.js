'use strict';

let Agents = require('./_base'),
	Promise = require('bluebird'),
	fs = Promise.promisifyAll(require('fs-extra')),
	path = require('path');

// reverse variant of the BIND (meson) agent - the roles of the two
// test machines are swapped:
//
// -  git clone, meson setup, meson compile, meson install on this host
// -  copy the installation, configuration and zones to the client host
// -  start named on the client host over SSH and wait for readiness
// -  the tester runs the traffic generator locally (see lib/tester.js)
// -  stop the remote named during cleanup
//
// the remote copy uses the same absolute paths as this host, so both
// hosts need compatible CPU architectures and C libraries.

// libraries tied to the remote host's dynamic loader, never bundled
const systemLibs = /^(ld-linux.*|ld64|libc|libm|libmvec|libpthread|libdl|librt|libresolv|libutil|libanl|libnsl|libBrokenLocale|libthread_db)\.so/;

// named output relayed from the remote host: readiness and startup errors
const relayLines = ' running$|loading configuration|exiting';

// quotes a single word for the remote shell
let quote = (s) => `'${String(s).replace(/'/g, '\'\\\'\'')}'`;

async function symlinkDirContent(srcdir, destdir) {
	const files = await fs.readdirAsync(srcdir);
	for (const file of files) {
		let target = `${srcdir}/${file}`;
		let newPath = `${destdir}/${file}`;
		let relLink = path.relative(destdir, target);
		await fs.ensureSymlinkAsync(relLink, newPath);
	}
}

class BindMesonReverseAgent extends Agents.Builder {

	constructor(settings, config, instancePath) {

		let progname = 'BIND (meson, reverse)';
		super(progname, instancePath, settings);

		Object.assign(this.path, {
			zone: this.path.run + '/zones'
		});

		let agent = settings.agents.bind || {};
		let reverse = settings.agents.bind_meson_reverse || {};

		config.args = config.args || {};
		config.mode = config.mode || 'authoritative';

		let rebuild = !!(config.flags && config.flags.checkout);

		// symlink zones so zone write-back does not mangle the original files
		this.target('prepare', '', async () => {
			await this.clean();
			await fs.emptyDirAsync(this.path.run);
			await fs.mkdirsAsync(this.path.etc);
			await fs.emptyDirAsync(this.path.zone);
			await symlinkDirContent(`${settings.path}/zones`, this.path.zone);
		});

		this.target('checkout', 'prepare', () => this.checkout(agent.repo, config.branch));
		this.target('meson_setup', 'checkout', () => this.meson_setup('./builddir', this.path.run, config.args.configure || []));
		this.target('meson_compile', 'meson_setup', () => this.meson_compile('./builddir', config.args.make || []));
		this.target('meson_install', 'meson_compile', () => this.meson_install('./builddir'));

		// builds the configuration files for this run
		let genConfig = async () => {
			await fs.copyAsync(`${settings.path}/config/bind/named.conf-${config.mode}`, `${this.path.etc}/named.conf`);
			await fs.writeFileAsync(`${this.path.etc}/named-options.conf`, config.options || '');
			await fs.writeFileAsync(`${this.path.etc}/named-global.conf`, config.global || '');
			if (config.mode === 'authoritative') {
				await fs.copyAsync(`${settings.path}/config/bind/zones-${config.zoneset}.conf`, `${this.path.etc}/named-zones.conf`);
			}
		};

		let createEnv = () => Object.assign({}, process.env, {
			LD_LIBRARY_PATH: `${this.path.run}/lib64:${this.path.run}/lib:${this.path.run}/lib/x86_64-linux-gnu`
		});

		// commit and compilation information, from the local build
		let getInfo = async (env) => {
			let log = await this.get_commit_log(agent.repo);
			let version = await this.run_phase(cmd, '-V', {quiet: true, env}).then(this.stdout);
			let res = {commit: log + '\n' + version};
			let match = version.match(/^BIND (.*?) </m);
			if (match) {
				res.version = match[1];
			}
			return res;
		};
		let host = reverse.host || settings.hosts.dns.tester;
		let ssh = reverse.sshBinary || '/usr/bin/ssh';
		let sshArgs = reverse.sshArgs || ['-o', 'BatchMode=yes'];
		let rsync = reverse.rsyncBinary || '/usr/bin/rsync';
		let ldd = reverse.lddBinary || '/usr/bin/ldd';
		let cmd = agent.command || './sbin/named';
		let wrapper = (config.wrapper && config.wrapper.length) ? config.wrapper : agent.wrapper;

		let run = this.path.run;
		let zones = `${settings.path}/zones`;
		let bundle = `${run}/lib/perflab-bundle`;
		let pidFile = `${run}/named.remote-pid`;

		let remote = (script, opts = {}) => this.spawn(ssh, [sshArgs, host, script], opts);
		let sync = (src, dst, args) => this.spawn(rsync, ['-a', args, '-e', [ssh].concat(sshArgs).join(' '), `${src}/`, `${host}:${dst}/`], {});

		// copies the shared libraries that named needs, except those
		// from the installation itself and the C library, so that the
		// remote host does not need them installed
		let bundleLibs = async (env) => {
			await fs.emptyDirAsync(bundle);
			let res = await this.spawn(ldd, [path.resolve(run, cmd)], {quiet: true, env});
			for (let line of res.stdout.split('\n')) {
				let match = line.match(/^\s*(\S+) => (.*?)(?: \(0x[0-9a-f]+\))?$/);
				if (!match) {
					continue;
				}
				let [, soname, file] = match;
				if (file === 'not found') {
					throw Error(`${soname} required by named not found`);
				}
				if (systemLibs.test(soname) || file.startsWith(`${run}/`)) {
					continue;
				}
				await fs.copyAsync(file, `${bundle}/${soname}`, {dereference: true});
			}
		};

		// The remote session leader and the entire wrapper/named process
		// group share this ID. Never pass an empty or zero ID to kill.
		let readGroup = `p=$(cat ${quote(pidFile)}) && [ "$p" -gt 1 ]`;
		let prepareRemote = () => remote(`
			mkdir -p ${quote(run)} ${quote(zones)} && cd ${quote(run)} || exit 1
			if [ -f ${quote(pidFile)} ] && ${readGroup} &&
			   [ "$(readlink /proc/$p/cwd)" = "$(pwd -P)" ]; then
				/bin/kill -KILL -- "-$p" || exit 1
			fi
			rm -f ${quote(pidFile)}`);

		let signal = sig => remote(`${readGroup} && /bin/kill -${sig} -- "-$p"`, {
			quiet: true, timeout: 5000, killSignal: 'SIGKILL'
		}).timeout(5000);

		let stopProxy, exited;
		let stopRemote = async () => {
			if (!stopProxy || exited.isFulfilled()) {
				return;
			}
			let stop = stopProxy;
			stopProxy = null;
			this.emit('cmd', `Stopping ${progname} on ${host}`);

			try {
				// Give perf time to finalize its data files.
				await signal('INT');
				await exited.timeout(30000);
				return;
			} catch (err) {
				if (exited.isFulfilled()) {
					return;
				}
				this.emit('cmd', `Forcing ${progname} to stop on ${host}`);
			}

			try {
				await signal('KILL');
				await exited.timeout(5000);
			} catch (err) {
				await stop('SIGKILL').timeout(5000);
				let reason = err.stderr || err.message || err.signal || `SSH status ${err.status}`;
				throw Error(`Failed to stop ${progname} on ${host}: ${reason}`);
			}
		};
		this.stop = stopRemote;

		// Filter high-volume zone logs remotely so they don't delay readiness.
		let start = (env) => {
			let ldPath = `${env.LD_LIBRARY_PATH}:${bundle}`;
			let named = [].concat(wrapper || [], cmd, agent.args || [], '-f', '-p', 8053, config.args.server || []);
			let inner = `echo $$ > ${quote(pidFile)} && exec env LD_LIBRARY_PATH=${quote(ldPath)} ${named.map(quote).join(' ')}`;
			let script = `cd ${quote(run)} && setsid --wait sh -c ${quote(inner)} 2>&1 |
				grep --line-buffered -E ${quote(relayLines)}`;

			exited = new Promise(resolve => this.once('exit', resolve));
			let starting = this.daemon(ssh, [sshArgs, host, script], {cwd: run, memStats: false}, / running$/m);
			stopProxy = this.stop;
			this.stop = stopRemote;
			return starting;
		};

		// optionally does a 'prepare' forcing the entire build sequence
		// to start afresh, then copies everything over and runs BIND
		// remotely, adding the commit message to the BIND result output
		this.run = async () => {
			await this.targets.prepare({force: rebuild});
			await this.targets.meson_install();
			await genConfig();

			let env = createEnv();
			let info = await getInfo(env);

			if (reverse.bundleLibs !== false) {
				await bundleLibs(env);
			} else {
				await fs.removeAsync(bundle);
			}

			await prepareRemote();
			if (reverse.syncZones !== false) {
				await sync(zones, zones, []);
			}
			await sync(run, run, ['--delete']);

			try {
				let res = await start(env);
				return Object.assign(res, info, {host});
			} catch (err) {
				await stopRemote();
				throw err;
			}
		};
	}
}

BindMesonReverseAgent.configuration = {
	name: 'BIND (meson, reverse)',
	protocol: 'dns',
	reverse: true,
	subtypes: [ 'authoritative', 'recursive' ],
	string: {
		options: 'named.conf options {} statements',
		global: 'named.conf global configuration blocks'
	},
};

module.exports = BindMesonReverseAgent;
