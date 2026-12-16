'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
    createWorkspace,
    startTestServer,
    waitFor
} = require('../test-support/harness.js');

const READY_LINE = '2026-12-16T04:44:02Z INF Registered tunnel connection connIndex=0 event=0 ip=198.41.192.27 location=sin01 protocol=http2\n';
const FATAL_LINE = '2026-12-16T04:44:02Z ERR Register tunnel error from server side error="Unauthorized: Tunnel not found" connIndex=0 event=0 ip=198.41.192.27\n';
const KNOWN_ERROR_LINE = '2026-12-16T04:44:02Z ERR Unable to establish connection with Cloudflare edge error="dial tcp: i/o timeout" connIndex=0 event=0 ip=198.41.192.27\n';
const HARMLESS_BUFFER_LINE = '2026-12-16T04:44:02Z ERR failed to sufficiently increase receive buffer size (was: 208 kiB, wanted: 2048 kiB, got: 416 kiB). See https://github.com/quic-go/quic-go/wiki/UDP-Buffer-Sizes for details.\n';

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

function tunnelStarts(spawnLog) {
    return spawnLog.filter((entry) => entry && entry.event === 'start');
}

function readConfig(workspace) {
    return JSON.parse(fs.readFileSync(workspace.configPath, 'utf8'));
}

async function startServer(t, options) {
    const server = await startTestServer(options);
    t.after(async () => {
        await server.stop();
    });
    return server;
}

test('POST /start with start:true waits for ready line on stdout or stderr, returns Started, persists start:true, and keeps the process alive', async (t) => {
    for (const stream of ['stdout', 'stderr']) {
        await t.test(stream, async (t2) => {
            const server = await startServer(t2, {
                startupOutput: [{ stream, data: READY_LINE, delayMs: 150 }],
                startTimeoutMs: 3000
            });

            const startedAt = Date.now();
            const res = await server.request('/start', {
                method: 'POST',
                body: { start: true }
            });
            const elapsed = Date.now() - startedAt;

            assert.equal(res.status, 200, res.text);
            assert.equal(res.text, 'Started');
            assert.ok(elapsed >= 100, `expected /start to wait for readiness, elapsed=${elapsed}ms`);

            assert.deepEqual(readConfig(server.workspace), { token: 'test-token', start: true });

            const starts = tunnelStarts(server.readSpawnLog());
            assert.equal(starts.length, 1);
            assert.equal(isAlive(starts[0].pid), true, 'cloudflared should stay alive after startup');

            await sleep(120);
            assert.equal(isAlive(starts[0].pid), true, 'cloudflared should keep running after startup');
            assert.equal(tunnelStarts(server.readSpawnLog()).length, 1);
        });
    }
});

test('POST /start fails on Register tunnel error, reverts start to false, stops cloudflared, and does not restart it', async (t) => {
    const server = await startServer(t, {
        startupOutput: [{ stream: 'stderr', data: FATAL_LINE, delayMs: 20 }],
        startTimeoutMs: 5000
    });

    const startedAt = Date.now();
    const res = await server.request('/start', {
        method: 'POST',
        body: { start: true }
    });
    const elapsed = Date.now() - startedAt;

    assert.equal(res.status, 500, res.text);
    assert.match(res.text, /Register tunnel error/);
    assert.match(res.text, /Unauthorized: Tunnel not found/);
    assert.ok(elapsed < 3000, `fatal startup error should fail fast, elapsed=${elapsed}ms`);

    assert.deepEqual(readConfig(server.workspace), { token: 'test-token', start: false });

    const starts = tunnelStarts(server.readSpawnLog());
    assert.equal(starts.length, 1);
    assert.equal(isAlive(starts[0].pid), false, 'failed cloudflared process must be stopped');

    const events = server.readSpawnLog().filter((entry) => entry && entry.pid === starts[0].pid);
    const eventNames = events.map((entry) => entry.event);
    assert.ok(eventNames.includes('sigint'), `expected SIGINT, got ${JSON.stringify(eventNames)}`);
    assert.ok(eventNames.includes('exit'), `expected exit, got ${JSON.stringify(eventNames)}`);

    await sleep(300);
    assert.equal(tunnelStarts(server.readSpawnLog()).length, 1, 'failed startup must not auto-restart');
});

test('POST /start handles split chunks across writes and multiple lines per write', async (t) => {
    await t.test('split ready line across writes succeeds', async (t2) => {
        const server = await startServer(t2, {
            startupOutput: [{
                stream: 'stdout',
                data: READY_LINE,
                delayMs: 20,
                chunkSize: 7,
                chunkDelayMs: 4
            }],
            startTimeoutMs: 3000
        });

        const res = await server.request('/start', { method: 'POST', body: { start: true } });
        assert.equal(res.status, 200, res.text);
        assert.equal(res.text, 'Started');
        assert.deepEqual(readConfig(server.workspace), { token: 'test-token', start: true });
        const starts = tunnelStarts(server.readSpawnLog());
        assert.equal(starts.length, 1);
        assert.equal(isAlive(starts[0].pid), true);
    });

    await t.test('split fatal error line across writes fails with error', async (t2) => {
        const server = await startServer(t2, {
            startupOutput: [{
                stream: 'stdout',
                data: FATAL_LINE,
                delayMs: 20,
                chunkSize: 9,
                chunkDelayMs: 4
            }],
            startTimeoutMs: 3000
        });

        const res = await server.request('/start', { method: 'POST', body: { start: true } });
        assert.equal(res.status, 500, res.text);
        assert.match(res.text, /Register tunnel error/);
        assert.match(res.text, /Unauthorized: Tunnel not found/);
        assert.deepEqual(readConfig(server.workspace), { token: 'test-token', start: false });
        const starts = tunnelStarts(server.readSpawnLog());
        assert.equal(starts.length, 1);
        assert.equal(isAlive(starts[0].pid), false);
    });

    await t.test('multiple lines in a single write, including harmless ERR buffer line, succeed', async (t2) => {
        const server = await startServer(t2, {
            startupOutput: [{
                stream: 'stdout',
                data: HARMLESS_BUFFER_LINE + READY_LINE,
                delayMs: 20
            }],
            startTimeoutMs: 3000
        });

        const res = await server.request('/start', { method: 'POST', body: { start: true } });
        assert.equal(res.status, 200, res.text);
        assert.equal(res.text, 'Started');
        assert.deepEqual(readConfig(server.workspace), { token: 'test-token', start: true });
        const starts = tunnelStarts(server.readSpawnLog());
        assert.equal(starts.length, 1);
        assert.equal(isAlive(starts[0].pid), true);
    });

    await t.test('harmless ERR buffer line followed by ready line in separate writes succeeds', async (t2) => {
        const server = await startServer(t2, {
            startupOutput: [
                { stream: 'stderr', data: HARMLESS_BUFFER_LINE, delayMs: 10 },
                { stream: 'stderr', data: READY_LINE, delayMs: 40 }
            ],
            startTimeoutMs: 3000
        });

        const res = await server.request('/start', { method: 'POST', body: { start: true } });
        assert.equal(res.status, 200, res.text);
        assert.equal(res.text, 'Started');
        assert.deepEqual(readConfig(server.workspace), { token: 'test-token', start: true });
        const starts = tunnelStarts(server.readSpawnLog());
        assert.equal(starts.length, 1);
        assert.equal(isAlive(starts[0].pid), true);
    });
});

test('POST /start returns known non-fatal startup error on timeout and stops the process', async (t) => {
    const server = await startServer(t, {
        startupOutput: [{ stream: 'stderr', data: KNOWN_ERROR_LINE, delayMs: 10 }],
        startTimeoutMs: 400
    });

    const startedAt = Date.now();
    const res = await server.request('/start', { method: 'POST', body: { start: true } });
    const elapsed = Date.now() - startedAt;

    assert.equal(res.status, 500, res.text);
    assert.match(res.text, /Unable to establish connection with Cloudflare edge/);
    assert.doesNotMatch(res.text, /Timed out waiting for cloudflared to start/);
    assert.ok(elapsed >= 350, `expected verification timeout, elapsed=${elapsed}ms`);
    assert.ok(elapsed < 2500, `expected configured timeout, elapsed=${elapsed}ms`);

    assert.deepEqual(readConfig(server.workspace), { token: 'test-token', start: false });
    const starts = tunnelStarts(server.readSpawnLog());
    assert.equal(starts.length, 1);
    assert.equal(isAlive(starts[0].pid), false);

    await sleep(250);
    assert.equal(tunnelStarts(server.readSpawnLog()).length, 1);
});

test('POST /start times out with a timeout message when cloudflared produces no output', async (t) => {
    const server = await startServer(t, {
        startTimeoutMs: 350
    });

    const startedAt = Date.now();
    const res = await server.request('/start', { method: 'POST', body: { start: true } });
    const elapsed = Date.now() - startedAt;

    assert.equal(res.status, 500, res.text);
    assert.match(res.text, /Timed out waiting for cloudflared to start\./);
    assert.ok(elapsed >= 300, `expected configured timeout, elapsed=${elapsed}ms`);
    assert.ok(elapsed < 2500, `expected configured timeout, elapsed=${elapsed}ms`);

    assert.deepEqual(readConfig(server.workspace), { token: 'test-token', start: false });
    const starts = tunnelStarts(server.readSpawnLog());
    assert.equal(starts.length, 1);
    assert.equal(isAlive(starts[0].pid), false);

    await sleep(250);
    assert.equal(tunnelStarts(server.readSpawnLog()).length, 1);
});

test('POST /start fails when cloudflared exits unexpectedly during startup', async (t) => {
    const server = await startServer(t, {
        exitDuringStartup: { delayMs: 60, code: 3 },
        startTimeoutMs: 3000
    });

    const startedAt = Date.now();
    const res = await server.request('/start', { method: 'POST', body: { start: true } });
    const elapsed = Date.now() - startedAt;

    assert.equal(res.status, 500, res.text);
    assert.match(res.text, /cloudflared exited unexpectedly \(code 3\)/);
    assert.ok(elapsed < 2500, `unexpected exit should fail fast, elapsed=${elapsed}ms`);

    assert.deepEqual(readConfig(server.workspace), { token: 'test-token', start: false });
    const starts = tunnelStarts(server.readSpawnLog());
    assert.equal(starts.length, 1);
    assert.equal(isAlive(starts[0].pid), false, 'unexpectedly exited process should be gone');

    await sleep(350);
    assert.equal(tunnelStarts(server.readSpawnLog()).length, 1, 'failed startup must not auto-restart');
});

test('POST /start without a token returns Token is not set, reverts start, and does not spawn', async (t) => {
    for (const token of ['', '   ']) {
        await t.test(JSON.stringify(token), async (t2) => {
            const server = await startServer(t2, {
                token,
                startTimeoutMs: 2000
            });

            const res = await server.request('/start', { method: 'POST', body: { start: true } });
            assert.equal(res.status, 500, res.text);
            assert.match(res.text, /Token is not set/);

            assert.deepEqual(readConfig(server.workspace), { token, start: false });
            assert.equal(tunnelStarts(server.readSpawnLog()).length, 0);
        });
    }
});

test('POST /start with a missing cloudflared binary returns 500, reverts start, and does not spawn', async (t) => {
    const workspace = createWorkspace({ token: 'test-token', start: false });
    fs.unlinkSync(workspace.linkPath);

    const server = await startServer(t, {
        workspace,
        startTimeoutMs: 2000,
        env: { PATH: workspace.binDir }
    });

    const res = await server.request('/start', { method: 'POST', body: { start: true } });
    assert.equal(res.status, 500, res.text);
    assert.match(res.text, /is not found/);
    assert.deepEqual(readConfig(workspace), { token: 'test-token', start: false });
    assert.equal(tunnelStarts(server.readSpawnLog()).length, 0);
});

test('POST /start with start:false stops a running tunnel and returns Stopped', async (t) => {
    const server = await startServer(t, {
        startupOutput: [{ stream: 'stdout', data: READY_LINE, delayMs: 20 }],
        startTimeoutMs: 3000,
        sigintDelayMs: 120
    });

    const first = await server.request('/start', { method: 'POST', body: { start: true } });
    assert.equal(first.status, 200, first.text);
    assert.equal(first.text, 'Started');

    const starts = tunnelStarts(server.readSpawnLog());
    assert.equal(starts.length, 1);
    const pid = starts[0].pid;
    assert.equal(isAlive(pid), true);

    const stop = await server.request('/start', { method: 'POST', body: { start: false } });
    assert.equal(stop.status, 200, stop.text);
    assert.equal(stop.text, 'Stopped');

    assert.deepEqual(readConfig(server.workspace), { token: 'test-token', start: false });
    assert.equal(isAlive(pid), false, 'stopped cloudflared process must exit');

    const eventNames = server.readSpawnLog()
        .filter((entry) => entry && entry.pid === pid)
        .map((entry) => entry.event);
    assert.ok(eventNames.includes('sigint'), `expected SIGINT, got ${JSON.stringify(eventNames)}`);
    assert.ok(eventNames.includes('exit'), `expected exit, got ${JSON.stringify(eventNames)}`);

    await sleep(200);
    assert.equal(tunnelStarts(server.readSpawnLog()).length, 1, 'stopped tunnel must not restart');
});

test('POST /start rejects invalid start values with 400 and no side effects', async (t) => {
    const server = await startServer(t, {});

    const invalidValues = ['true', 'false', 1, 0, null, [], {}];
    for (const start of invalidValues) {
        const res = await server.request('/start', {
            method: 'POST',
            body: { start }
        });
        assert.equal(res.status, 400, `start=${JSON.stringify(start)} -> ${res.status}: ${res.text}`);
        assert.match(res.text, /Invalid start value/);
    }

    assert.deepEqual(readConfig(server.workspace), { token: 'test-token', start: false });
    assert.equal(tunnelStarts(server.readSpawnLog()).length, 0);
});

test('start verification timeout defaults to 10000ms and supports CLOUDFLARED_START_TIMEOUT_MS override', async (t) => {
    const appSource = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
    const timeoutExpression = appSource.match(/const START_VERIFY_TIMEOUT_MS = ([^;]+);/);
    assert.ok(timeoutExpression, 'START_VERIFY_TIMEOUT_MS declaration not found');
    assert.match(timeoutExpression[1], /process\.env\.CLOUDFLARED_START_TIMEOUT_MS/);
    assert.match(timeoutExpression[1], /:\s*10000\s*$/);

    // Behavioral sanity check that the default does not fail quickly: a
    // silent cloudflared is still being awaited after 600ms.
    await t.test('silent startup is still pending after 600ms under the default timeout', async (t2) => {
        const server = await startServer(t2, {});
        const pending = server.request('/start', {
            method: 'POST',
            body: { start: true },
            signal: AbortSignal.timeout(600)
        });

        await assert.rejects(pending, (error) => {
            return Boolean(error) && (error.name === 'TimeoutError' || error.name === 'AbortError');
        });

        const starts = tunnelStarts(server.readSpawnLog());
        assert.equal(starts.length, 1);
        await waitFor(() => isAlive(starts[0].pid), { timeout: 1500, label: 'tunnel process to remain alive' });
    });
});
