'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
    startTestServer,
    readJsonLines,
    waitFor
} = require('../test-support/harness.js');

const HUB_PREFIX = 'https://registry.hub.docker.com/';
const DEFAULT_RELEASES_PREFIX = 'https://github.com/cloudflare/cloudflared/releases/download/';

function isAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return e.code === 'EPERM';
    }
}

function downloadRequests(fetchLog) {
    return fetchLog.filter(
        (entry) => entry && entry.event === 'request' && !entry.url.startsWith(HUB_PREFIX)
    );
}

function hubRequests(fetchLog) {
    return fetchLog.filter(
        (entry) => entry && entry.event === 'request' && entry.url.startsWith(HUB_PREFIX)
    );
}

function tunnelStarts(spawnLog) {
    return spawnLog.filter((entry) => entry && entry.event === 'start');
}

function tempSiblingFiles(workspace) {
    return fs.readdirSync(workspace.binariesDir).filter((name) => name.includes('.update-'));
}

function readBinary(workspace) {
    return fs.readFileSync(workspace.binaryPath, 'utf8');
}

function writeVersionConfig(workspace, config) {
    fs.writeFileSync(workspace.versionFile, JSON.stringify(config));
}

async function startServer(t, options) {
    const server = await startTestServer(options);
    t.after(async () => {
        await server.stop();
    });
    return server;
}

test('GET /new-version reports installed binary version and Docker Hub latest', async (t) => {
    const server = await startServer(t, {
        installedVersion: '2026.12.0',
        hubTags: ['latest', '2027.1.0']
    });
    const { workspace } = server;

    const first = await server.request('/new-version');
    assert.equal(first.status, 200);
    assert.deepEqual(first.json, {
        current_version: '2026.12.0',
        latest_version: '2027.1.0',
        update: true
    });
    const hubs = hubRequests(server.readFetchLog());
    assert.equal(hubs.length, 1);
    assert.ok(hubs[0].url.startsWith(HUB_PREFIX));

    // Changing the binary version output changes current_version.
    writeVersionConfig(workspace, { stdout: 'cloudflared version 2027.1.0 (built test)\n' });
    const second = await server.request('/new-version');
    assert.equal(second.status, 200);
    assert.deepEqual(second.json, {
        current_version: '2027.1.0',
        latest_version: '2027.1.0',
        update: false
    });
});

test('installed version parsing supports stdout, stderr, and VERSION env fallback', async (t) => {
    const server = await startServer(t, {
        installedVersion: '2026.12.0',
        version: '2024.1.2',
        hubTags: ['latest', '2027.1.0']
    });
    const { workspace } = server;

    writeVersionConfig(workspace, { stdout: 'cloudflared version 2026.12.0 (built 2026-12-16)\n' });
    let res = await server.request('/new-version');
    assert.equal(res.json.current_version, '2026.12.0');

    writeVersionConfig(workspace, { stderr: 'cloudflared version 2025.3.2 (built 2025-03-02)\n' });
    res = await server.request('/new-version');
    assert.equal(res.json.current_version, '2025.3.2');

    writeVersionConfig(workspace, { stdout: 'cloudflared version unknown\n' });
    res = await server.request('/new-version');
    assert.equal(res.json.current_version, '2024.1.2');
    assert.equal(res.json.latest_version, '2027.1.0');
    assert.equal(res.json.update, true);

    writeVersionConfig(workspace, { exitCode: 1 });
    res = await server.request('/new-version');
    assert.equal(res.json.current_version, '2024.1.2');

    // Up-to-date detection also works with the VERSION env fallback.
    const upToDate = await server.request('/update', {
        method: 'POST',
        body: { version: '2024.1.2' }
    });
    assert.equal(upToDate.status, 200);
    assert.match(upToDate.text, /already up to date/i);
    assert.equal(downloadRequests(server.readFetchLog()).length, 0);
});

test('GET /new-version falls back to current version when Docker Hub fails or has invalid tags', async (t) => {
    for (const hubMode of ['http500', 'network', 'invalidtag', 'emptyresults']) {
        await t.test(hubMode, async (t2) => {
            const server = await startServer(t2, {
                installedVersion: '2026.12.0',
                hubMode
            });
            const res = await server.request('/new-version');
            assert.equal(res.status, 200);
            assert.deepEqual(res.json, {
                current_version: '2026.12.0',
                latest_version: '2026.12.0',
                update: false
            });
        });
    }
});

test('POST /update rejects invalid or non-string versions with 400 and no side effects', async (t) => {
    const server = await startServer(t, {
        installedVersion: '2026.12.0',
        hubTags: ['latest', '2027.1.0']
    });
    const { workspace } = server;
    const original = readBinary(workspace);

    const invalidBodies = [
        { version: '1.2' },
        { version: 'v2027.1.0' },
        { version: '2027.1.0-beta' },
        { version: '2027.1.0.1' },
        { version: 123 },
        { version: ['2027.1.0'] },
        { version: true },
        { version: { value: '2027.1.0' } }
    ];

    for (const body of invalidBodies) {
        const res = await server.request('/update', { method: 'POST', body });
        assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(body)}, got ${res.status}: ${res.text}`);
        assert.match(res.text, /Invalid cloudflared version/);
    }

    // Malformed JSON is rejected by the body parser with 400 too.
    const malformed = await server.request('/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"version":'
    });
    assert.equal(malformed.status, 400);

    assert.equal(readBinary(workspace), original);
    assert.deepEqual(tempSiblingFiles(workspace), []);
    assert.equal(downloadRequests(server.readFetchLog()).length, 0);
    assert.equal(tunnelStarts(server.readSpawnLog()).length, 0);
});

test('POST /update returns 409 while another update is in progress', async (t) => {
    const server = await startServer(t, {
        installedVersion: '2026.12.0',
        downloadVersion: '2027.1.0',
        downloadMode: 'gate',
        hubTags: ['latest', '2027.1.0']
    });
    const { workspace } = server;
    const original = readBinary(workspace);

    const firstPromise = server.request('/update', {
        method: 'POST',
        body: { version: '2027.1.0' }
    });

    await waitFor(
        () => downloadRequests(server.readFetchLog()).length >= 1,
        { timeout: 5000, label: 'first update to reach download fetch' }
    );

    const statusBefore = await server.request('/update/status');
    assert.equal(statusBefore.status, 200);
    assert.deepEqual(statusBefore.json, {
        updating: true,
        version: '2027.1.0',
        error: null
    });

    // Second update while first is gated in download.
    const second = await server.request('/update', {
        method: 'POST',
        body: { version: '2027.2.0' }
    });
    assert.equal(second.status, 409);
    assert.match(second.text, /already in progress/i);
    assert.equal(downloadRequests(server.readFetchLog()).length, 1);

    const statusAfterConflict = await server.request('/update/status');
    assert.equal(statusAfterConflict.status, 200);
    assert.deepEqual(statusAfterConflict.json, {
        updating: true,
        version: '2027.1.0',
        error: null
    });

    // Binary should still be untouched while first download is pending.
    assert.equal(readBinary(workspace), original);

    fs.writeFileSync(workspace.gateFile, 'release');

    const first = await firstPromise;
    assert.equal(first.status, 200, first.text);
    assert.match(first.text, /Updated cloudflared to 2027\.1\.0/);

    assert.equal(readBinary(workspace), fs.readFileSync(workspace.downloadFile, 'utf8'));
    assert.deepEqual(tempSiblingFiles(workspace), []);
    assert.equal(downloadRequests(server.readFetchLog()).length, 1);

    const statusAfterCompletion = await server.request('/update/status');
    assert.equal(statusAfterCompletion.status, 200);
    assert.deepEqual(statusAfterCompletion.json, {
        updating: false,
        version: '2027.1.0',
        error: null
    });

    // Guard was released after completion.
    const after = await server.request('/update', {
        method: 'POST',
        body: { version: '2027.1.0' }
    });
    assert.equal(after.status, 200);
    assert.match(after.text, /already up to date/i);
    assert.equal(downloadRequests(server.readFetchLog()).length, 1);
});

test('POST /update with explicit version replaces symlink target atomically and clears /new-version banner', async (t) => {
    const server = await startServer(t, {
        installedVersion: '2026.12.0',
        downloadVersion: '2027.1.0',
        dpkgArch: 'amd64',
        baseUrl: 'https://updates.test/cloudflared/releases/download/',
        hubTags: ['latest', '2027.1.0']
    });
    const { workspace } = server;

    const before = await server.request('/new-version');
    assert.deepEqual(before.json, {
        current_version: '2026.12.0',
        latest_version: '2027.1.0',
        update: true
    });

    const oldContent = readBinary(workspace);
    assert.notEqual(oldContent, fs.readFileSync(workspace.downloadFile, 'utf8'));

    const res = await server.request('/update', {
        method: 'POST',
        body: { version: '2027.1.0' }
    });
    assert.equal(res.status, 200, res.text);
    assert.match(res.text, /Updated cloudflared to 2027\.1\.0/);

    const downloads = downloadRequests(server.readFetchLog());
    assert.equal(downloads.length, 1);
    assert.equal(
        downloads[0].url,
        'https://updates.test/cloudflared/releases/download/2027.1.0/cloudflared-linux-amd64'
    );
    assert.equal(downloads[0].method, 'GET');

    assert.equal(readBinary(workspace), fs.readFileSync(workspace.downloadFile, 'utf8'));
    const mode = fs.statSync(workspace.binaryPath).mode & 0o777;
    assert.equal(mode, 0o755);
    assert.equal(fs.lstatSync(workspace.linkPath).isSymbolicLink(), true);
    assert.equal(fs.realpathSync(workspace.linkPath), fs.realpathSync(workspace.binaryPath));
    assert.deepEqual(tempSiblingFiles(workspace), []);
    assert.equal(tunnelStarts(server.readSpawnLog()).length, 0);

    const after = await server.request('/new-version');
    assert.deepEqual(after.json, {
        current_version: '2027.1.0',
        latest_version: '2027.1.0',
        update: false
    });
});

test('POST /update without version or with empty version fetches latest from Docker Hub', async (t) => {
    const server = await startServer(t, {
        installedVersion: '2026.12.0',
        downloadVersion: '2027.1.0',
        hubTags: ['latest', '2027.1.0'],
        baseUrl: 'https://updates.test/cloudflared/releases/download'
    });
    const { workspace } = server;
    const oldContent = readBinary(workspace);

    // Absent version key.
    const absent = await server.request('/update', { method: 'POST', body: {} });
    assert.equal(absent.status, 200, absent.text);
    assert.match(absent.text, /Updated cloudflared to 2027\.1\.0/);
    assert.equal(readBinary(workspace), fs.readFileSync(workspace.downloadFile, 'utf8'));

    // Restore old binary, then empty string version should also fetch latest.
    fs.writeFileSync(workspace.binaryPath, oldContent);
    fs.chmodSync(workspace.binaryPath, 0o755);

    const empty = await server.request('/update', { method: 'POST', body: { version: '' } });
    assert.equal(empty.status, 200, empty.text);
    assert.match(empty.text, /Updated cloudflared to 2027\.1\.0/);

    const downloads = downloadRequests(server.readFetchLog());
    assert.equal(downloads.length, 2);
    assert.equal(
        downloads[0].url,
        'https://updates.test/cloudflared/releases/download/2027.1.0/cloudflared-linux-amd64'
    );
    assert.equal(
        downloads[1].url,
        'https://updates.test/cloudflared/releases/download/2027.1.0/cloudflared-linux-amd64'
    );
    assert.equal(hubRequests(server.readFetchLog()).length, 2);
});

test('POST /update returns 200 up to date without downloading or restarting', async (t) => {
    const server = await startServer(t, {
        installedVersion: '2027.1.0',
        downloadVersion: '2027.1.0',
        hubTags: ['latest', '2027.1.0'],
        start: false
    });
    const { workspace } = server;
    const original = readBinary(workspace);

    // Persist start=true after startup so a restart would be observable if
    // the up-to-date path did not short-circuit.
    fs.writeFileSync(workspace.configPath, JSON.stringify({ token: 'test-token', start: true }, null, 2));

    const explicit = await server.request('/update', {
        method: 'POST',
        body: { version: '2027.1.0' }
    });
    assert.equal(explicit.status, 200);
    assert.match(explicit.text, /already up to date/i);
    assert.equal(hubRequests(server.readFetchLog()).length, 0);

    const implicit = await server.request('/update', { method: 'POST', body: {} });
    assert.equal(implicit.status, 200);
    assert.match(implicit.text, /already up to date/i);
    assert.equal(hubRequests(server.readFetchLog()).length, 1);

    assert.equal(readBinary(workspace), original);
    assert.equal(downloadRequests(server.readFetchLog()).length, 0);
    assert.deepEqual(tempSiblingFiles(workspace), []);
    assert.equal(tunnelStarts(server.readSpawnLog()).length, 0);
});

test('POST /update returns 502 when Docker Hub fails or returns invalid tag without touching binary', async (t) => {
    for (const hubMode of ['http500', 'network', 'invalidtag']) {
        await t.test(hubMode, async (t2) => {
            const server = await startServer(t2, {
                installedVersion: '2026.12.0',
                hubMode,
                start: false
            });
            const { workspace } = server;
            const original = readBinary(workspace);

            fs.writeFileSync(workspace.configPath, JSON.stringify({ token: 'test-token', start: true }, null, 2));

            const res = await server.request('/update', { method: 'POST', body: {} });
            assert.equal(res.status, 502, res.text);
            assert.match(res.text, /Unable to determine the latest cloudflared version/);
            assert.equal(downloadRequests(server.readFetchLog()).length, 0);
            assert.equal(readBinary(workspace), original);
            assert.equal(fs.statSync(workspace.binaryPath).mode & 0o777, 0o755);
            assert.deepEqual(tempSiblingFiles(workspace), []);
            assert.equal(tunnelStarts(server.readSpawnLog()).length, 0);
        });
    }
});

test('POST /update returns 400 on non-linux platform without downloading or restarting', async (t) => {
    const server = await startServer(t, {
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
    assert.match(res.text, /darwin\/x64/);
    assert.equal(downloadRequests(server.readFetchLog()).length, 0);
    assert.equal(readBinary(workspace), original);
    assert.deepEqual(tempSiblingFiles(workspace), []);
    assert.equal(tunnelStarts(server.readSpawnLog()).length, 0);
});

test('asset mapping uses dpkg architecture, then falls back to Node architecture, and default release base URL', async (t) => {
    const dpkgCases = [
        ['amd64', 'cloudflared-linux-amd64'],
        ['arm64', 'cloudflared-linux-arm64'],
        ['armhf', 'cloudflared-linux-armhf'],
        ['armel', 'cloudflared-linux-arm'],
        ['arm', 'cloudflared-linux-arm'],
        ['i386', 'cloudflared-linux-386'],
        ['riscv64', 'cloudflared-linux-amd64'] // unknown dpkg arch falls back to Node x64
    ];

    // No CLOUDFLARED_BASE_URL -> default GitHub release download URL.
    const dpkgServer = await startServer(t, {
        dpkgArch: 'amd64',
        arch: 'x64',
        installedVersion: '2026.12.0',
        downloadMode: 'http404',
        baseUrl: null
    });
    for (const [arch, expectedAsset] of dpkgCases) {
        fs.writeFileSync(dpkgServer.workspace.dpkgFile, `${arch}\n`);
        const res = await dpkgServer.request('/update', {
            method: 'POST',
            body: { version: '2027.1.0' }
        });
        assert.equal(res.status, 500, `arch=${arch}: ${res.text}`);
        const downloads = downloadRequests(dpkgServer.readFetchLog());
        const last = downloads[downloads.length - 1];
        assert.equal(
            last.url,
            `${DEFAULT_RELEASES_PREFIX}2027.1.0/${expectedAsset}`,
            `arch=${arch}`
        );
    }

    const nodeArchCases = [
        ['x64', 'cloudflared-linux-amd64'],
        ['arm64', 'cloudflared-linux-arm64'],
        ['arm', 'cloudflared-linux-arm'],
        ['ia32', 'cloudflared-linux-386']
    ];

    for (const [nodeArch, expectedAsset] of nodeArchCases) {
        await t.test(`node arch fallback ${nodeArch}`, async (t2) => {
            const server = await startServer(t2, {
                arch: nodeArch,
                dpkgArch: '__FAIL__',
                installedVersion: '2026.12.0',
                downloadMode: 'http404',
                baseUrl: 'https://updates.test/releases/download'
            });
            const res = await server.request('/update', {
                method: 'POST',
                body: { version: '2027.1.0' }
            });
            assert.equal(res.status, 500, res.text);
            const downloads = downloadRequests(server.readFetchLog());
            const last = downloads[downloads.length - 1];
            assert.equal(
                last.url,
                `https://updates.test/releases/download/2027.1.0/${expectedAsset}`
            );
        });
    }
});

test('download failures return 500 with sanitized message, leave binary unchanged, and clean up', async (t) => {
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

            fs.writeFileSync(workspace.configPath, JSON.stringify({ token: 'test-token', start: true }, null, 2));

            const res = await server.request('/update', {
                method: 'POST',
                body: { version: '2027.1.0' }
            });
            assert.equal(res.status, 500, res.text);
            assert.match(res.text, /^Failed to update cloudflared: /);
            assert.equal(/[\r\n]/.test(res.text), false, `response should be single line: ${JSON.stringify(res.text)}`);
            assert.equal(res.text.includes('details that must not leak'), false);

            if (downloadMode === 'http404') {
                assert.match(res.text, /HTTP 404/);
            }
            if (downloadMode === 'http500') {
                assert.match(res.text, /HTTP 500/);
            }
            if (downloadMode === 'empty') {
                assert.match(res.text, /empty/i);
            }
            if (downloadMode === 'network') {
                assert.match(res.text, /simulated download network failure/);
            }

            assert.equal(readBinary(workspace), original);
            assert.equal(fs.statSync(workspace.binaryPath).mode & 0o777, 0o755);
            assert.deepEqual(tempSiblingFiles(workspace), []);
            assert.equal(downloadRequests(server.readFetchLog()).length, 1);
            assert.equal(tunnelStarts(server.readSpawnLog()).length, 0);

            // The in-progress guard must be released after a failure.
            const retry = await server.request('/update', {
                method: 'POST',
                body: { version: '2027.1.0' }
            });
            assert.equal(retry.status, 500, retry.text);
        });
    }
});

test('missing cloudflared binary in PATH returns sanitized 500 without downloading or restarting', async (t) => {
    const server = await startServer(t, {
        installedVersion: '2026.12.0',
        downloadVersion: '2027.1.0',
        hubTags: ['latest', '2027.1.0'],
        start: false
    });
    const { workspace } = server;

    fs.unlinkSync(workspace.linkPath);
    fs.writeFileSync(workspace.configPath, JSON.stringify({ token: 'test-token', start: true }, null, 2));

    const res = await server.request('/update', {
        method: 'POST',
        body: { version: '2027.1.0' }
    });
    assert.equal(res.status, 500, res.text);
    assert.match(res.text, /^Failed to update cloudflared: /);
    assert.match(res.text, /command -v cloudflared/);
    assert.equal(/[\r\n]/.test(res.text), false);

    assert.equal(downloadRequests(server.readFetchLog()).length, 0);
    assert.equal(tunnelStarts(server.readSpawnLog()).length, 0);
    assert.deepEqual(fs.readdirSync(workspace.binariesDir), ['cloudflared']);
});

test('rename failure removes temp file and leaves original binary untouched', async (t) => {
    const server = await startServer(t, {
        installedVersion: '2026.12.0',
        downloadVersion: '2027.1.0',
        failRename: true,
        start: false
    });
    const { workspace } = server;
    const original = readBinary(workspace);

    fs.writeFileSync(workspace.configPath, JSON.stringify({ token: 'test-token', start: true }, null, 2));

    const res = await server.request('/update', {
        method: 'POST',
        body: { version: '2027.1.0' }
    });
    assert.equal(res.status, 500, res.text);
    assert.match(res.text, /^Failed to update cloudflared: /);
    assert.match(res.text, /simulated rename failure/);
    assert.equal(/[\r\n]/.test(res.text), false);

    assert.equal(readBinary(workspace), original);
    assert.equal(fs.statSync(workspace.binaryPath).mode & 0o777, 0o755);
    assert.deepEqual(tempSiblingFiles(workspace), []);
    assert.equal(tunnelStarts(server.readSpawnLog()).length, 0);
});

test('successful update stops the running tunnel, waits for exit, and restarts with token and additional args', async (t) => {
    const server = await startServer(t, {
        start: true,
        token: 'test-token-123',
        installedVersion: '2026.12.0',
        downloadVersion: '2027.1.0',
        dpkgArch: 'amd64',
        sigintDelayMs: 150,
        hubTags: ['latest', '2027.1.0'],
        env: {
            METRICS_ENABLE: 'true',
            METRICS_PORT: '61234',
            EDGE_BIND_ADDRESS: '192.0.2.10',
            GRACE_PERIOD: '30s',
            REGION: 'us',
            RETRIES: '3',
            EDGE_IP_VERSION: '4',
            PROTOCOL: 'http2'
        }
    });
    const { workspace } = server;

    // Startup restarts the persisted tunnel after 2s.
    const oldStarts = await waitFor(() => {
        const starts = tunnelStarts(server.readSpawnLog());
        return starts.length >= 1 ? starts : null;
    }, { timeout: 6000, label: 'initial tunnel process start' });
    const oldStart = oldStarts[0];
    assert.equal(oldStart.version, '2026.12.0');

    const res = await server.request('/update', {
        method: 'POST',
        body: { version: '2027.1.0' }
    });
    assert.equal(res.status, 200, res.text);
    assert.match(res.text, /Updated cloudflared to 2027\.1\.0/);

    const events = await waitFor(() => {
        const entries = server.readSpawnLog();
        const newStart = entries.find(
            (entry) => entry && entry.event === 'start' && entry.version === '2027.1.0'
        );
        return newStart ? entries : null;
    }, { timeout: 5000, label: 'restarted tunnel process start' });

    const expectedArgs = [
        'tunnel',
        '--no-autoupdate',
        '--metrics',
        '0.0.0.0:61234',
        '--edge-ip-version',
        '4',
        '--edge-bind-address',
        '192.0.2.10',
        '--grace-period',
        '30s',
        '--region',
        'us',
        '--retries',
        '3',
        '--protocol',
        'http2',
        'run',
        '--token',
        'test-token-123'
    ];

    const startEvents = events.filter((entry) => entry && entry.event === 'start');
    assert.equal(startEvents.length, 2);
    const oldPid = startEvents[0].pid;
    const newPid = startEvents[1].pid;
    assert.notEqual(oldPid, newPid);
    assert.equal(startEvents[0].version, '2026.12.0');
    assert.deepEqual(startEvents[0].args, expectedArgs);
    assert.equal(startEvents[1].version, '2027.1.0');
    assert.deepEqual(startEvents[1].args, expectedArgs);

    const oldEvents = events.filter((entry) => entry && entry.pid === oldPid).map((entry) => entry.event);
    assert.deepEqual(oldEvents, ['start', 'sigint', 'exit']);

    const oldExitIndex = events.findIndex(
        (entry) => entry && entry.pid === oldPid && entry.event === 'exit'
    );
    const newStartIndex = events.findIndex(
        (entry) => entry && entry.pid === newPid && entry.event === 'start'
    );
    assert.ok(oldExitIndex >= 0 && newStartIndex > oldExitIndex, 'new tunnel must start after old exit');
    assert.equal(isAlive(oldPid), false);
    assert.equal(isAlive(newPid), true);

    assert.equal(readBinary(workspace), fs.readFileSync(workspace.downloadFile, 'utf8'));
    assert.deepEqual(tempSiblingFiles(workspace), []);

    const versionInfo = await server.request('/new-version');
    assert.deepEqual(versionInfo.json, {
        current_version: '2027.1.0',
        latest_version: '2027.1.0',
        update: false
    });

    // Ensure persisted config file remained unchanged.
    const persisted = JSON.parse(fs.readFileSync(workspace.configPath, 'utf8'));
    assert.deepEqual(persisted, { token: 'test-token-123', start: true });
});
