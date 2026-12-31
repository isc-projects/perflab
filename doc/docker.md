Testing a BIND Docker image
--------------------------

Select **BIND (Docker)** when creating a configuration. Enter the full image
reference in **Docker image**, for example `registry.example/bind:9.20` or
`registry.example/bind@sha256:...`. This value is stored in `branch`, so existing
listing, cloning and export features continue to work. Choose the server mode,
zone set and query set as with the other BIND agents.

The tester requires a local Linux Docker daemon accessible to its account.
The image must contain `named`; the agent overrides the image entrypoint and
starts it directly with the generated Perflab configuration. Host networking
exposes DNS on port 8053 and the configured control channel on port 8953.
The container defaults to the tester's UID and GID with a writable `/run`.
The source zones mount is read-only and the per-configuration run directory
is writable. Both directories must exist at the same paths on the Docker
daemon host.

Optional settings in `etc/settings.js`:

```js
bind_docker: {
    dockerBinary: '/usr/bin/docker',
    command: '/usr/sbin/named',
    dockerArgs: ['--cpuset-cpus', '0'],
    args: []
}
```

`dockerArgs` are container creation options; `args` and the configuration's
server options are arguments to `named`. A configured wrapper wraps the Docker
start command. An optional `image` setting supplies a default for configurations
submitted through the API without a `branch` value.

An existing local image is reused unless **pull image before every run** is
checked. Missing images are pulled automatically. The inspected image ID is
used for both version detection and the test container, and the image reference,
ID, repository digests and BIND version are recorded in the run's `commit` field.
The tester waits for BIND's `running` log message, runs the existing test client,
then stops and removes the container, including when startup fails.

Add `bind_docker` to the tester's `queueFilter` if it restricts server types.
Restart the HTTP server and tester after installing the agent.

The focused integration check uses a fake Docker executable and needs no daemon:

```sh
node tests/bind-docker.js
```
