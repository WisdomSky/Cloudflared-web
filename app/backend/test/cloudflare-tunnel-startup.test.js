'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { CloudflaredTunnel } = require('../cloudflare-tunnel.js');
const {
    makeFakeCloudflaredScript,
    readJsonLines,
    waitFor
} = require('../test-support/harness.js');

const READY_LINE = '2026-12-16T04:44:02Z INF Registered tunnel connection connIndex=0 event=0 ip=198.41.192.27 location=sin01 protocol=http2\n';
const FATAL_LINE = '2026-12-16T04:44:02Z ERR Register tunnel error from server side error="Unauthorized: Tunnel not found" connIndex=0 event=0 ip=198.41.192.27\n';
const KNOWN_ERROR_LINE = '2026-12-16T04:44:02Z ERR Unable to establish connection with Cloudflare edge error="dial tcp: i/o timeout" connIndex=0 event=0 ip=198.41.192.27\n';

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return e.code === 'EPERM';
    }
}

function setupTunnel(t, options = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudflared-tunnel-startup-'));
    const log = path.join(dir, 'spawn.log');
    const scriptPath = path.join(dir, 'cloudflared');
    const script = typeof options.script === 'function'
        ? options.script({ dir, log, scriptPath })
        : (options.script || makeFakeCloudflaredScript({
            version: '2026.12.0',
            spawnLog: log,
            dynamicVersion: false,
            sigintDelayMs: options.sigintDelayMs !== undefined ? options.sigintDelayMs : 150,
            ignoreSigint: options.ignoreSigint === true,
            startupOutput: options.startupOutput,
            exitDuringStartup: options.exitDuringStartup
        }));
    fs.writeFileSync(scriptPath, script);
    fs.chmodSync(scriptPath, 0o755);

    const tunnel = new CloudflaredTunnel(scriptPath);
    tunnel.token = options.token !== undefined ? options.token : 'test-token';

    t.after(async () => {
        const pids = readJsonLines(log)
            .filter((entry) => entry && entry.event === 'start')
            .map((entry) => entry.pid);
        if (tunnel.childProcess) {
            try {
                tunnel.childProcess.kill('SIGKILL');
            } catch (e) {
                // Already exited.
            }
        }
        if (tunnel._restartTimer) {
            clearTimeout(tunnel._restartTimer);
            tunnel._restartTimer = null;
        }
        for (const pid of pids) {
            try {
                process.kill(pid, 'SIGKILL');
            } catch (e) {
                // Already exited.
            }
        }
        fs.rmSync(dir, { recursive: true, force: true });
    });

    return { dir, log, scriptPath, tunnel, readLog: () => readJsonLines(log) };
}

async function waitForStartCount(log, count, timeout = 3000) {
    return waitFor(() => {
        const starts = readJsonLines(log).filter((entry) => entry && entry.event === 'start');
        return starts.length >= count ? starts : null;
    }, { timeout, label: `${count} tunnel start event(s)` });
}

test('waitForReady resolves when the ready line arrives on stdout or stderr', async (t) => {
    for (const stream of ['stdout', 'stderr']) {
        await t.test(stream, async (t2) => {
            const { tunnel } = setupTunnel(t2, {
                startupOutput: [{ stream, data: READY_LINE, delayMs: 20 }]
            });

            tunnel.start({});
            await tunnel.waitForReady(1500);

            assert.equal(tunnel._state, 'running');
            assert.ok(tunnel.childProcess);
            await tunnel.stop();
        });
    }
});

test('waitForReady resolves immediately when the tunnel is already running', async (t) => {
    const { tunnel } = setupTunnel(t, {
        startupOutput: [{ stream: 'stdout', data: READY_LINE, delayMs: 10 }]
    });

    tunnel.start({});
    await waitFor(() => tunnel._state === 'running', { timeout: 1500, label: 'running state' });

    const started = Date.now();
    await tunnel.waitForReady(10000);
    assert.ok(Date.now() - started < 150, 'waitForReady should resolve immediately once running');

    await tunnel.stop();
});

test('waitForReady rejects immediately when the tunnel is already in error state', async (t) => {
    const { tunnel, log } = setupTunnel(t, {
        startupOutput: [{ stream: 'stderr', data: FATAL_LINE, delayMs: 20 }]
    });

    tunnel.start({});
    await waitFor(() => tunnel._state === 'error', { timeout: 1500, label: 'error state' });

    const started = Date.now();
    await assert.rejects(
        tunnel.waitForReady(10000),
        /Register tunnel error: Unauthorized: Tunnel not found/
    );
    assert.ok(Date.now() - started < 150, 'waitForReady should reject immediately in error state');

    const starts = readJsonLines(log).filter((entry) => entry && entry.event === 'start');
    assert.equal(starts.length, 1);
    assert.equal(isAlive(starts[0].pid), true, 'fatal error line must not crash the process');

    await tunnel.stop();
});

test('waitForReady rejects using the timeout message when cloudflared stays silent', async (t) => {
    const { tunnel } = setupTunnel(t);

    tunnel.start({});
    const started = Date.now();
    await assert.rejects(
        tunnel.waitForReady(150),
        /Timed out waiting for cloudflared to start\./
    );
    assert.ok(Date.now() - started >= 120, 'timeout should not fire early');
    assert.equal(tunnel._state, 'starting');
    assert.ok(tunnel.childProcess, 'timeout alone does not stop the child');

    await tunnel.stop();
});

test('waitForReady timeout reports the last known startup error when present', async (t) => {
    const { tunnel } = setupTunnel(t, {
        startupOutput: [{ stream: 'stdout', data: KNOWN_ERROR_LINE, delayMs: 10 }]
    });

    tunnel.start({});
    await assert.rejects(
        tunnel.waitForReady(200),
        /Unable to establish connection with Cloudflare edge/
    );

    await tunnel.stop();
});

test('waitForReady rejects when stop() is called during startup', async (t) => {
    const { tunnel, log } = setupTunnel(t);

    tunnel.start({});
    const waiting = tunnel.waitForReady(5000);
    const rejection = assert.rejects(waiting, /not running/i);

    const starts = await waitForStartCount(log, 1);
    assert.equal(starts.length, 1);

    await tunnel.stop();
    await rejection;

    await waitFor(() => !isAlive(starts[0].pid), { timeout: 1500, label: 'child exit after stop' });
});

test('fatal error emits startupError, moves starting -> error without crashing, and a later ready line does not reset it', async (t) => {
    const { tunnel, log } = setupTunnel(t, {
        startupOutput: [
            { stream: 'stderr', data: FATAL_LINE, delayMs: 20 },
            { stream: 'stdout', data: READY_LINE, delayMs: 90 }
        ]
    });
    const startupErrors = [];
    tunnel.on('startupError', (message) => startupErrors.push(message));

    tunnel.start({});
    const waiting = tunnel.waitForReady(1500);
    await assert.rejects(waiting, /Register tunnel error: Unauthorized: Tunnel not found/);

    assert.equal(tunnel._state, 'error');
    assert.equal(tunnel._startupError, 'Register tunnel error: Unauthorized: Tunnel not found');
    assert.equal(tunnel._lastStartupError, 'Register tunnel error: Unauthorized: Tunnel not found');
    assert.deepEqual(startupErrors, ['Register tunnel error: Unauthorized: Tunnel not found']);

    const starts = await waitForStartCount(log, 1);
    assert.equal(starts.length, 1);
    assert.equal(isAlive(starts[0].pid), true, 'error line must not crash the process');

    // Wait long enough for the later ready line to have been processed.
    await sleep(150);

    assert.equal(tunnel._state, 'error', 'a later ready line must not reset the error state');
    assert.equal(tunnel._startupError, 'Register tunnel error: Unauthorized: Tunnel not found');
    assert.deepEqual(startupErrors, ['Register tunnel error: Unauthorized: Tunnel not found']);
    await assert.rejects(
        tunnel.waitForReady(500),
        /Register tunnel error: Unauthorized: Tunnel not found/
    );

    await tunnel.stop();
    assert.equal(tunnel._restartTimer, null, 'fatal startup error must not schedule an auto-restart');
    await sleep(120);
    assert.equal(tunnel._restartTimer, null, 'stopped failed startup must not schedule an auto-restart');
});

test('start() throws clear errors for missing token and missing binary without spawning', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudflared-tunnel-start-errors-'));
    const log = path.join(dir, 'spawn.log');
    const scriptPath = path.join(dir, 'cloudflared');
    fs.writeFileSync(scriptPath, makeFakeCloudflaredScript({
        version: '2026.12.0',
        spawnLog: log,
        dynamicVersion: false
    }));
    fs.chmodSync(scriptPath, 0o755);

    const missingTokenTunnel = new CloudflaredTunnel(scriptPath);
    assert.throws(
        () => missingTokenTunnel.start({}),
        /Token is not set/
    );
    assert.ok(!missingTokenTunnel.childProcess);

    const whitespaceTokenTunnel = new CloudflaredTunnel(scriptPath);
    whitespaceTokenTunnel.token = '   ';
    assert.throws(
        () => whitespaceTokenTunnel.start({}),
        /Token is not set/
    );
    assert.ok(!whitespaceTokenTunnel.childProcess);

    const missingBinaryTunnel = new CloudflaredTunnel(path.join(dir, 'does-not-exist-cloudflared'));
    missingBinaryTunnel.token = 'test-token';
    assert.throws(
        () => missingBinaryTunnel.start({}),
        /is not found/
    );
    assert.ok(!missingBinaryTunnel.childProcess);

    await sleep(50);
    assert.deepEqual(readJsonLines(log), []);

    fs.rmSync(dir, { recursive: true, force: true });
});

test('stale output from a detached old child does not affect the active child or state', async (t) => {
    const { tunnel, log } = setupTunnel(t, {
        script: ({ dir, log: scriptLog }) => `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const log = ${JSON.stringify(scriptLog)};
const marker = ${JSON.stringify(path.join(dir, 'first.marker'))};
const isFirst = !fs.existsSync(marker);
if (isFirst) {
  fs.writeFileSync(marker, String(process.pid));
}
fs.appendFileSync(log, JSON.stringify({ event: 'start', pid: process.pid, first: isFirst }) + '\\n');
process.on('SIGINT', () => {
  fs.appendFileSync(log, JSON.stringify({ event: 'sigint', pid: process.pid }) + '\\n');
  setTimeout(() => {
    fs.appendFileSync(log, JSON.stringify({ event: 'exit', pid: process.pid }) + '\\n');
    process.exit(0);
  }, 500);
});
if (isFirst) {
  setTimeout(() => { process.stderr.write(${JSON.stringify(FATAL_LINE)}); }, 100);
  setTimeout(() => { process.stdout.write(${JSON.stringify(READY_LINE)}); }, 140);
} else {
  setTimeout(() => { process.stdout.write(${JSON.stringify(READY_LINE)}); }, 200);
}
setInterval(() => {}, 1000);
`
    });
    const startupErrors = [];
    tunnel.on('startupError', (message) => startupErrors.push(message));

    tunnel.start({});
    const startsA = await waitForStartCount(log, 1);
    assert.equal(startsA[0].first, true);

    // Detach A (it exits after ~500ms) and immediately start B.
    const stopA = tunnel.stop();
    tunnel.start({});

    const starts = await waitForStartCount(log, 2);
    const pidB = starts.find((entry) => entry.pid !== startsA[0].pid).pid;
    assert.equal(tunnel.childProcess.pid, pidB);
    assert.equal(tunnel._state, 'starting');

    // B becomes ready at ~200ms; A emits a stale fatal error at ~100ms and a
    // stale ready line at ~140ms. Neither may affect B's startup.
    await tunnel.waitForReady(1500);

    assert.equal(tunnel._state, 'running');
    assert.equal(tunnel._startupError, null);
    assert.equal(tunnel._lastStartupError, null);
    assert.deepEqual(startupErrors, []);

    await stopA;
    assert.equal(tunnel.childProcess.pid, pidB, 'stale close must not clobber the new child');
    assert.equal(tunnel._state, 'running');

    await tunnel.stop();
});

test('unexpected exit during startup rejects waitForReady and stop clears the pending auto-restart', async (t) => {
    const { tunnel } = setupTunnel(t, {
        exitDuringStartup: { delayMs: 40, code: 1 }
    });

    const realSetTimeout = global.setTimeout;
    const realClearTimeout = global.clearTimeout;
    let clearedFakeTimer = false;

    global.setTimeout = function (fn, delay, ...args) {
        if (delay === 10000) {
            return { __fakeRestartTimer: true, fn, delay };
        }
        return realSetTimeout(fn, delay, ...args);
    };
    global.clearTimeout = function (handle) {
        if (handle && handle.__fakeRestartTimer) {
            clearedFakeTimer = true;
            return;
        }
        return realClearTimeout(handle);
    };

    try {
        tunnel.start({});
        const waiting = tunnel.waitForReady(1500);
        await assert.rejects(waiting, /cloudflared exited unexpectedly \(code 1\)/);

        assert.equal(tunnel._state, 'error');
        assert.equal(tunnel._startupError, 'cloudflared exited unexpectedly (code 1)');
        assert.equal(tunnel.childProcess, null);

        await waitFor(() => tunnel._restartTimer, { timeout: 1500, label: 'restart timer' });
        const restartTimer = tunnel._restartTimer;
        assert.equal(restartTimer.delay, 10000);
        assert.equal(restartTimer.__fakeRestartTimer, true);

        // The app calls stop() after a failed startup verification; that must
        // clear the pending auto-restart so it cannot spawn a process later.
        await tunnel.stop();

        assert.equal(tunnel._restartTimer, null);
        assert.equal(clearedFakeTimer, true, 'stop() must clear the pending restart timer');
        assert.equal(tunnel._state, 'stopped');
    } finally {
        global.setTimeout = realSetTimeout;
        global.clearTimeout = realClearTimeout;
    }
});
