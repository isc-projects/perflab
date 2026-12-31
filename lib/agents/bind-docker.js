'use strict';

let Agents = require('./_base'),
	Promise = require('bluebird'),
	fs = Promise.promisifyAll(require('fs-extra')),
	path = require('path'),
	crypto = require('crypto');

class BindDockerAgent extends Agents.Executor {

	constructor(settings, config, instancePath) {
		super('BIND (Docker)');

		let agent = settings.agents.bind_docker || {};
		let docker = agent.dockerBinary || '/usr/bin/docker';
		let command = agent.command || 'named';
		let name = 'perflab-bind-' + crypto.randomBytes(12).toString('hex');
		let zones = path.resolve(settings.path, 'zones');
		this.path = {
			run: path.resolve(instancePath, 'run'),
			etc: path.resolve(instancePath, 'run/etc'),
			zone: path.resolve(instancePath, 'run/zones')
		};
		let created = false;
		let stopContainer = async () => {
			if (!created) {
				return;
			}
			try {
				await this.spawn(docker, ['stop', '--time', '30', name], {});
			} finally {
				await this.spawn(docker, ['rm', '--force', '--volumes', name], {});
				created = false;
			}
		};
		this.stop = stopContainer;

		this.run = async () => {
			// Keep the image in branch so listing, cloning and exports also work.
			let image = config.branch || agent.image;
			if (!image || typeof image !== 'string' || image[0] === '-') {
				throw Error('BIND (Docker) requires a Docker image reference');
			}
			let args = config.args || {};
			let mode = config.mode || 'authoritative';
			if (!['authoritative', 'recursive'].includes(mode)) {
				throw Error('Invalid BIND server mode');
			}
			await fs.mkdirsAsync(this.path.etc);
			await fs.emptyDirAsync(this.path.zone);
			for (let file of await fs.readdirAsync(zones)) {
				// Mount the source at the same path so these links resolve inside Docker.
				await fs.ensureSymlinkAsync(path.join(zones, file), path.join(this.path.zone, file));
			}
			await fs.copyAsync(`${settings.path}/config/bind/named.conf-${mode}`, `${this.path.etc}/named.conf`);
			await fs.writeFileAsync(`${this.path.etc}/named-options.conf`, config.options || '');
			await fs.writeFileAsync(`${this.path.etc}/named-global.conf`, config.global || '');
			if (mode === 'authoritative') {
				await fs.copyAsync(`${settings.path}/config/bind/zones-${config.zoneset}.conf`, `${this.path.etc}/named-zones.conf`);
			}

			let inspect = () => this.spawn(docker, ['image', 'inspect', image], {quiet: true});
			if (config.flags && config.flags.checkout) {
				await this.spawn(docker, ['pull', image], {});
			}
			let metadata;
			try {
				metadata = await inspect();
			} catch (err) {
				await this.spawn(docker, ['pull', image], {});
				metadata = await inspect();
			}
			let inspected = JSON.parse(metadata.stdout)[0];
			let imageId = inspected.Id;
			let versionResult = await this.spawn(docker, [
				'run', '--rm', '--entrypoint', command, imageId, '-V'
			], {quiet: true});
			let version = versionResult.stdout + versionResult.stderr;
			let info = {
				image, imageId,
				commit: `Docker image ${image}\n${imageId}\n${(inspected.RepoDigests || []).join('\n')}\n${version}`
			};
			let match = version.match(/^BIND (\S+)/m);
			if (match) {
				info.version = match[1];
			}

			// Match the owner of the bind mount and give named a writable
			// /run for the PID and session key files.
			await this.spawn(docker, [
				'create', '--user', `${process.geteuid()}:${process.getegid()}`, agent.dockerArgs || [],
				'--name', name, '--network', 'host', '--tmpfs', '/run:rw,mode=1777',
				'--stop-signal', 'SIGINT', '--entrypoint', command,
				'--workdir', this.path.run,
				'--volume', `${this.path.run}:${this.path.run}`,
				'--volume', `${zones}:${zones}:ro`,
				imageId, agent.args || [], '-f', '-p', '8053',
				'-c', `${this.path.etc}/named.conf`, args.server || []
			], {});
			created = true;
			try {
				let starting;
				try {
					starting = this.daemon(docker, ['start', '--attach', name], {
						cwd: this.path.run,
						memStats: false,
						wrapper: config.wrapper && config.wrapper.length ? config.wrapper : agent.wrapper
					}, / running$/m);
				} finally {
					// daemon() installs a stop method for the CLI process; stop the container instead.
					this.stop = stopContainer;
				}
				return Object.assign(await starting, info);
			} catch (err) {
				await stopContainer();
				throw err;
			}
		};
	}
}

BindDockerAgent.configuration = {
	name: 'BIND (Docker)',
	protocol: 'dns',
	source: 'docker',
	subtypes: ['authoritative', 'recursive'],
	string: {
		options: 'named.conf options {} statements',
		global: 'named.conf global configuration blocks'
	}
};

module.exports = BindDockerAgent;
