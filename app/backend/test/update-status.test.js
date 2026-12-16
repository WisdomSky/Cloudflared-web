'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const {
    startTestServer,
    waitFor
} = require('../test-support/harness.js');

const HUB_PREFIX = 'https://registry.hub.docker.com/';

function isAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return e.code === 'EPERM';
    }
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function downloadRequests(fetchLog) {
    return fetchLog.filter(
        (entry) => entry && entry.event === 'request' && !entry.url.startsWith(HUB_PREFIX)
    );
}

function tempSiblingFiles(workspace) {
    return fs.readdirSync(workspace.binariesDir).filter((name) => name.includes('.update-'));
}

function readBinary(workspace) {
    return fs.readFileSync(workspace.binaryPath, 'utf8');
}

async function startServer(t, options) {
    const server = await startTestServer(options);
    t.after(async () => {
        await server.stop();
    });
    return server;
}

async function getUpdateStatus(server) {
    const res = await server.request('/update/status');
    assert.equal(res.status, 200, res.text);
    assert.match(res.headers.get('content-type') || '', /^application\/json/);
    return res.json;
}

test('GET /update/status reports the idle state as JSON with null version and error', async (t) => {
    const server = await startServer(t, {
        installedVersion: '2026.12.0',
        hubTags: ['latest', '2027.1.0']
    });

    const res = await server.request('/update/status');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /^application\/json/);
    assert.deepEqual(res.json, {
        updating: false,
        version: null,
        error: null
    });
});

test('GET /update/status tracks a gated update through completion and clears the /new-version banner', async (t) => {
    const server = await startServer(t, {
        installedVersion: '2026.12.0',
        downloadVersion: '2027.1.0',
        downloadMode: 'gate',
        hubTags: ['latest', '2027.1.0']
    });
    const { workspace } = server;
    const original = readBinary(workspace);

    const before = await server.request('/new-version');
    assert.deepEqual(before.json, {
        current_version: '2026.12.0',
        latest_version: '2027.1.0',
        update: true
    });

    const updatePromise = server.request('/update', {
        method: 'POST',
        body: { version: '2027.1.0' }
    });

    await waitFor(
        () => downloadRequests(server.readFetchLog()).length >= 1,
        { timeout: 5000, label: 'gated update to reach download fetch' }
    );

    const inProgress = await getUpdateStatus(server);
    assert.deepEqual(inProgress, {
        updating: true,
        version: '2027.1.0',
        error: null
    });
    assert.equal(readBinary(workspace), original);
    assert.deepEqual(tempSiblingFiles(workspace), []);
    assert.equal(fs.statSync(workspace.binaryPath).mode & 0o777, 0o755);

    fs.writeFileSync(workspace.gateFile, 'release');

    const updateRes = await updatePromise;
    assert.equal(updateRes.status, 200, updateRes.text);
    assert.match(updateRes.text, /Updated cloudflared to 2027\.1\.0/);

    const completed = await getUpdateStatus(server);
    assert.deepEqual(completed, {
        updating: false,
        version: '2027.1.0',
        error: null
    });
    assert.equal(readBinary(workspace), fs.readFileSync(workspace.downloadFile, 'utf8'));
    assert.deepEqual(tempSiblingFiles(workspace), []);

    const after = await server.request('/new-version');
    assert.deepEqual(after.json, {
        current_version: '2027.1.0',
        latest_version: '2027.1.0',
        update: false
    });
});

test('a completed update leaves an idle, error-free status for a later client reopen', async (t) => {
    const server = await startServer(t, {
        installedVersion: '2026.12.0',
        downloadVersion: '2027.1.0',
        hubTags: ['latest', '2027.1.0']
    });

    const updateRes = await server.request('/update', {
        method: 'POST',
        body: { version: '2027.1.0' }
    });
    assert.equal(updateRes.status, 200, updateRes.text);

    // Simulate a page reopening after the update has already finished.
    await sleep(80);
    assert.deepEqual(await getUpdateStatus(server), {
        updating: false,
        version: '2027.1.0',
        error: null
    });

    const versionInfo = await server.request('/new-version');
    assert.deepEqual(versionInfo.json, {
        current_version: '2027.1.0',
        latest_version: '2027.1.0',
        update: false
    });

    // The update guard is not stuck after completion.
    const noop = await server.request('/update', {
        method: 'POST',
        body: { version: '2027.1.0' }
    });
    assert.equal(noop.status, 200, noop.text);
    assert.match(noop.text, /already up to date/i);
    assert.deepEqual(await getUpdateStatus(server), {
        updating: false,
        version: '2027.1.0',
        error: null
    });
});

test('failed rename records a sanitized status error, keeps the binary, and a new update clears the prior error', async (t) => {
    const server = await startServer(t, {
        installedVersion: '2026.12.0',
        downloadVersion: '2027.1.0',
        downloadMode: 'gate',
        failRename: true
    });
    const { workspace } = server;
    const original = readBinary(workspace);

    const firstPromise = server.request('/update', {
        method: 'POST',
        body: { version: '2027.1.0' }
    });
    await waitFor(
        () => downloadRequests(server.readFetchLog()).length >= 1,
        { timeout: 5000, label: 'first download request' }
    );
    assert.deepEqual(await getUpdateStatus(server), {
        updating: true,
        version: '2027.1.0',
        error: null
    });

    fs.writeFileSync(workspace.gateFile, 'release');
    const first = await firstPromise;
    assert.equal(first.status, 500, first.text);
    assert.match(first.text, /simulated rename failure/);

    const failedStatus = await getUpdateStatus(server);
    assert.equal(failedStatus.updating, false);
    assert.equal(failedStatus.version, '2027.1.0');
    assert.equal(typeof failedStatus.error, 'string');
    assert.ok(failedStatus.error.length > 0);
    assert.match(failedStatus.error, /simulated rename failure/);
    assert.equal(/[\r\n]/.test(failedStatus.error), false);
    assert.equal(readBinary(workspace), original);
    assert.deepEqual(tempSiblingFiles(workspace), []);

    // Start another update that blocks in download again; the old error must be
    // cleared as soon as the new update begins.
    fs.unlinkSync(workspace.gateFile);
    const secondPromise = server.request('/update', {
        method: 'POST',
        body: { version: '2027.1.0' }
    });
    await waitFor(
        () => downloadRequests(server.readFetchLog()).length >= 2,
        { timeout: 5000, label: 'second download request' }
    );
    assert.deepEqual(await getUpdateStatus(server), {
        updating: true,
        version: '2027.1.0',
        error: null
    });

    fs.writeFileSync(workspace.gateFile, 'release');
    const second = await secondPromise;
    assert.equal(second.status, 500, second.text);
    const failedAgain = await getUpdateStatus(server);
    assert.equal(failedAgain.updating, false);
    assert.match(failedAgain.error, /simulated rename failure/);
    assert.equal(readBinary(workspace), original);
    assert.deepEqual(tempSiblingFiles(workspace), []);
});

test('download failures record sanitized status errors and leave the binary unchanged', async (t) => {
    const modes = ['http404', 'http500', 'empty', 'network'];

    for (const downloadMode of modes) {
        await t.test(downloadMode, async (t2) => {
            const server = await startServer(t2, {
                installedVersion: '2026.12.0',
                downloadMode,
                start: false
            });
            const { workspace } = server;
            const original = readBinary(workspace);

            const res = await server.request('/update', {
                method: 'POST',
                body: { version: '2027.1.0' }
            });
            assert.equal(res.status, 500, res.text);
            assert.match(res.text, /^Failed to update cloudflared: /);

            const status = await getUpdateStatus(server);
            assert.equal(status.updating, false);
            assert.equal(status.version, '2027.1.0');
            assert.equal(typeof status.error, 'string');
            assert.ok(status.error.length > 0);
            assert.equal(/[\r\n]/.test(status.error), false, `status error should be single line: ${JSON.stringify(status.error)}`);
            assert.equal(status.error.includes('details that must not leak'), false);

            if (downloadMode === 'http404') {
                assert.match(status.error, /HTTP 404/);
            }
            if (downloadMode === 'http500') {
                assert.match(status.error, /HTTP 500/);
            }
            if (downloadMode === 'empty') {
                assert.match(status.error, /empty/i);
            }
            if (downloadMode === 'network') {
                assert.match(status.error, /simulated download network failure/);
            }

            assert.equal(readBinary(workspace), original);
            assert.equal(fs.statSync(workspace.binaryPath).mode & 0o777, 0o755);
            assert.deepEqual(tempSiblingFiles(workspace), []);
        });
    }
});

test('early validation failures record status updating:false with an error message', async (t) => {
    await t.test('invalid version returns 400 and records error', async (t2) => {
        const server = await startServer(t2, {
            installedVersion: '2026.12.0',
            hubTags: ['latest', '2027.1.0']
        });
        const { workspace } = server;
        const original = readBinary(workspace);

        const res = await server.request('/update', {
            method: 'POST',
            body: { version: '1.2' }
        });
        assert.equal(res.status, 400, res.text);
        assert.match(res.text, /Invalid cloudflared version/);

        const status = await getUpdateStatus(server);
        assert.equal(status.updating, false);
        assert.equal(status.version, null);
        assert.equal(typeof status.error, 'string');
        assert.match(status.error, /Invalid cloudflared version/);
        assert.equal(/[\r\n]/.test(status.error), false);
        assert.equal(readBinary(workspace), original);
        assert.equal(downloadRequests(server.readFetchLog()).length, 0);
    });

    await t.test('non-string version returns 400 and records error', async (t2) => {
        const server = await startServer(t2, {
            installedVersion: '2026.12.0',
            hubTags: ['latest', '2027.1.0']
        });

        const res = await server.request('/update', {
            method: 'POST',
            body: { version: 123 }
        });
        assert.equal(res.status, 400, res.text);

        const status = await getUpdateStatus(server);
        assert.equal(status.updating, false);
        assert.equal(status.version, null);
        assert.equal(typeof status.error, 'string');
        assert.match(status.error, /Invalid cloudflared version/);
    });

    for (const hubMode of ['http500', 'network', 'invalidtag']) {
        await t.test(`hub failure ${hubMode} returns 502 and records error`, async (t2) => {
            const server = await startServer(t2, {
                installedVersion: '2026.12.0',
                hubMode,
                start: false
            });
            const { workspace } = server;
            const original = readBinary(workspace);

            const res = await server.request('/update', {
                method: 'POST',
                body: {}
            });
            assert.equal(res.status, 502, res.text);
            assert.match(res.text, /Unable to determine the latest cloudflared version/);

            const status = await getUpdateStatus(server);
            assert.deepEqual(status, {
                updating: false,
                version: null,
                error: 'Unable to determine the latest cloudflared version.'
            });
            assert.equal(readBinary(workspace), original);
            assert.equal(downloadRequests(server.readFetchLog()).length, 0);
        });
    }

    await t.test('unsupported platform returns 400 and records error', async (t2) => {
        const server = await startServer(t2, {
            platform: 'darwin',
            arch: 'x64',
            installedVersion: '2026.12.0',
            hubTags: ['latest', '2027.1.0']
        });
        const { workspace } = server;
        const original = readBinary(workspace);

        const res = await server.request('/update', {
            method: 'POST',
            body: { version: '2027.1.0' }
        });
        assert.equal(res.status, 400, res.text);
        assert.match(res.text, /Unsupported platform/);

        const status = await getUpdateStatus(server);
        assert.equal(status.updating, false);
        assert.equal(status.version, '2027.1.0');
        assert.equal(typeof status.error, 'string');
        assert.match(status.error, /Unsupported platform/);
        assert.match(status.error, /darwin\/x64/);
        assert.equal(readBinary(workspace), original);
        assert.equal(downloadRequests(server.readFetchLog()).length, 0);
    });
});

test('up-to-date no-op sets status to updating:false with version, null error, and clears prior error', async (t) => {
    const server = await startServer(t, {
        installedVersion: '2027.1.0',
        downloadVersion: '2027.1.0',
        hubTags: ['latest', '2027.1.0'],
        start: false
    });

    // Seed a prior validation error.
    const invalid = await server.request('/update', {
        method: 'POST',
        body: { version: 'bad' }
    });
    assert.equal(invalid.status, 400, invalid.text);
    const seeded = await getUpdateStatus(server);
    assert.equal(seeded.updating, false);
    assert.match(seeded.error, /Invalid cloudflared version/);

    const explicit = await server.request('/update', {
        method: 'POST',
        body: { version: '2027.1.0' }
    });
    assert.equal(explicit.status, 200, explicit.text);
    assert.match(explicit.text, /already up to date/i);
    assert.deepEqual(await getUpdateStatus(server), {
        updating: false,
        version: '2027.1.0',
        error: null
    });

    const implicit = await server.request('/update', {
        method: 'POST',
        body: {}
    });
    assert.equal(implicit.status, 200, implicit.text);
    assert.match(implicit.text, /already up to date/i);
    assert.deepEqual(await getUpdateStatus(server), {
        updating: false,
        version: '2027.1.0',
        error: null
    });
    assert.equal(downloadRequests(server.readFetchLog()).length, 0);
});

test('client aborting a gated POST /update keeps the server alive and the update completes in the background', async (t) => {
    const server = await startServer(t, {
        installedVersion: '2026.12.0',
        downloadVersion: '2027.1.0',
        downloadMode: 'gate',
        hubTags: ['latest', '2027.1.0'],
        start: false
    });
    const { workspace } = server;
    const original = readBinary(workspace);

    const controller = new AbortController();
    const updatePromise = server.request('/update', {
        method: 'POST',
        body: { version: '2027.1.0' },
        signal: controller.signal
    });

    await waitFor(
        () => downloadRequests(server.readFetchLog()).length >= 1,
        { timeout: 5000, label: 'aborted update to reach download fetch' }
    );

    controller.abort();
    await assert.rejects(updatePromise, (error) => {
        assert.ok(error, 'expected the aborted request to reject');
        return error.name === 'AbortError';
    });

    // Simulate a browser refresh/close: the server must remain alive and keep
    // reporting the background update as in progress.
    await sleep(80);
    assert.equal(server.child.exitCode, null, `server exited early: ${JSON.stringify(server.logs())}`);
    assert.equal(isAlive(server.child.pid), true);

    assert.deepEqual(await getUpdateStatus(server), {
        updating: true,
        version: '2027.1.0',
        error: null
    });
    assert.equal(readBinary(workspace), original);
    assert.deepEqual(tempSiblingFiles(workspace), []);
    assert.equal(downloadRequests(server.readFetchLog()).length, 1);

    fs.writeFileSync(workspace.gateFile, 'release');

    const finalStatus = await waitFor(async () => {
        const status = await getUpdateStatus(server);
        return status.updating === false ? status : null;
    }, { timeout: 6000, label: 'background update to finish' });

    assert.deepEqual(finalStatus, {
        updating: false,
        version: '2027.1.0',
        error: null
    });
    assert.equal(server.child.exitCode, null, `server exited early: ${JSON.stringify(server.logs())}`);
    assert.equal(isAlive(server.child.pid), true);
    assert.equal(readBinary(workspace), fs.readFileSync(workspace.downloadFile, 'utf8'));
    assert.deepEqual(tempSiblingFiles(workspace), []);
    assert.equal(fs.statSync(workspace.binaryPath).mode & 0o777, 0o755);
    assert.equal(downloadRequests(server.readFetchLog()).length, 1);

    const versionInfo = await server.request('/new-version');
    assert.deepEqual(versionInfo.json, {
        current_version: '2027.1.0',
        latest_version: '2027.1.0',
        update: false
    });

    // Status stays idle for a subsequent reopen.
    await sleep(50);
    assert.deepEqual(await getUpdateStatus(server), {
        updating: false,
        version: '2027.1.0',
        error: null
    });
});
