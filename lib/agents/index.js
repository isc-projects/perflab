'use strict';

const BindAgent = require('./bind');
const BindMesonAgent = require('./bind-meson');

function privateBindSettings(settings) {
	const agent = settings.agents.bind_private;
	if (!agent || !agent.repo || !agent.repo.url) {
		throw new Error('Set agents.bind_private.repo.url to run private BIND jobs');
	}
	return agent;
}

class BindPrivateAgent extends BindAgent {
	constructor(settings, config, path) {
		super(settings, config, path, privateBindSettings(settings));
	}
}

BindPrivateAgent.configuration = Object.assign({}, BindAgent.configuration, {
	name: 'BIND (private)'
});

class BindMesonPrivateAgent extends BindMesonAgent {
	constructor(settings, config, path) {
		super(settings, config, path, privateBindSettings(settings));
	}
}

BindMesonPrivateAgent.configuration = Object.assign({}, BindMesonAgent.configuration, {
	name: 'BIND (meson, private)'
});

module.exports = {
	servers: {
		bind:		BindAgent,
		bind_meson:	BindMesonAgent,
		bind_private:	BindPrivateAgent,
		bind_meson_private:	BindMesonPrivateAgent,
		bind_meson_reverse:	require('./bind-meson-reverse'),
		bind_docker:	require('./bind-docker'),
		nsd:		require('./nsd'),
		knot:		require('./knot'),
		echo:		require('./echo'),
		kea4:		require('./kea4'),
		kea6:		require('./kea6'),
		dhcpd:		require('./dhcpd')
	},
	clients: {
		dnsperf:	require('./dnsperf'),
		dnsgen:		require('./dnsgen'),
		perfdhcp4:	require('./perfdhcp4'),
		perfdhcp6:	require('./perfdhcp6'),
		starttime:	require('./starttime'),
	}
};
