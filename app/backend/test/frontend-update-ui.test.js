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

test('App.vue exposes the update alert button with updating state, spinner, fetch, reload, and error handling', () => {
    const source = fs.readFileSync(APP_VUE, 'utf8');
    const active = source.replace(/<!--[\s\S]*?-->/g, '');

    assert.match(active, /<Alert\s+v-if="updateInfo\.update \|\| updating"/);
    assert.match(active, /:disabled="updating"/);
    assert.match(active, /class="[^"]*animate-spin/);
    assert.match(active, /@click\.prevent="installUpdate"/);
    assert.match(active, /updating\s*\?\s*\$t\('Downloading update\.\.\.'\)\s*:\s*\$t\('Install Update'\)/);

    assert.match(source, /const updating = ref<boolean>\(false\)/);
    assert.match(source, /async function installUpdate\(\)/);
    assert.match(source, /if \(updating\.value\)\s*\{\s*return;\s*\}/);
    assert.match(source, /updating\.value = true/);
    assert.match(source, /payload\.version = updateInfo\.latest_version\.trim\(\)/);
    assert.match(source, /fetch\(endpoint \+ '\/update',\s*\{\s*method: 'POST',\s*headers:\s*\{\s*"Content-Type": "application\/json",?\s*\},?\s*body: JSON\.stringify\(payload\)/s);
    assert.match(source, /if \(!res\.ok\)\s*\{\s*throw new Error\(await res\.text\(\)\);?\s*\}/);
    assert.match(source, /window\.location\.reload\(\)/);
    assert.match(source, /updating\.value = false/);
    assert.match(source, /\$i18n\.global\.t\('Failed to update cloudflared\.'\)/);
    assert.match(source, /alert\(/);
    assert.match(
        source,
        /catch \(e\)\s*\{\s*updating\.value = false;\s*const message = e instanceof Error \? e\.message : String\(e\);\s*showUpdateFailure\(message\);\s*\}/
    );
});

test('App.vue sends {} when latest_version is empty and never leaks an unhandled rejection', () => {
    const source = fs.readFileSync(APP_VUE, 'utf8');

    assert.match(source, /const payload: \{ version\?: string \} = \{\};/);
    assert.match(source, /typeof updateInfo\.latest_version === 'string'/);
    assert.match(source, /updateInfo\.latest_version\.trim\(\)\.length > 0/);
    assert.match(source, /try\s*\{/);
    assert.match(source, /catch \(e\)\s*\{/);
});

test('all 10 locales contain the new keys and preserve the version placeholder copy', () => {
    const files = fs.readdirSync(LOCALES_DIR).filter((name) => name.endsWith('.ts')).sort();
    assert.deepEqual(files, [...LOCALES].sort(), 'expected exactly the 10 supported locale files');

    for (const file of LOCALES) {
        const source = fs.readFileSync(path.join(LOCALES_DIR, file), 'utf8');
        assert.match(source, /['"]Install Update['"]\s*:/, `${file} missing Install Update`);
        assert.match(source, /['"]Downloading update\.\.\.['"]\s*:/, `${file} missing Downloading update...`);
        assert.match(source, /['"]Failed to update cloudflared\.['"]\s*:/, `${file} missing Failed to update cloudflared.`);
        assert.match(source, /['"]updateDockerImage['"]\s*:\s*['"](?:\\.|[^'"\\])*<strong>\{version\}<\/strong>/s, `${file} updateDockerImage missing <strong>{version}</strong>`);
    }
});
