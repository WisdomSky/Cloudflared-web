'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const FRONTEND_SRC = path.resolve(__dirname, '../../frontend/src');
const APP_VUE = path.join(FRONTEND_SRC, 'App.vue');
const LOCALES_DIR = path.join(FRONTEND_SRC, 'locales');

const LOCALES = [
    'bg.ts',
    'de.ts',
    'en.ts',
    'fr.ts',
    'id.ts',
    'ja.ts',
    'pt-BR.ts',
    'ru.ts',
    'tr.ts',
    'zh-CN.ts'
];

const ADD_ROUTE_MARKER = 'tunnels/${tunnelId}/routes';
const NEW_TUNNEL_MARKER = 'tunnels/create';

function readAppVue() {
    return fs.readFileSync(APP_VUE, 'utf8');
}

function readActiveTemplate() {
    return readAppVue().replace(/<!--[\s\S]*?-->/g, '');
}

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

function stripFunctionTypes(code) {
    return code
        .replace(/\)\s*:\s*(?:string|number|boolean|unknown|any|void)\s*\{/, ') {')
        .replace(/([A-Za-z_$][\w$]*)\s*:\s*(?:string|number|boolean|unknown|any)\b/g, '$1');
}

function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findTagEnd(source, startIndex) {
    let quote = null;
    for (let index = startIndex; index < source.length; index += 1) {
        const ch = source[index];
        if (quote) {
            if (ch === quote) {
                quote = null;
            }
        } else if (ch === '"' || ch === "'") {
            quote = ch;
        } else if (ch === '>') {
            return index;
        }
    }
    return -1;
}

function extractFirstTag(source, name) {
    const re = new RegExp(`<${name}(?=[\\s>])`);
    const match = re.exec(source);
    assert.ok(match, `expected a <${name}> tag`);
    const end = findTagEnd(source, match.index + match[0].length);
    assert.ok(end > match.index, `expected a complete <${name}> tag`);
    return source.slice(match.index, end + 1);
}

function extractHoverCardBlock(active, marker) {
    const markerIndex = active.indexOf(marker);
    assert.ok(markerIndex >= 0, `expected template to contain ${marker}`);

    const openRe = /<HoverCard(?=[\s>])/g;
    let match;
    let openIndex = -1;
    while ((match = openRe.exec(active)) !== null) {
        if (match.index >= markerIndex) {
            break;
        }
        openIndex = match.index;
    }
    assert.ok(openIndex >= 0, `expected ${marker} to be inside a <HoverCard>`);

    const openEnd = findTagEnd(active, openIndex + '<HoverCard'.length);
    assert.ok(openEnd > openIndex, 'expected a complete <HoverCard ...> opening tag');
    const closeIndex = active.indexOf('</HoverCard>', markerIndex);
    assert.ok(closeIndex > openEnd, 'expected a matching </HoverCard>');

    return {
        openTag: active.slice(openIndex, openEnd + 1),
        block: active.slice(openIndex, closeIndex + '</HoverCard>'.length)
    };
}

function getVIfExpression(openTag, label) {
    const match = openTag.match(/\bv-if="([^"]*)"/);
    assert.ok(match, `expected ${label} HoverCard to have a v-if condition`);
    return match[1].replace(/\s+/g, ' ').trim();
}

function evaluateCondition(condition, context) {
    return Boolean(vm.runInNewContext(`(${condition})`, context));
}

function decodeBase64(value) {
    if (typeof globalThis.atob === 'function') {
        return globalThis.atob(value);
    }
    return Buffer.from(value, 'base64').toString('binary');
}

function base64Json(payload) {
    return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

function loadExtractTunnelId() {
    const script = extractScript(readAppVue());
    const functionCode = stripFunctionTypes(extractFunction(script, 'extractTunnelId'));

    const sandbox = {
        atob: decodeBase64,
        JSON
    };
    const context = vm.createContext(sandbox);
    vm.runInContext(
        `${functionCode}\n;globalThis.__extractTunnelId = extractTunnelId;`,
        context
    );
    assert.equal(typeof sandbox.__extractTunnelId, 'function');
    return sandbox.__extractTunnelId;
}

function createSaveHarness(response = { status: 200, ok: true }) {
    const script = extractScript(readAppVue());
    const functionsCode = ['extractTunnelId', 'save']
        .map((name) => stripFunctionTypes(extractFunction(script, name)))
        .join('\n');

    const calls = [];
    const sandbox = {
        endpoint: '',
        token: { value: '' },
        savedToken: { value: 'unchanged' },
        tunnelId: { value: 'unchanged' },
        changed: { value: true },
        empty: { value: true },
        atob: decodeBase64,
        JSON,
        Promise,
        Error,
        async fetch(url, init) {
            calls.push({
                url,
                method: init && init.method,
                headers: init && init.headers,
                body: init && init.body
            });
            return response;
        }
    };
    const context = vm.createContext(sandbox);
    vm.runInContext(
        `${functionsCode}\n;globalThis.__api = { save, extractTunnelId };`,
        context
    );

    return {
        api: sandbox.__api,
        sandbox,
        calls
    };
}

test('App.vue header shows the Add Route HoverCard only for a saved token with a tunnel id while the tunnel is running and links to the tunnel routes page', () => {
    const active = readActiveTemplate();
    const { openTag, block } = extractHoverCardBlock(active, ADD_ROUTE_MARKER);

    const condition = getVIfExpression(openTag, 'Add Route');
    assert.match(condition, /\bsavedToken\.length\s*>\s*0\b/, 'Add Route must require a non-empty saved token');
    assert.match(condition, /\btunnelId\.length\s*>\s*0\b/, 'Add Route must require a non-empty tunnel id');
    assert.match(condition, /\bconfig\.start\b/, 'Add Route must require the tunnel running state (config.start)');
    assert.match(condition, /&&/, 'Add Route must require savedToken, tunnelId, and config.start');
    assert.doesNotMatch(condition, /(?<![A-Za-z])token\b/, 'Add Route visibility must not use the unsaved token ref');

    const anchorTag = extractFirstTag(block, 'Button');
    assert.match(anchorTag, /\bas="a"/, 'Add Route button must render as an anchor');
    assert.match(anchorTag, /\btarget="_blank"/, 'Add Route anchor must open in a new tab');

    const hrefMatch = anchorTag.match(/\s:href="([^"]*)"/);
    assert.ok(hrefMatch, 'Add Route anchor must bind its href');
    assert.equal(
        hrefMatch[1],
        '`https://dash.cloudflare.com/?to=/:account/tunnels/${tunnelId}/routes`',
        'Add Route href must be the Cloudflare tunnel routes URL built from tunnelId'
    );

    assert.match(block, /\+\s*\{\{\s*\$t\('Add Route'\)\s*\}\}/, 'Add Route label must use the Add Route i18n key');
    assert.match(
        block,
        /\{\{\s*\$t\('Add new route for this tunnel'\)\s*\}\}/,
        'Add Route hover content must use the Add new route for this tunnel i18n key'
    );
});

test('App.vue shows the New Tunnel HoverCard when there is no saved token or the editable token input is empty and preserves its original link', () => {
    const active = readActiveTemplate();
    const { openTag, block } = extractHoverCardBlock(active, NEW_TUNNEL_MARKER);

    const condition = getVIfExpression(openTag, 'New Tunnel');
    assert.match(
        condition,
        /\bsavedToken\.length\s*===\s*0\b/,
        `New Tunnel must show when there is no saved token, got: ${condition}`
    );
    assert.match(
        condition,
        /\btoken\.trim\(\)\.length\s*===\s*0\b/,
        `New Tunnel must show when the editable token input is empty or whitespace-only, got: ${condition}`
    );
    assert.match(
        condition,
        /\|\|/,
        `New Tunnel must show when there is no saved token OR the token input is empty, got: ${condition}`
    );

    const anchorTag = extractFirstTag(block, 'Button');
    assert.match(anchorTag, /\bas="a"/, 'New Tunnel button must render as an anchor');
    assert.match(anchorTag, /\btarget="_blank"/, 'New Tunnel anchor must open in a new tab');

    const hrefMatch = anchorTag.match(/\shref="([^"]*)"/);
    assert.ok(hrefMatch, 'New Tunnel anchor must keep its static href');
    assert.equal(
        hrefMatch[1],
        'https://dash.cloudflare.com/?to=/:account/tunnels/create',
        'New Tunnel href must remain unchanged'
    );

    assert.match(block, /\+\s*\{\{\s*\$t\('New Tunnel'\)\s*\}\}/, 'New Tunnel label must remain unchanged');
    assert.match(
        block,
        /\{\{\s*\$t\('Create a Cloudflare Tunnel'\)\s*\}\}/,
        'New Tunnel hover content must remain unchanged'
    );
});

test('Add Route visibility requires config.start and ignores the editable token input while New Tunnel hides only with a saved token and non-empty input', () => {
    const active = readActiveTemplate();
    const add = extractHoverCardBlock(active, ADD_ROUTE_MARKER);
    const create = extractHoverCardBlock(active, NEW_TUNNEL_MARKER);

    const addCondition = getVIfExpression(add.openTag, 'Add Route');
    const newCondition = getVIfExpression(create.openTag, 'New Tunnel');

    const cases = [
        {
            label: 'saved token and tunnel id with running tunnel and non-empty input token',
            context: { savedToken: 'saved-token', token: 'input-token', tunnelId: 'tunnel-id', config: { start: true } },
            addVisible: true,
            newVisible: false
        },
        {
            label: 'saved token and tunnel id with running tunnel and empty input token',
            context: { savedToken: 'saved-token', token: '', tunnelId: 'tunnel-id', config: { start: true } },
            addVisible: true,
            newVisible: true
        },
        {
            label: 'saved token and tunnel id with stopped tunnel',
            context: { savedToken: 'saved-token', token: 'input-token', tunnelId: 'tunnel-id', config: { start: false } },
            addVisible: false,
            newVisible: false
        },
        {
            label: 'saved token with running tunnel but missing tunnel id',
            context: { savedToken: 'saved-token', token: 'input-token', tunnelId: '', config: { start: true } },
            addVisible: false,
            newVisible: false
        },
        {
            label: 'missing saved token with running tunnel',
            context: { savedToken: '', token: '', tunnelId: 'tunnel-id', config: { start: true } },
            addVisible: false,
            newVisible: true
        },
        {
            label: 'no saved token and stopped tunnel',
            context: { savedToken: '', token: '', tunnelId: '', config: { start: false } },
            addVisible: false,
            newVisible: true
        }
    ];

    for (const { label, context, addVisible, newVisible } of cases) {
        assert.equal(
            evaluateCondition(addCondition, context),
            addVisible,
            `Add Route visibility for ${label} must be ${addVisible} (condition: ${addCondition})`
        );
        assert.equal(
            evaluateCondition(newCondition, context),
            newVisible,
            `New Tunnel visibility for ${label} must be ${newVisible} (condition: ${newCondition})`
        );
    }
});

test('New Tunnel visibility follows the saved token and editable token truth table hiding only when a saved token exists and input has non-whitespace text', () => {
    const active = readActiveTemplate();
    const add = extractHoverCardBlock(active, ADD_ROUTE_MARKER);
    const create = extractHoverCardBlock(active, NEW_TUNNEL_MARKER);

    const addCondition = getVIfExpression(add.openTag, 'Add Route');
    const newCondition = getVIfExpression(create.openTag, 'New Tunnel');

    const savedTokenCases = [
        ['no saved token', ''],
        ['saved token present', 'saved-token']
    ];
    const inputTokenCases = [
        ['empty input', ''],
        ['whitespace-only input', '   \t\n'],
        ['non-empty input', 'input-token']
    ];

    for (const [savedLabel, savedToken] of savedTokenCases) {
        for (const [inputLabel, token] of inputTokenCases) {
            const context = {
                savedToken,
                token,
                tunnelId: 'tunnel-id',
                config: { start: true }
            };
            const expectedNewVisible = savedToken.length === 0 || token.trim().length === 0;
            assert.equal(
                evaluateCondition(newCondition, context),
                expectedNewVisible,
                `New Tunnel with ${savedLabel} and ${inputLabel} must be ${expectedNewVisible ? 'visible' : 'hidden'} (condition: ${newCondition})`
            );

            const expectedAddVisible = savedToken.length > 0;
            assert.equal(
                evaluateCondition(addCondition, context),
                expectedAddVisible,
                `Add Route with ${savedLabel} and ${inputLabel} must be ${expectedAddVisible ? 'visible' : 'hidden'} and must not depend on the editable token input (condition: ${addCondition})`
            );
        }
    }
});

test('App.vue header Add Route ignores the editable token ref while New Tunnel depends on it', () => {
    const active = readActiveTemplate();
    const add = extractHoverCardBlock(active, ADD_ROUTE_MARKER);
    const create = extractHoverCardBlock(active, NEW_TUNNEL_MARKER);

    const addCondition = getVIfExpression(add.openTag, 'Add Route');
    assert.doesNotMatch(
        addCondition,
        /(?<![A-Za-z])token\b/,
        `Add Route visibility must depend only on savedToken, not the editable token ref (condition: ${addCondition})`
    );
    assert.doesNotMatch(
        addCondition,
        /token\.trim\(\)/,
        `Add Route visibility must not use the editable token input (condition: ${addCondition})`
    );

    const newCondition = getVIfExpression(create.openTag, 'New Tunnel');
    assert.match(
        newCondition,
        /\btoken\.trim\(\)\.length\s*===\s*0\b/,
        `New Tunnel visibility must use the editable token input so clearing it reveals New Tunnel (condition: ${newCondition})`
    );
});

test('extractTunnelId decodes standard base64, base64url, unpadded, and whitespace-wrapped tokens', () => {
    const extractTunnelId = loadExtractTunnelId();
    const tunnel = '6ff42ae2-765d-4adf-8112-31c55c1551ef';

    const standardPayload = { a: 'acc', t: tunnel, s: 'sec' };
    const standard = base64Json(standardPayload);
    assert.equal(extractTunnelId(standard), tunnel, 'standard padded base64');

    const samplePayload = {
        a: 'MzQ1Njc4OTBhYmNkZWZnaGlqa2xtbm9wcXJzdHV2d3h5ejAx',
        t: '6ff42ae2-765d-4adf-8112-31c55c1551ef',
        s: 'c2VjcmV0LXR1bm5lbC1zZWNyZXQ='
    };
    const realisticToken = 'eyJhIjoiTXpRMU5qYzRPVEJoWW1Oa1pXWm5hR2xxYTJ4dGJtOXdjWEp6ZEhWMmQzaDVlakF4IiwidCI6IjZmZjQyYWUyLTc2NWQtNGFkZi04MTEyLTMxYzU1YzE1NTFlZiIsInMiOiJjMlZqY21WMExYUjFibTVsYkMxelpXTnlaWFE9In0=';
    assert.equal(
        Buffer.from(realisticToken, 'base64').toString('utf8'),
        JSON.stringify(samplePayload),
        'realistic token fixture must match its payload'
    );
    assert.equal(extractTunnelId(realisticToken), samplePayload.t, 'realistic Cloudflare token');

    const urlSafePayload = { a: '??>>??', t: tunnel, s: '???' };
    const standardWithSymbols = base64Json(urlSafePayload);
    const urlSafe = Buffer.from(JSON.stringify(urlSafePayload), 'utf8').toString('base64url');
    assert.match(standardWithSymbols, /[+/]/, 'fixture must produce + or / in standard base64');
    assert.match(urlSafe, /[-_]/, 'fixture must produce - or _ in base64url');
    assert.equal(extractTunnelId(urlSafe), tunnel, 'base64url token');
    assert.equal(extractTunnelId(standardWithSymbols), tunnel, 'standard base64 containing + and /');

    const unpadded = standard.replace(/=+$/, '');
    assert.ok(standard.endsWith('='), 'fixture must be padded to test unpadded input');
    assert.equal(extractTunnelId(unpadded), tunnel, 'unpadded base64 token');

    assert.equal(extractTunnelId(`  \n\t${standard} \r\n`), tunnel, 'whitespace around token');
    assert.equal(extractTunnelId(`\t${urlSafe}\n`), tunnel, 'whitespace around base64url token');
});

test('extractTunnelId returns empty string for malformed, non-JSON, and schema-invalid tokens without throwing', () => {
    const extractTunnelId = loadExtractTunnelId();
    const cases = [
        ['malformed characters', '!!!not-base64!!!'],
        ['percent garbage', '%%%%'],
        ['impossible base64 length', 'abcde'],
        ['valid base64 of non-JSON', Buffer.from('hello world', 'utf8').toString('base64')],
        ['valid base64 of a JSON string', Buffer.from('"just a string"', 'utf8').toString('base64')],
        ['valid base64 of JSON null', Buffer.from('null', 'utf8').toString('base64')],
        ['valid base64 of a JSON array', Buffer.from('[1,2,3]', 'utf8').toString('base64')],
        ['JSON without t', base64Json({ a: 'acc', s: 'sec' })],
        ['empty object', base64Json({})],
        ['non-string t (number)', base64Json({ a: 'acc', t: 123456, s: 'sec' })],
        ['non-string t (null)', base64Json({ a: 'acc', t: null, s: 'sec' })],
        ['non-string t (boolean)', base64Json({ a: 'acc', t: true, s: 'sec' })],
        ['non-string t (object)', base64Json({ a: 'acc', t: { id: 'abc' }, s: 'sec' })],
        ['non-string t (array)', base64Json({ a: 'acc', t: ['abc'], s: 'sec' })],
        ['empty t', base64Json({ a: 'acc', t: '', s: 'sec' })]
    ];

    for (const [label, input] of cases) {
        assert.doesNotThrow(() => extractTunnelId(input), `${label} must not throw`);
        assert.equal(extractTunnelId(input), '', `${label} must return empty string`);
    }
});

test('extractTunnelId returns empty string for empty, whitespace, and non-string inputs without throwing', () => {
    const extractTunnelId = loadExtractTunnelId();
    const cases = [
        ['empty string', ''],
        ['spaces', '   '],
        ['mixed whitespace', '\n\t \r'],
        ['null', null],
        ['undefined', undefined],
        ['number', 12345],
        ['object', { t: '6ff42ae2-765d-4adf-8112-31c55c1551ef' }],
        ['array', ['6ff42ae2-765d-4adf-8112-31c55c1551ef']],
        ['boolean', true]
    ];

    for (const [label, input] of cases) {
        assert.doesNotThrow(() => extractTunnelId(input), `${label} must not throw`);
        assert.equal(extractTunnelId(input), '', `${label} must return empty string`);
    }
});

test('extractTunnelId rejects tunnel ids that would be unsafe in the routes URL', () => {
    const extractTunnelId = loadExtractTunnelId();
    const cases = [
        '6ff42ae2-765d-4adf-8112-31c55c1551ef/../other',
        '6ff42ae2-765d-4adf-8112-31c55c1551ef?x=1',
        '6ff42ae2-765d-4adf-8112-31c55c1551ef#frag',
        'tunnel id with spaces',
        'tunnel<script>',
        'tunnel\nid'
    ];

    for (const tunnelId of cases) {
        assert.doesNotThrow(() => extractTunnelId(base64Json({ a: 'acc', t: tunnelId, s: 'sec' })));
        assert.equal(extractTunnelId(base64Json({ a: 'acc', t: tunnelId, s: 'sec' })), '', `unsafe id must be rejected: ${JSON.stringify(tunnelId)}`);
    }

    assert.equal(
        extractTunnelId(base64Json({ a: 'acc', t: 'Tunnel_id-01', s: 'sec' })),
        'Tunnel_id-01',
        'allowed tunnel id characters must be preserved exactly'
    );
});

test('App.vue declares savedToken and tunnelId refs and derives them during init() with a non-string guard', () => {
    const script = extractScript(readAppVue());

    assert.match(script, /const\s+savedToken\s*=\s*ref(?:<[^>]+>)?\(\s*['"]['"]\s*\)/);
    assert.match(script, /const\s+tunnelId\s*=\s*ref(?:<[^>]+>)?\(\s*['"]['"]\s*\)/);

    const initBody = extractFunction(script, 'init');
    const guardMatch = initBody.match(
        /const\s+([A-Za-z_$][\w$]*)\s*=\s*typeof\s+json\.token\s*===\s*['"]string['"]\s*\?\s*json\.token\s*:\s*['"]['"]/
    );
    assert.ok(guardMatch, 'init() must guard json.token as a string before deriving savedToken');
    const initialTokenVar = guardMatch[1];

    const configFetchIndex = initBody.indexOf("'/config'");
    assert.ok(configFetchIndex >= 0, 'init() must fetch /config');
    assert.ok(guardMatch.index > configFetchIndex, 'savedToken guard must run after /config is loaded');

    const savedAssignmentRe = new RegExp(`savedToken\\.value\\s*=\\s*${escapeRegExp(initialTokenVar)}\\.trim\\(\\)\\s*;?`);
    const savedAssignment = savedAssignmentRe.exec(initBody);
    assert.ok(savedAssignment, `init() must assign savedToken.value from ${initialTokenVar}.trim()`);
    assert.ok(savedAssignment.index > guardMatch.index, 'savedToken must be assigned after the non-string guard');

    const tunnelAssignmentRe = new RegExp(
        `tunnelId\\.value\\s*=\\s*extractTunnelId\\(\\s*(?:savedToken\\.value|${escapeRegExp(initialTokenVar)}\\.trim\\(\\))\\s*\\)\\s*;?`
    );
    assert.match(initBody, tunnelAssignmentRe, 'init() must derive tunnelId from the saved token');
});

test('App.vue tracks the tunnel running state via reactive config.start loaded during init()', () => {
    const script = extractScript(readAppVue());

    assert.match(
        script,
        /const\s+config\s*=\s*reactive(?:<[^>]*>)?\(\s*\{[\s\S]*?\bstart\s*:\s*false/,
        'config must declare a reactive start flag defaulting to false'
    );

    const initBody = extractFunction(script, 'init');
    const configFetchIndex = initBody.indexOf("'/config'");
    assert.ok(configFetchIndex >= 0, 'init() must fetch /config');

    const startAssignment = /config\.start\s*=\s*json\.start\s*;?/.exec(initBody);
    assert.ok(startAssignment, 'init() must assign config.start from json.start');
    assert.ok(
        startAssignment.index > configFetchIndex,
        'config.start must be updated after /config is loaded'
    );
});

test('App.vue save() updates savedToken and tunnelId from the trimmed token after POST /token', () => {
    const script = extractScript(readAppVue());
    const saveBody = extractFunction(script, 'save');

    const tokenFetchMatch = /fetch\(\s*endpoint\s*\+\s*['"]\/token['"]/.exec(saveBody);
    assert.ok(tokenFetchMatch, 'save() must POST to /token');
    assert.match(
        saveBody.slice(tokenFetchMatch.index, tokenFetchMatch.index + 300),
        /method:\s*['"]POST['"]/,
        'save() must use POST for /token'
    );

    const trimMatch = saveBody.match(/const\s+([A-Za-z_$][\w$]*)\s*=\s*token\.value\.trim\(\)\s*;?/);
    assert.ok(trimMatch, 'save() must trim token.value into a local variable');
    const trimmedVar = trimMatch[1];

    const savedAssignmentRe = new RegExp(`savedToken\\.value\\s*=\\s*${escapeRegExp(trimmedVar)}\\s*;?`);
    const tunnelAssignmentRe = new RegExp(
        `tunnelId\\.value\\s*=\\s*extractTunnelId\\(\\s*${escapeRegExp(trimmedVar)}\\s*\\)\\s*;?`
    );

    const savedAssignment = savedAssignmentRe.exec(saveBody);
    const tunnelAssignment = tunnelAssignmentRe.exec(saveBody);
    assert.ok(savedAssignment, 'save() must assign savedToken.value from the trimmed token');
    assert.ok(tunnelAssignment, 'save() must derive tunnelId from the trimmed token');
    assert.ok(savedAssignment.index > tokenFetchMatch.index, 'savedToken must be updated after POST /token');
    assert.ok(tunnelAssignment.index > tokenFetchMatch.index, 'tunnelId must be updated after POST /token');
    assert.ok(savedAssignment.index < tunnelAssignment.index, 'savedToken must be updated before tunnelId is derived from it');
});

test('save() runtime updates savedToken and tunnelId from trimmed tokens and clears them for empty input', async () => {
    const harness = createSaveHarness();
    const tunnel = '6ff42ae2-765d-4adf-8112-31c55c1551ef';
    const token = base64Json({ a: 'acc', t: tunnel, s: 'sec' });

    harness.sandbox.token.value = `  ${token}  `;
    await harness.api.save();

    assert.equal(harness.calls.length, 1);
    assert.equal(harness.calls[0].url, '/token');
    assert.equal(harness.calls[0].method, 'POST');
    assert.equal(JSON.parse(harness.calls[0].body).token, `  ${token}  `);
    assert.equal(harness.sandbox.savedToken.value, token);
    assert.equal(harness.sandbox.tunnelId.value, tunnel);
    assert.equal(harness.sandbox.empty.value, false);
    assert.equal(harness.sandbox.changed.value, false);

    harness.sandbox.token.value = '   ';
    await harness.api.save();

    assert.equal(harness.sandbox.savedToken.value, '');
    assert.equal(harness.sandbox.tunnelId.value, '');
    assert.equal(harness.sandbox.empty.value, true);

    harness.sandbox.token.value = 'not-a-valid-token';
    await harness.api.save();

    assert.equal(harness.sandbox.savedToken.value, 'not-a-valid-token');
    assert.equal(harness.sandbox.tunnelId.value, '');
    assert.equal(harness.sandbox.empty.value, false);
});

test('all 10 locales define the Add Route keys with non-empty translations and en.ts has the exact English copy', () => {
    const files = fs.readdirSync(LOCALES_DIR).filter((name) => name.endsWith('.ts')).sort();
    assert.deepEqual(files, [...LOCALES].sort(), 'expected exactly the 10 supported locale files');

    for (const file of LOCALES) {
        const source = fs.readFileSync(path.join(LOCALES_DIR, file), 'utf8');
        assert.match(
            source,
            /['"]Add Route['"]\s*:\s*['"](?:\\.|[^'"\\])+['"]/,
            `${file} missing Add Route`
        );
        assert.match(
            source,
            /['"]Add new route for this tunnel['"]\s*:\s*['"](?:\\.|[^'"\\])+['"]/,
            `${file} missing Add new route for this tunnel`
        );
    }

    const en = fs.readFileSync(path.join(LOCALES_DIR, 'en.ts'), 'utf8');
    assert.match(en, /['"]Add Route['"]\s*:\s*['"]Add Route['"]/);
    assert.match(en, /['"]Add new route for this tunnel['"]\s*:\s*['"]Add new route for this tunnel['"]/);
});
