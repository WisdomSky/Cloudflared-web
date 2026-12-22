'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { startTestServer } = require('../test-support/harness.js');

const APP_VERSION_URL = 'https://raw.githubusercontent.com/WisdomSky/Cloudflared-web/main/app-version.json';
const APP_JS = path.resolve(__dirname, '../app.js');
const REPO_ROOT = path.resolve(__dirname, '../../..');

async function startServer(t, options) {
    const server = await startTestServer(options);
    t.after(async () => {
        await server.stop();
    });
    return server;
}

function requestEntries(fetchLog) {
    return fetchLog.filter((entry) => entry && entry.event === 'request');
}

test('GET /app-version returns exact JSON and fetches the default remote app-version.json', async (t) => {
    const server = await startServer(t, { appVersion: '1.1.0' });

    const res = await server.request('/app-version');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /^application\/json/);
    assert.deepEqual(res.json, {
        current_version: '1.1.0',
        latest_version: '1.1.0',
        update: false
    });
    assert.deepEqual(Object.keys(res.json).sort(), ['current_version', 'latest_version', 'update']);

    const requests = requestEntries(server.readFetchLog());
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, APP_VERSION_URL);
    assert.equal(requests[0].method, 'GET');
});

test('GET /app-version reports update true when remote version differs from APP_VERSION', async (t) => {
    for (const remote of ['1.2.0', '2.0.0', '0.9.0']) {
        const server = await startTestServer({ appVersion: remote });
        try {
            const res = await server.request('/app-version');
            assert.equal(res.status, 200);
            assert.deepEqual(res.json, {
                current_version: '1.1.0',
                latest_version: remote,
                update: true
            }, `remote ${remote} should yield update true`);
        } finally {
            await server.stop();
        }
    }
});

test('GET /app-version falls back to current version on remote failure modes', async (t) => {
    const modes = ['network', 'http500', 'invalidjson', 'invalidversion', 'empty'];

    for (const appVersionMode of modes) {
        const server = await startTestServer({ appVersionMode });
        try {
            const res = await server.request('/app-version');
            assert.equal(res.status, 200, `mode ${appVersionMode} should still return 200`);
            assert.deepEqual(res.json, {
                current_version: '1.1.0',
                latest_version: '1.1.0',
                update: false
            }, `mode ${appVersionMode} should fall back to current version`);

            // The server must remain healthy after a failed remote fetch.
            const health = await server.request('/config');
            assert.equal(health.status, 200, `mode ${appVersionMode} should not crash the server`);
        } finally {
            await server.stop();
        }
    }
});

test('GET /app-version falls back on invalid remote payload shapes', async (t) => {
    const payloads = [
        'null',
        '[]',
        JSON.stringify({ version: 123 }),
        JSON.stringify({ version: '1.2' }),
        JSON.stringify({ version: '1.2.0.0' }),
        JSON.stringify({ app_version: '   ' })
    ];

    for (const appVersionJson of payloads) {
        const server = await startTestServer({ appVersionJson });
        try {
            const res = await server.request('/app-version');
            assert.equal(res.status, 200, `payload ${appVersionJson} should return 200`);
            assert.deepEqual(res.json, {
                current_version: '1.1.0',
                latest_version: '1.1.0',
                update: false
            }, `payload ${appVersionJson} should fall back to current version`);
        } finally {
            await server.stop();
        }
    }
});

test('GET /app-version accepts object, app_version, bare string, and whitespace-padded payloads', async (t) => {
    const cases = [
        {
            name: 'app_version object field',
            appVersionJson: { app_version: '1.2.0' },
            latest: '1.2.0'
        },
        {
            name: 'bare JSON string',
            appVersionJson: JSON.stringify('1.2.0'),
            latest: '1.2.0'
        },
        {
            name: 'whitespace-padded object value',
            appVersionJson: { version: '  1.3.0  ' },
            latest: '1.3.0'
        },
        {
            name: 'whitespace-padded bare string',
            appVersionJson: JSON.stringify('  1.4.0\t'),
            latest: '1.4.0'
        }
    ];

    for (const testCase of cases) {
        const server = await startTestServer({ appVersionJson: testCase.appVersionJson });
        try {
            const res = await server.request('/app-version');
            assert.equal(res.status, 200, `${testCase.name} should return 200`);
            assert.deepEqual(res.json, {
                current_version: '1.1.0',
                latest_version: testCase.latest,
                update: true
            }, testCase.name);
        } finally {
            await server.stop();
        }
    }
});

test('GET /new-app-version alias returns the same response as /app-version', async (t) => {
    const server = await startServer(t, { appVersion: '1.2.0' });

    const first = await server.request('/app-version');
    const second = await server.request('/new-app-version');

    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.deepEqual(first.json, {
        current_version: '1.1.0',
        latest_version: '1.2.0',
        update: true
    });
    assert.deepEqual(second.json, first.json);

    const requests = requestEntries(server.readFetchLog());
    assert.equal(requests.length, 2);
    assert.equal(requests[0].url, APP_VERSION_URL);
    assert.equal(requests[1].url, APP_VERSION_URL);
});

test('APP_VERSION_URL environment variable overrides the remote app-version URL', async (t) => {
    const customUrl = 'https://versions.example.test/custom/app-version.json';
    const server = await startServer(t, {
        appVersion: '1.4.0',
        appVersionUrl: customUrl
    });

    const res = await server.request('/app-version');
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, {
        current_version: '1.1.0',
        latest_version: '1.4.0',
        update: true
    });

    const requests = requestEntries(server.readFetchLog());
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, customUrl);
    assert.equal(requests[0].method, 'GET');
});

test('repo app-version.json matches APP_VERSION in app.js and backend defines the expected defaults', () => {
    const versionFile = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'app-version.json'), 'utf8'));
    assert.deepEqual(versionFile, { version: '1.1.0' });

    const source = fs.readFileSync(APP_JS, 'utf8');
    assert.match(source, /const APP_VERSION = "1\.1\.0";/);
    assert.match(source, /const DEFAULT_APP_VERSION_URL = 'https:\/\/raw\.githubusercontent\.com\/WisdomSky\/Cloudflared-web\/main\/app-version\.json';/);

    const constantMatch = source.match(/const APP_VERSION = "([^"]+)";/);
    assert.ok(constantMatch, 'expected APP_VERSION constant in app.js');
    assert.equal(versionFile.version, constantMatch[1]);
});
