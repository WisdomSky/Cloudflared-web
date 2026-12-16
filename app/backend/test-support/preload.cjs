'use strict';

/*
 * Test-only preload for spawning app.js with isolated filesystem paths,
 * stubbed network responses, and a simulated platform.
 *
 * It is loaded with `node --require ./test-support/preload.cjs app.js`.
 * Production code is not modified.
 */

const fs = require('node:fs');
const path = require('node:path');

const realReadFileSync = fs.readFileSync.bind(fs);
const realAppendFileSync = fs.appendFileSync.bind(fs);
const realExistsSync = fs.existsSync.bind(fs);
const realRenameSync = fs.renameSync.bind(fs);

const configPath = process.env.TEST_CONFIG_PATH;
const cloudflaredDir = process.env.TEST_CLOUDFLARED_DIR;
const DEFAULT_APP_VERSION_URL = 'https://raw.githubusercontent.com/WisdomSky/Cloudflared-web/main/app-version.json';

function mapPath(p) {
    if (typeof p !== 'string') {
        return p;
    }

    if (configPath && p === '/config/config.json') {
        return configPath;
    }

    if (cloudflaredDir && (p === '/root/.cloudflared' || p.startsWith('/root/.cloudflared/'))) {
        const rest = p.slice('/root/.cloudflared'.length).replace(/^\/+/, '');
        return rest ? path.join(cloudflaredDir, rest) : cloudflaredDir;
    }

    return p;
}

if (configPath || cloudflaredDir) {
    const realWriteFileSync = fs.writeFileSync;
    const realMkdirSync = fs.mkdirSync;

    fs.readFileSync = function (file, ...args) {
        return realReadFileSync(mapPath(file), ...args);
    };
    fs.writeFileSync = function (file, ...args) {
        return realWriteFileSync.call(fs, mapPath(file), ...args);
    };
    fs.existsSync = function (file) {
        return realExistsSync(mapPath(file));
    };
    fs.mkdirSync = function (dir, ...args) {
        return realMkdirSync.call(fs, mapPath(dir), ...args);
    };
}

if (process.env.TEST_FAIL_RENAME === '1') {
    fs.renameSync = function (oldPath, newPath, ...args) {
        if (typeof oldPath === 'string' && oldPath.includes('.update-')) {
            throw new Error('simulated rename failure');
        }
        return realRenameSync.call(fs, oldPath, newPath, ...args);
    };
}

if (process.env.TEST_PLATFORM) {
    Object.defineProperty(process, 'platform', {
        value: process.env.TEST_PLATFORM,
        configurable: true
    });
}

if (process.env.TEST_ARCH) {
    Object.defineProperty(process, 'arch', {
        value: process.env.TEST_ARCH,
        configurable: true
    });
}

function logFetch(entry) {
    const logPath = process.env.TEST_FETCH_LOG;
    if (!logPath) {
        return;
    }
    try {
        realAppendFileSync(logPath, JSON.stringify(entry) + '\n');
    } catch (e) {
        // Best effort logging only.
    }
}

function toArrayBuffer(buffer) {
    return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
}

function jsonResponse(status, payload) {
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: new Map(),
        json: async () => payload,
        text: async () => JSON.stringify(payload)
    };
}

function textResponse(status, text) {
    const buffer = Buffer.from(text);
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: new Map(),
        text: async () => text,
        arrayBuffer: async () => toArrayBuffer(buffer)
    };
}

async function waitForFile(file) {
    const start = Date.now();
    while (!realExistsSync(file)) {
        if (Date.now() - start > 20000) {
            throw new Error('Timed out waiting for test gate file.');
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

function handleHubRequest() {
    const mode = process.env.TEST_HUB_MODE || 'ok';

    if (mode === 'network') {
        throw new Error('simulated hub network failure');
    }
    if (mode === 'http500') {
        return jsonResponse(500, { message: 'simulated hub failure' });
    }
    if (mode === 'invalidtag') {
        return jsonResponse(200, {
            results: [{ name: 'latest' }, { name: 'not-a-valid-version' }]
        });
    }
    if (mode === 'emptyresults') {
        return jsonResponse(200, { results: [{ name: 'latest' }] });
    }

    let tags = [{ name: 'latest' }, { name: '2027.2.0' }];
    if (process.env.TEST_HUB_TAGS) {
        const parsed = JSON.parse(process.env.TEST_HUB_TAGS);
        tags = parsed.map((name) => (typeof name === 'string' ? { name } : name));
    }
    return jsonResponse(200, { results: tags });
}

async function handleDownloadRequest(url) {
    const mode = process.env.TEST_DOWNLOAD_MODE || 'ok';

    if (mode === 'network') {
        throw new Error('simulated download network failure\ndetails that must not leak');
    }
    if (mode === 'http404') {
        return textResponse(404, 'not found');
    }
    if (mode === 'http500') {
        return textResponse(500, 'server error');
    }
    if (mode === 'empty') {
        const status = 200;
        return {
            ok: true,
            status,
            headers: new Map(),
            arrayBuffer: async () => new ArrayBuffer(0),
            text: async () => ''
        };
    }
    if (mode === 'gate') {
        await waitForFile(process.env.TEST_DOWNLOAD_GATE);
    }

    let buffer = Buffer.from('#!/bin/sh\nexit 0\n');
    if (process.env.TEST_DOWNLOAD_FILE && realExistsSync(process.env.TEST_DOWNLOAD_FILE)) {
        buffer = realReadFileSync(process.env.TEST_DOWNLOAD_FILE);
    }

    return {
        ok: true,
        status: 200,
        headers: new Map(),
        arrayBuffer: async () => toArrayBuffer(buffer),
        text: async () => buffer.toString('utf8')
    };
}

function handleAppVersionRequest() {
    const mode = process.env.TEST_APP_VERSION_MODE || 'ok';

    if (mode === 'network') {
        throw new Error('simulated app version network failure');
    }
    if (mode === 'http500') {
        return jsonResponse(500, { message: 'simulated app version failure' });
    }
    if (mode === 'invalidjson') {
        return {
            ok: true,
            status: 200,
            headers: new Map(),
            json: async () => {
                throw new SyntaxError('Unexpected token in JSON');
            },
            text: async () => '{not valid json'
        };
    }
    if (mode === 'invalidversion') {
        return jsonResponse(200, { version: 'not-a-valid-version' });
    }
    if (mode === 'empty') {
        return jsonResponse(200, {});
    }

    if (process.env.TEST_APP_VERSION_JSON) {
        return jsonResponse(200, JSON.parse(process.env.TEST_APP_VERSION_JSON));
    }

    return jsonResponse(200, { version: process.env.TEST_APP_VERSION || '1.0.0' });
}

const appVersionUrls = [
    DEFAULT_APP_VERSION_URL,
    process.env.APP_VERSION_URL
].filter(Boolean);

const downloadPrefixes = [
    'https://github.com/cloudflare/cloudflared/releases/download/',
    process.env.CLOUDFLARED_BASE_URL,
    process.env.TEST_DOWNLOAD_PREFIX
].filter(Boolean);

globalThis.fetch = async function (input, init) {
    const url = typeof input === 'string' ? input : (input && input.url ? input.url : String(input));
    const method = (init && init.method) || 'GET';
    logFetch({ url, method, event: 'request' });

    if (url.startsWith('https://registry.hub.docker.com/')) {
        return handleHubRequest();
    }

    if (downloadPrefixes.some((prefix) => url.startsWith(prefix))) {
        const response = await handleDownloadRequest(url);
        logFetch({ url, method, event: 'response', status: response.status });
        return response;
    }

    if (appVersionUrls.includes(url)) {
        const response = await handleAppVersionRequest();
        logFetch({ url, method, event: 'response', status: response.status });
        return response;
    }

    throw new Error(`Unexpected fetch URL in tests: ${url}`);
};
