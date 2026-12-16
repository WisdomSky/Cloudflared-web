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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudflared-tunnel-test-'));
    const log = path.join(dir, 'spawn.log');
    const scriptPath = path.join(dir, 'cloudflared');
    const script = options.script || makeFakeCloudflaredScript({
        version: '2026.12.0',
        spawnLog: log,
        dynamicVersion: false,
        sigintDelayMs: options.sigintDelayMs !== undefined ? options.sigintDelayMs : 150,
        ignoreSigint: options.ignoreSigint === true
    });
    fs.writeFileSync(scriptPath, script);
    fs.chmodSync(scriptPath, 0o755);

    const tunnel = new CloudflaredTunnel(scriptPath);
    tunnel.token = 'test-token';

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

    return {
        dir,
        log,
        scriptPath,
        tunnel,
        readLog: () => readJsonLines(log)
    };
}

async function waitForStartCount(log, count, timeout = 3000) {
    return waitFor(() => {
        const starts = readJsonLines(log).filter((entry) => entry && entry.event === 'start');
        return starts.length >= count ? starts : null;
    }, { timeout, label: `${count} tunnel start event(s)` });
}

test('start spawns the binary with tunnel args and token', async (t) => {
    const { tunnel, log } = setupTunnel(t);
    tunnel.start({ metrics: '60123', region: 'us' });

    const starts = await waitForStartCount(log, 1);
    assert.equal(starts.length, 1);
    const args = starts[0].args;
    assert.ok(args.includes('tunnel'));
    assert.ok(args.includes('--no-autoupdate'));
    assert.ok(args.includes('--metrics'));
    assert.ok(args.includes('0.0.0.0:60123'));
    assert.ok(args.includes('--region'));
    assert.ok(args.includes('us'));
    assert.ok(args.includes('run'));
    assert.ok(args.includes('--token'));
    assert.ok(args.includes('test-token'));
    assert.ok(tunnel.childProcess);

    await tunnel.stop();
});

test('stop resolves immediately when there is no child and is idempotent', async (t) => {
    const { tunnel } = setupTunnel(t);

    const started = Date.now();
    await tunnel.stop();
    await tunnel.stop();
    assert.ok(Date.now() - started < 200);
    assert.ok(!tunnel.childProcess);
});

test('stop detaches immediately and resolves only after the child exits', async (t) => {
    const { tunnel, log } = setupTunnel(t, { sigintDelayMs: 300 });
    tunnel.start({});
    const starts = await waitForStartCount(log, 1);
    const pid = starts[0].pid;

    const startTime = Date.now();
    const stopPromise = tunnel.stop();

    // Detached synchronously so a new start() can proceed while this exits.
    assert.equal(tunnel.childProcess, null);

    await stopPromise;
    const elapsed = Date.now() - startTime;

    assert.ok(elapsed >= 250, `expected stop() to wait for the delayed exit, elapsed=${elapsed}ms`);
    assert.equal(isAlive(pid), false);

    const events = readJsonLines(log).map((entry) => entry.event);
    assert.ok(events.includes('sigint'));
    assert.ok(events.includes('exit'));

    // Second call resolves immediately and does not hang.
    const secondStart = Date.now();
    await tunnel.stop();
    assert.ok(Date.now() - secondStart < 200);
});

test('stop() called without await still signals the child and detaches it', async (t) => {
    const { tunnel, log } = setupTunnel(t, { sigintDelayMs: 50 });
    tunnel.start({});
    const starts = await waitForStartCount(log, 1);
    const pid = starts[0].pid;

    tunnel.stop();

    assert.equal(tunnel.childProcess, null);
    await waitFor(() => !isAlive(pid), { timeout: 3000, label: 'child process to exit' });

    const events = readJsonLines(log).map((entry) => entry.event);
    assert.ok(events.includes('sigint'));
    assert.ok(events.includes('exit'));
});

test('stop escalates to SIGKILL after about 5 seconds when the child ignores SIGINT', async (t) => {
    const { tunnel, log } = setupTunnel(t, { ignoreSigint: true });
    tunnel.start({});
    const starts = await waitForStartCount(log, 1);
    const pid = starts[0].pid;

    const startTime = Date.now();
    await tunnel.stop();
    const elapsed = Date.now() - startTime;

    assert.ok(elapsed >= 4800, `expected ~5s SIGKILL fallback, elapsed=${elapsed}ms`);
    assert.ok(elapsed < 7000, `expected stop() not to hang, elapsed=${elapsed}ms`);

    await waitFor(() => !isAlive(pid), { timeout: 3000, label: 'SIGKILLed child to exit' });
    const events = readJsonLines(log).map((entry) => entry.event);
    assert.ok(events.includes('sigint-ignored'));
    assert.equal(tunnel.childProcess, null);
});

test('stale child close after stop/start does not clobber the new child or schedule restart', async (t) => {
    const { tunnel, log } = setupTunnel(t, { sigintDelayMs: 300 });
    tunnel.start({});
    const startsA = await waitForStartCount(log, 1);
    const pidA = startsA[0].pid;

    // Start stopping A (delayed exit), then immediately spawn B.
    const stopA = tunnel.stop();
    tunnel.start({});

    const starts = await waitForStartCount(log, 2);
    const pidB = starts.find((entry) => entry.pid !== pidA).pid;
    assert.notEqual(pidA, pidB);

    assert.ok(tunnel.childProcess, 'new child should be active');
    assert.equal(tunnel.childProcess.pid, pidB);

    await stopA;
    await sleep(250);

    assert.ok(tunnel.childProcess, 'old child close must not clear the new child');
    assert.equal(tunnel.childProcess.pid, pidB);
    assert.equal(tunnel._restartTimer, null);

    const events = readJsonLines(log);
    const startsAfter = events.filter((entry) => entry && entry.event === 'start');
    assert.equal(startsAfter.length, 2, 'stale close must not trigger an auto-restart');

    await tunnel.stop();
});

test('unexpected exit schedules a restart in 10s and stop clears that timer', async (t) => {
    const script = `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const log = process.env.TEST_TUNNEL_UNEXPECTED_LOG;
fs.appendFileSync(log, JSON.stringify({ event: 'start', pid: process.pid }) + '\\n');
setTimeout(() => {
  fs.appendFileSync(log, JSON.stringify({ event: 'exit', pid: process.pid }) + '\\n');
  process.exit(1);
}, 40);
`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudflared-tunnel-unexpected-'));
    const log = path.join(dir, 'spawn.log');
    const scriptPath = path.join(dir, 'cloudflared');
    fs.writeFileSync(scriptPath, script);
    fs.chmodSync(scriptPath, 0o755);
    process.env.TEST_TUNNEL_UNEXPECTED_LOG = log;

    const tunnel = new CloudflaredTunnel(scriptPath);
    tunnel.token = 'test-token';

    const realSetTimeout = global.setTimeout;
    const realClearTimeout = global.clearTimeout;
    const scheduledDelays = [];
    let clearedFakeTimer = false;

    global.setTimeout = function (fn, delay, ...args) {
        scheduledDelays.push(delay);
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

    t.after(async () => {
        global.setTimeout = realSetTimeout;
        global.clearTimeout = realClearTimeout;
        delete process.env.TEST_TUNNEL_UNEXPECTED_LOG;
        try {
            await tunnel.stop();
        } catch (e) {
            // Ignore cleanup errors.
        }
        fs.rmSync(dir, { recursive: true, force: true });
    });

    try {
        tunnel.start({});
        await waitFor(() => tunnel._restartTimer, { timeout: 3000, label: 'restart timer' });

        assert.ok(scheduledDelays.includes(10000), `expected a 10000ms timer, got ${scheduledDelays}`);
        assert.equal(tunnel.childProcess, null);

        const timerHandle = tunnel._restartTimer;
        assert.equal(timerHandle.delay, 10000);

        await tunnel.stop();

        assert.equal(tunnel._restartTimer, null);
        assert.equal(clearedFakeTimer, true, 'stop() should clear the pending restart timer');

        await sleep(100);
        const starts = readJsonLines(log).filter((entry) => entry && entry.event === 'start');
        assert.equal(starts.length, 1, 'no restart should occur after stop()');
    } finally {
        global.setTimeout = realSetTimeout;
        global.clearTimeout = realClearTimeout;
    }
});
