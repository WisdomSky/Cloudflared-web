'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const FRONTEND_SRC = path.resolve(__dirname, '../../frontend/src');
const APP_VUE = path.join(FRONTEND_SRC, 'App.vue');

function extractScript(source) {
    const match = source.match(/<script setup lang="ts">([\s\S]*?)<\/script>/);
    assert.ok(match, 'expected App.vue to contain a <script setup lang="ts"> block');
    return match[1];
}

function extractFunction(source, name) {
    const re = new RegExp(`(?:^|\\n)[ \\t]*((?:async\\s+)?function\\s+${name}\\s*\\()`);
    const match = re.exec(source);
    assert.ok(match, `expected App.vue to define function ${name}`);
    const start = match.index + match[0].indexOf(match[1]);
    let index = source.indexOf('{', start + match[1].length - 1);
    let depth = 0;
    let state = 'code';

    for (; index < source.length; index += 1) {
        const ch = source[index];
        const next = source[index + 1];
        if (state === 'code') {
            if (ch === "'" || ch === '"' || ch === '`') {
                state = ch;
                continue;
            }
            if (ch === '/' && next === '/') {
                state = 'lineComment';
                index += 1;
                continue;
            }
            if (ch === '/' && next === '*') {
                state = 'blockComment';
                index += 1;
                continue;
            }
            if (ch === '{') {
                depth += 1;
            } else if (ch === '}') {
                depth -= 1;
                if (depth === 0) {
                    return source.slice(start, index + 1);
                }
            }
        } else if (state === 'lineComment') {
            if (ch === '\n') {
                state = 'code';
            }
        } else if (state === 'blockComment') {
            if (ch === '*' && next === '/') {
                state = 'code';
                index += 1;
            }
        } else {
            if (ch === '\\') {
                index += 1;
                continue;
            }
            if (ch === state) {
                state = 'code';
            }
        }
    }

    throw new Error(`Unbalanced braces while extracting ${name} from App.vue`);
}

function stripSimpleTypes(code) {
    return code
        .replace(/\(([A-Za-z_$][\w$]*):\s*(?:string|unknown|boolean|number)\)/g, '($1)')
        .replace(/const payload: \{ version\?: string \} = \{\};/, 'const payload = {};');
}

function jsonResponse(payload, options = {}) {
    const ok = options.ok !== undefined ? options.ok : true;
    const status = options.status !== undefined ? options.status : 200;
    return {
        ok,
        status,
        json: async () => payload,
        text: async () => JSON.stringify(payload)
    };
}

function textResponse(text, options = {}) {
    const ok = options.ok !== undefined ? options.ok : true;
    const status = options.status !== undefined ? options.status : 200;
    return {
        ok,
        status,
        json: async () => JSON.parse(text),
        text: async () => text
    };
}

function createFrontendHarness() {
    const source = fs.readFileSync(APP_VUE, 'utf8');
    const script = extractScript(source);
    const intervalMatch = script.match(/const UPDATE_STATUS_POLL_INTERVAL_MS = (\d+);/);
    assert.ok(intervalMatch, 'expected App.vue to define UPDATE_STATUS_POLL_INTERVAL_MS');

    const functionNames = [
        'showUpdateFailure',
        'stopUpdateStatusPolling',
        'finishUpdateFromStatus',
        'startUpdateStatusPolling',
        'syncUpdateStatus',
        'installUpdate'
    ];
    const functionsCode = functionNames
        .map((name) => stripSimpleTypes(extractFunction(script, name)))
        .join('\n');

    const calls = [];
    const statusQueue = [];
    const timers = new Map();
    let nextTimerId = 1;
    let updateHandler = () => textResponse('Updated cloudflared.');

    const sandbox = {
        endpoint: '',
        updating: { value: false },
        updateInfo: { current_version: '', latest_version: '', update: false },
        UPDATE_STATUS_POLL_INTERVAL_MS: Number(intervalMatch[1]),
        $i18n: { global: { t: (key) => key } },
        alerts: [],
        reloads: 0,
        window: {
            location: {
                reload() {
                    sandbox.reloads += 1;
                }
            }
        },
        alert(message) {
            sandbox.alerts.push(message);
        },
        async fetch(url, init) {
            calls.push({
                url,
                method: (init && init.method) || 'GET',
                init
            });
            if (url === '/update/status') {
                if (statusQueue.length === 0) {
                    throw new Error('Unexpected /update/status request without a queued response');
                }
                const next = statusQueue.shift();
                if (next instanceof Error) {
                    throw next;
                }
                return next;
            }
            if (url === '/update') {
                return updateHandler();
            }
            throw new Error(`Unexpected fetch URL in frontend harness: ${url}`);
        },
        setTimeout(fn, ms) {
            const id = nextTimerId;
            nextTimerId += 1;
            timers.set(id, { fn, ms });
            return id;
        },
        clearTimeout(id) {
            timers.delete(id);
        },
        Error,
        JSON,
        String,
        Promise
    };

    const context = vm.createContext(sandbox);
    vm.runInContext(
        `
        let updateStatusTimer = null;
        let updateStatusPolling = false;
        let updateReloading = false;
        ${functionsCode}
        globalThis.__api = {
          syncUpdateStatus,
          startUpdateStatusPolling,
          stopUpdateStatusPolling,
          finishUpdateFromStatus,
          installUpdate,
          showUpdateFailure,
          getUpdateStatusPolling: () => updateStatusPolling,
          getUpdateReloading: () => updateReloading,
          getUpdateStatusTimer: () => updateStatusTimer
        };
        `,
        context
    );

    function takeNextTimer() {
        const first = timers.entries().next().value;
        assert.ok(first, 'expected a scheduled timer');
        const [id, entry] = first;
        timers.delete(id);
        return {
            delay: entry.ms,
            promise: entry.fn()
        };
    }

    return {
        api: sandbox.__api,
        sandbox,
        calls,
        queueStatus(value) {
            statusQueue.push(value);
        },
        setUpdateHandler(handler) {
            updateHandler = handler;
        },
        takeNextTimer,
        async runNextTimer() {
            const { delay, promise } = takeNextTimer();
            await promise;
            return delay;
        },
        timerCount() {
            return timers.size;
        },
        isPolling() {
            return sandbox.__api.getUpdateStatusPolling();
        }
    };
}

test('App.vue initializes update status before loading versions, polls status, and stops on unmount', () => {
    const source = fs.readFileSync(APP_VUE, 'utf8');
    const script = extractScript(source);
    const initBody = extractFunction(script, 'init');
    const syncBody = extractFunction(script, 'syncUpdateStatus');
    const pollBody = extractFunction(script, 'startUpdateStatusPolling');
    const finishBody = extractFunction(script, 'finishUpdateFromStatus');
    const stopBody = extractFunction(script, 'stopUpdateStatusPolling');

    assert.match(script, /import\s*\{\s*ref,\s*reactive,\s*onBeforeMount,\s*onBeforeUnmount,\s*watch\s*\}\s*from\s*['"]vue['"]/);
    assert.match(script, /onBeforeUnmount\(\(\)\s*=>\s*\{\s*stopUpdateStatusPolling\(\);\s*\}\);/);
    assert.match(script, /const UPDATE_STATUS_POLL_INTERVAL_MS = 1000;/);
    assert.match(script, /let updateStatusTimer: ReturnType<typeof setTimeout> \| null = null;/);
    assert.match(script, /let updateStatusPolling = false;/);
    assert.match(script, /let updateReloading = false;/);

    const syncCallIndex = initBody.indexOf('await syncUpdateStatus();');
    const versionFetchIndex = initBody.indexOf("fetch(endpoint + '/version')");
    const newVersionFetchIndex = initBody.indexOf("fetch(endpoint + '/new-version')");
    assert.ok(syncCallIndex >= 0, 'init() must call syncUpdateStatus()');
    assert.ok(versionFetchIndex > syncCallIndex, 'status sync must run before the /version fetch');
    assert.ok(newVersionFetchIndex > versionFetchIndex, '/new-version must be fetched after /version');
    assert.match(initBody, /const info = await \(await fetch\(endpoint \+ '\/new-version'\)\)\.json\(\);/);
    assert.match(initBody, /updateInfo\.current_version = info\.current_version;/);
    assert.match(initBody, /updateInfo\.latest_version = info\.latest_version;/);
    assert.match(initBody, /updateInfo\.update = info\.update;/);

    assert.match(syncBody, /fetch\(endpoint \+ '\/update\/status'\)/);
    assert.match(syncBody, /if \(status && status\.updating === true\)\s*\{\s*updating\.value = true;\s*startUpdateStatusPolling\(\);\s*\}/);
    assert.doesNotMatch(syncBody, /showUpdateFailure|alert\(|window\.location\.reload/);
    assert.match(syncBody, /catch \(e\)\s*\{/);

    assert.match(pollBody, /if \(updateStatusPolling\)\s*\{\s*return;\s*\}/);
    assert.match(pollBody, /updateStatusPolling = true;/);
    assert.match(pollBody, /fetch\(endpoint \+ '\/update\/status'\)/);
    assert.match(pollBody, /status && status\.updating === true/);
    assert.match(pollBody, /updating\.value = true;/);
    assert.match(pollBody, /finishUpdateFromStatus\(status \? status\.error : null\)/);
    assert.match(pollBody, /res\.status === 404/);
    assert.match(pollBody, /updateStatusTimer = setTimeout\(poll, UPDATE_STATUS_POLL_INTERVAL_MS\)/);
    assert.match(pollBody, /catch \(e\)\s*\{[\s\S]*?Ignore transient polling errors/);

    assert.match(finishBody, /stopUpdateStatusPolling\(\);/);
    assert.match(finishBody, /typeof errorMessage === 'string' \? errorMessage\.trim\(\) : ''/);
    assert.match(finishBody, /if \(message\.length > 0\)\s*\{\s*updating\.value = false;\s*showUpdateFailure\(message\);\s*return;\s*\}/);
    assert.match(finishBody, /if \(!updateReloading\)\s*\{\s*updateReloading = true;\s*window\.location\.reload\(\);\s*\}/);

    assert.match(stopBody, /updateStatusPolling = false;/);
    assert.match(stopBody, /clearTimeout\(updateStatusTimer\)/);
    assert.match(stopBody, /updateStatusTimer = null;/);
});

test('frontend status sync only activates updating and polling when /update/status reports updating:true', async (t) => {
    await t.test('idle status ignores stale error and leaves polling stopped', async () => {
        const harness = createFrontendHarness();
        harness.queueStatus(jsonResponse({ updating: false, version: '2027.1.0', error: 'stale failure' }));

        await harness.api.syncUpdateStatus();

        assert.equal(harness.calls.length, 1);
        assert.equal(harness.calls[0].url, '/update/status');
        assert.equal(harness.sandbox.updating.value, false);
        assert.equal(harness.isPolling(), false);
        assert.equal(harness.timerCount(), 0);
        assert.deepEqual(harness.sandbox.alerts, []);
        assert.equal(harness.sandbox.reloads, 0);
    });

    await t.test('updating status sets updating and schedules polling', async () => {
        const harness = createFrontendHarness();
        harness.queueStatus(jsonResponse({ updating: true, version: '2027.1.0', error: null }));

        await harness.api.syncUpdateStatus();

        assert.equal(harness.calls.length, 1);
        assert.equal(harness.calls[0].url, '/update/status');
        assert.equal(harness.sandbox.updating.value, true);
        assert.equal(harness.isPolling(), true);
        assert.equal(harness.timerCount(), 1);
        assert.deepEqual(harness.sandbox.alerts, []);
        assert.equal(harness.sandbox.reloads, 0);
    });

    await t.test('status fetch failure or non-ok response leaves idle state', async () => {
        const harness = createFrontendHarness();
        harness.queueStatus(new Error('status endpoint unavailable'));
        await harness.api.syncUpdateStatus();
        assert.equal(harness.sandbox.updating.value, false);
        assert.equal(harness.isPolling(), false);
        assert.equal(harness.timerCount(), 0);
        assert.deepEqual(harness.sandbox.alerts, []);

        harness.queueStatus(jsonResponse({}, { ok: false, status: 500 }));
        await harness.api.syncUpdateStatus();
        assert.equal(harness.sandbox.updating.value, false);
        assert.equal(harness.isPolling(), false);
        assert.equal(harness.timerCount(), 0);
        assert.deepEqual(harness.sandbox.alerts, []);
    });
});

test('frontend status polling stays updating while active, reloads once on completion, and handles failure', async (t) => {
    await t.test('continues while updating and reloads once when complete', async () => {
        const harness = createFrontendHarness();
        harness.api.startUpdateStatusPolling();
        harness.api.startUpdateStatusPolling();
        assert.equal(harness.timerCount(), 1, 'starting polling twice must not schedule duplicate timers');
        assert.equal(harness.isPolling(), true);

        harness.queueStatus(jsonResponse({ updating: true, version: '2027.1.0', error: null }));
        const delay = await harness.runNextTimer();
        assert.equal(delay, 1000);
        assert.equal(harness.sandbox.updating.value, true);
        assert.equal(harness.isPolling(), true);
        assert.equal(harness.timerCount(), 1);
        assert.equal(harness.sandbox.reloads, 0);
        assert.deepEqual(harness.sandbox.alerts, []);

        harness.queueStatus(jsonResponse({ updating: false, version: '2027.1.0', error: null }));
        await harness.runNextTimer();
        assert.equal(harness.isPolling(), false);
        assert.equal(harness.timerCount(), 0);
        assert.equal(harness.sandbox.reloads, 1);
        assert.equal(harness.sandbox.updating.value, true, 'button remains disabled until the reload completes');
        assert.deepEqual(harness.sandbox.alerts, []);
        assert.ok(harness.calls.length >= 2);
        assert.equal(harness.calls.every((call) => call.url === '/update/status'), true);

        harness.api.finishUpdateFromStatus(null);
        harness.api.finishUpdateFromStatus(null);
        assert.equal(harness.sandbox.reloads, 1, 'reload must be guarded to a single call');
        assert.equal(harness.timerCount(), 0);
    });

    await t.test('non-empty error clears updating, stops polling, and shows failure', async () => {
        const harness = createFrontendHarness();
        harness.sandbox.updating.value = true;
        harness.api.startUpdateStatusPolling();
        harness.queueStatus(jsonResponse({ updating: false, version: '2027.1.0', error: 'simulated rename failure' }));

        await harness.runNextTimer();

        assert.equal(harness.sandbox.updating.value, false);
        assert.equal(harness.isPolling(), false);
        assert.equal(harness.timerCount(), 0);
        assert.equal(harness.sandbox.reloads, 0);
        assert.deepEqual(harness.sandbox.alerts, ['Failed to update cloudflared. simulated rename failure']);

        harness.api.showUpdateFailure('Failed to update cloudflared: already prefixed');
        assert.equal(
            harness.sandbox.alerts[harness.sandbox.alerts.length - 1],
            'Failed to update cloudflared: already prefixed'
        );
    });

    await t.test('transient fetch errors and non-ok status responses keep polling', async () => {
        const harness = createFrontendHarness();
        harness.sandbox.updating.value = true;
        harness.api.startUpdateStatusPolling();

        harness.queueStatus(new Error('temporary network failure'));
        await harness.runNextTimer();
        assert.equal(harness.sandbox.updating.value, true);
        assert.equal(harness.isPolling(), true);
        assert.equal(harness.timerCount(), 1);
        assert.deepEqual(harness.sandbox.alerts, []);
        assert.equal(harness.sandbox.reloads, 0);

        harness.queueStatus(jsonResponse({}, { ok: false, status: 500 }));
        await harness.runNextTimer();
        assert.equal(harness.sandbox.updating.value, true);
        assert.equal(harness.isPolling(), true);
        assert.equal(harness.timerCount(), 1);
        assert.deepEqual(harness.sandbox.alerts, []);

        harness.queueStatus(jsonResponse({ updating: true, version: '2027.1.0', error: null }));
        await harness.runNextTimer();
        assert.equal(harness.sandbox.updating.value, true);
        assert.equal(harness.isPolling(), true);
        assert.equal(harness.timerCount(), 1);

        harness.queueStatus(jsonResponse({}, { ok: false, status: 404 }));
        await harness.runNextTimer();
        assert.equal(harness.isPolling(), false);
        assert.equal(harness.timerCount(), 0);
        assert.equal(harness.sandbox.reloads, 0);
        assert.deepEqual(harness.sandbox.alerts, []);
    });

    await t.test('stopUpdateStatusPolling cancels timers and an in-flight poll does not reschedule', async () => {
        const harness = createFrontendHarness();
        harness.sandbox.updating.value = true;
        harness.api.startUpdateStatusPolling();
        assert.equal(harness.timerCount(), 1);

        let resolveStatus;
        const deferred = new Promise((resolve) => {
            resolveStatus = resolve;
        });
        harness.queueStatus(deferred);

        const { promise } = harness.takeNextTimer();
        assert.equal(harness.timerCount(), 0);
        harness.api.stopUpdateStatusPolling();
        assert.equal(harness.isPolling(), false);

        resolveStatus(jsonResponse({ updating: true, version: '2027.1.0', error: null }));
        await promise;

        assert.equal(harness.isPolling(), false);
        assert.equal(harness.timerCount(), 0);
        assert.equal(harness.sandbox.reloads, 0);
        assert.deepEqual(harness.sandbox.alerts, []);
    });
});

test('frontend installUpdate posts the version payload, reloads on success, and resets handling on failure', async (t) => {
    await t.test('success with latest_version reloads and ignores duplicate clicks', async () => {
        const harness = createFrontendHarness();
        harness.sandbox.updateInfo.latest_version = '2027.1.0';
        harness.setUpdateHandler(() => textResponse('Updated cloudflared to 2027.1.0.'));

        await harness.api.installUpdate();

        assert.equal(harness.calls.length, 1);
        assert.equal(harness.calls[0].url, '/update');
        assert.equal(harness.calls[0].method, 'POST');
        assert.equal(harness.calls[0].init.headers['Content-Type'], 'application/json');
        assert.deepEqual(JSON.parse(harness.calls[0].init.body), { version: '2027.1.0' });
        assert.equal(harness.sandbox.updating.value, true);
        assert.equal(harness.sandbox.reloads, 1);
        assert.deepEqual(harness.sandbox.alerts, []);

        // The button remains disabled while the page reloads.
        await harness.api.installUpdate();
        assert.equal(harness.calls.length, 1);
    });

    await t.test('success without latest_version sends {}', async () => {
        const harness = createFrontendHarness();
        harness.sandbox.updateInfo.latest_version = '   ';
        harness.setUpdateHandler(() => textResponse('Updated cloudflared to 2027.1.0.'));

        await harness.api.installUpdate();

        assert.equal(harness.calls.length, 1);
        assert.equal(harness.calls[0].url, '/update');
        assert.deepEqual(JSON.parse(harness.calls[0].init.body), {});
        assert.equal(harness.sandbox.reloads, 1);
        assert.equal(harness.sandbox.updating.value, true);
    });

    await t.test('non-ok /update resets updating and shows failure', async () => {
        const harness = createFrontendHarness();
        harness.sandbox.updateInfo.latest_version = '2027.1.0';
        harness.setUpdateHandler(() => textResponse(
            'Failed to update cloudflared: simulated rename failure',
            { ok: false, status: 500 }
        ));

        await harness.api.installUpdate();

        assert.equal(harness.sandbox.updating.value, false);
        assert.equal(harness.sandbox.reloads, 0);
        assert.equal(harness.isPolling(), false);
        assert.equal(harness.timerCount(), 0);
        assert.deepEqual(harness.sandbox.alerts, ['Failed to update cloudflared: simulated rename failure']);
    });

    await t.test('network rejection resets updating and shows prefixed failure', async () => {
        const harness = createFrontendHarness();
        harness.sandbox.updateInfo.latest_version = '2027.1.0';
        harness.setUpdateHandler(() => {
            throw new Error('simulated network failure');
        });

        await harness.api.installUpdate();

        assert.equal(harness.sandbox.updating.value, false);
        assert.equal(harness.sandbox.reloads, 0);
        assert.equal(harness.isPolling(), false);
        assert.equal(harness.timerCount(), 0);
        assert.deepEqual(harness.sandbox.alerts, ['Failed to update cloudflared. simulated network failure']);
    });
});
