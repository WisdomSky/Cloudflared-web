'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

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

function readActiveTemplate() {
    const source = fs.readFileSync(APP_VUE, 'utf8');
    return source.replace(/<!--[\s\S]*?-->/g, '');
}

test('App.vue imports Dialog components and renders the start error dialog', () => {
    const source = fs.readFileSync(APP_VUE, 'utf8');
    const active = readActiveTemplate();

    const dialogImport = active.match(/import\s*\{([^}]*)\}\s*from\s*['"]@\/components\/ui\/dialog['"]/s);
    assert.ok(dialogImport, 'expected named import from @/components/ui/dialog');
    const imported = dialogImport[1].split(',').map((name) => name.trim()).filter(Boolean);
    for (const name of ['Dialog', 'DialogContent', 'DialogDescription', 'DialogFooter', 'DialogHeader', 'DialogTitle', 'DialogClose']) {
        assert.ok(imported.includes(name), `expected ${name} to be imported from @/components/ui/dialog`);
    }

    assert.match(active, /<Dialog\s+:open="errorDialog\.open"\s+@update:open="onErrorDialogOpenChange"\s*>/);
    assert.match(active, /<DialogTitle>\s*\{\{\s*\$t\('Failed to start Cloudflared'\)\s*\}\}\s*<\/DialogTitle>/);
    assert.match(active, /<DialogDescription>\s*\{\{\s*\$t\('Cloudflared failed to start with the following error:'\)\s*\}\}\s*<\/DialogDescription>/);

    const messageBlock = active.match(/<pre[^>]*class="[^"]*\bstart-error-message\b[^"]*"[^>]*>([\s\S]*?)<\/pre>/);
    assert.ok(messageBlock, 'expected <pre class="start-error-message"> block showing errorDialog.message');
    assert.match(messageBlock[1], /\{\{\s*errorDialog\.message\s*\}\}/);

    const closeBlock = active.match(/<DialogClose[^>]*\bas-child\b[^>]*>([\s\S]*?)<\/DialogClose>/);
    assert.ok(closeBlock, 'expected Close button wrapped in <DialogClose as-child>');
    assert.match(closeBlock[1], /<Button[^>]*>\s*\{\{\s*\$t\('Close'\)\s*\}\}\s*<\/Button>/);

    assert.match(source, /function onErrorDialogOpenChange\(\s*open\s*:\s*boolean\s*\)\s*\{\s*errorDialog\.open\s*=\s*open;?\s*\}/);
    assert.match(source, /const starting = ref<boolean>\(false\)/);
    assert.match(source, /const errorDialog = reactive[\s\S]*?open:\s*false[\s\S]*?message:\s*''/);
});

test('App.vue start() verifies with the backend, does not optimistically toggle config.start, and shows the error dialog on failure', () => {
    const source = fs.readFileSync(APP_VUE, 'utf8');
    const active = readActiveTemplate();

    const startButton = active.match(/<Button[^>]*@click\.prevent="start"[^>]*>([\s\S]*?)<\/Button>/);
    assert.ok(startButton, 'start button not found');
    assert.match(startButton[0], /:disabled="starting"/, 'start button must be disabled while starting');

    const startIndex = source.indexOf('async function start()');
    const saveIndex = source.indexOf('async function save()', startIndex);
    assert.ok(startIndex >= 0, 'async function start() not found');
    assert.ok(saveIndex > startIndex, 'async function save() boundary not found');
    const startBody = source.slice(startIndex, saveIndex);

    assert.match(startBody, /if \(starting\.value\)\s*\{\s*return;\s*\}/);
    assert.match(startBody, /const targetStart = !config\.start;/);
    assert.ok(
        startBody.indexOf('starting.value = true') < startBody.indexOf('try {'),
        'starting must be set before the request'
    );
    assert.doesNotMatch(source, /config\.start\s*=\s*!config\.start/, 'must not optimistically toggle config.start');
    assert.doesNotMatch(startBody, /config\.start\s*=\s*!config\.start/);

    assert.match(
        startBody,
        /const res = await fetch\(endpoint \+ '\/start',\s*\{\s*method: "POST",\s*headers:\s*\{\s*"Content-Type": "application\/json",?\s*\},?\s*body: JSON\.stringify\(\{\s*start:\s*targetStart\s*\}\)\s*\}\)/s
    );
    assert.match(startBody, /const message = \(await res\.text\(\)\)\.trim\(\);/);

    const fetchIndex = startBody.indexOf("fetch(endpoint + '/start'");
    const nonOkIndex = startBody.indexOf('if (!res.ok)');
    const successAssignmentIndex = startBody.indexOf('config.start = targetStart;');
    assert.ok(fetchIndex >= 0 && nonOkIndex > fetchIndex);
    assert.ok(
        successAssignmentIndex > nonOkIndex,
        'config.start must only be updated to targetStart after a successful response'
    );

    const nonOkBlock = startBody.slice(nonOkIndex);
    assert.match(
        nonOkBlock,
        /if \(targetStart\)\s*\{\s*config\.start = false;\s*\}[\s\S]*?errorDialog\.message = message \|\| \$i18n\.global\.t\('Failed to start Cloudflared'\)[\s\S]*?errorDialog\.open = true;[\s\S]*?return;/
    );

    assert.match(
        startBody,
        /catch \(e\)\s*\{[\s\S]*?if \(targetStart\)\s*\{\s*config\.start = false;\s*\}[\s\S]*?const message = e instanceof Error \? e\.message\.trim\(\) : String\(e\)\.trim\(\);[\s\S]*?errorDialog\.message = message \|\| \$i18n\.global\.t\('Failed to start Cloudflared'\)[\s\S]*?errorDialog\.open = true;/
    );
    assert.match(startBody, /finally\s*\{\s*starting\.value = false;\s*\}/);

    const assignments = (startBody.match(/config\.start\s*=\s*[^;]+;/g) || [])
        .map((assignment) => assignment.replace(/\s+/g, ' ').trim());
    assert.equal(assignments.length, 3, `unexpected config.start assignments: ${JSON.stringify(assignments)}`);
    assert.equal(
        assignments.filter((assignment) => assignment === 'config.start = targetStart;').length,
        1
    );
    assert.equal(
        assignments.filter((assignment) => assignment === 'config.start = false;').length,
        2
    );
});

test('all 10 locales contain the start error dialog keys with non-empty translations', () => {
    const files = fs.readdirSync(LOCALES_DIR).filter((name) => name.endsWith('.ts')).sort();
    assert.deepEqual(files, [...LOCALES].sort(), 'expected exactly the 10 supported locale files');

    for (const file of LOCALES) {
        const source = fs.readFileSync(path.join(LOCALES_DIR, file), 'utf8');
        assert.match(
            source,
            /['"]Failed to start Cloudflared['"]\s*:\s*['"](?:\\.|[^'"\\])+['"]/,
            `${file} missing Failed to start Cloudflared`
        );
        assert.match(
            source,
            /['"]Cloudflared failed to start with the following error:['"]\s*:\s*['"](?:\\.|[^'"\\])+['"]/,
            `${file} missing Cloudflared failed to start with the following error:`
        );
        assert.match(
            source,
            /['"]Close['"]\s*:\s*['"](?:\\.|[^'"\\])+['"]/,
            `${file} missing Close`
        );
    }

    const en = fs.readFileSync(path.join(LOCALES_DIR, 'en.ts'), 'utf8');
    assert.match(en, /['"]Failed to start Cloudflared['"]\s*:\s*['"]Failed to start Cloudflared['"]/);
    assert.match(en, /['"]Cloudflared failed to start with the following error:['"]\s*:\s*['"]Cloudflared failed to start with the following error:['"]/);
    assert.match(en, /['"]Close['"]\s*:\s*['"]Close['"]/);
});
