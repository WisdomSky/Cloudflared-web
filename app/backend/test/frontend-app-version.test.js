'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const FRONTEND_DIR = path.resolve(__dirname, '../../frontend');
const FRONTEND_SRC = path.join(FRONTEND_DIR, 'src');
const APP_VUE = path.join(FRONTEND_SRC, 'App.vue');
const LOCALES_DIR = path.join(FRONTEND_SRC, 'locales');
const DIST_ASSETS_DIR = path.join(FRONTEND_DIR, 'dist', 'assets');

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

function extractScript() {
    const source = fs.readFileSync(APP_VUE, 'utf8');
    const match = source.match(/<script setup lang="ts">([\s\S]*?)<\/script>/);
    assert.ok(match, 'expected App.vue to contain a <script setup lang="ts"> block');
    return match[1];
}

test('App.vue renders a full-width fixed top app update banner with role alert only when update is truthy', () => {
    const source = fs.readFileSync(APP_VUE, 'utf8');
    const active = readActiveTemplate();

    const bannerTag = active.match(/<div\b[^>]*\bclass="app-update-banner"[^>]*>/);
    assert.ok(bannerTag, 'expected a .app-update-banner element in App.vue template');
    assert.match(bannerTag[0], /\bv-if="appUpdateInfo\.update"/, 'banner must only render when appUpdateInfo.update is truthy');
    assert.match(bannerTag[0], /\brole="alert"/, 'banner must expose role="alert"');

    const bannerIndex = source.indexOf('class="app-update-banner"');
    const closeTagIndex = source.indexOf('</div>', bannerIndex);
    assert.ok(bannerIndex >= 0 && closeTagIndex > bannerIndex, 'expected a closing tag for the app update banner');
    const bannerBody = source.slice(bannerIndex, closeTagIndex);
    assert.match(
        bannerBody,
        /\{\{\s*\$t\('appUpdateAvailable',\s*\{\s*version:\s*appUpdateInfo\.latest_version\s*\}\s*\)\s*\}\}/,
        'banner must interpolate appUpdateAvailable with latest_version'
    );

    const bannerStyle = source.match(/\.app-update-banner\s*\{([\s\S]*?)\}/);
    assert.ok(bannerStyle, 'expected .app-update-banner style block');
    assert.match(bannerStyle[1], /position:\s*fixed;/);
    assert.match(bannerStyle[1], /top:\s*0;/);
    assert.match(bannerStyle[1], /left:\s*0;/);
    assert.match(bannerStyle[1], /right:\s*0;/);

    assert.match(
        source,
        /:class="\{\s*'has-app-update-banner':\s*appUpdateInfo\.update\s*\}"/,
        'container should react to appUpdateInfo.update'
    );
});

test('App.vue init() fetches /app-version after /new-version and stores appUpdateInfo', () => {
    const script = extractScript();

    assert.match(
        script,
        /const appUpdateInfo = reactive<\{[\s\S]*?current_version:\s*string,[\s\S]*?latest_version:\s*string,[\s\S]*?update:\s*boolean[\s\S]*?\}>\(\{[\s\S]*?current_version:\s*''[\s\S]*?latest_version:\s*''[\s\S]*?update:\s*false[\s\S]*?\}\)/
    );

    const initStart = script.indexOf('async function init()');
    assert.ok(initStart >= 0, 'expected async function init()');
    const initBody = script.slice(initStart);

    const newVersionFetch = initBody.indexOf("fetch(endpoint + '/new-version')");
    const appVersionFetch = initBody.indexOf("fetch(endpoint + '/app-version')");
    assert.ok(newVersionFetch >= 0, 'init() must fetch /new-version');
    assert.ok(appVersionFetch >= 0, 'init() must fetch /app-version');
    assert.ok(
        newVersionFetch < appVersionFetch,
        'init() must fetch /app-version after /new-version'
    );

    assert.equal(
        (script.match(/fetch\(endpoint \+ '\/app-version'\)/g) || []).length,
        1,
        'expected exactly one /app-version fetch in App.vue'
    );

    assert.match(
        initBody,
        /const appInfo = await \(await fetch\(endpoint \+ '\/app-version'\)\)\.json\(\);/,
        'init() must parse the /app-version JSON response'
    );
    assert.match(initBody, /appUpdateInfo\.current_version = appInfo\.current_version;/);
    assert.match(initBody, /appUpdateInfo\.latest_version = appInfo\.latest_version;/);
    assert.match(initBody, /appUpdateInfo\.update = appInfo\.update;/);

    const newVersionAssignIndex = initBody.indexOf('updateInfo.update = info.update;');
    const appFetchIndex = initBody.indexOf("fetch(endpoint + '/app-version')");
    assert.ok(newVersionAssignIndex >= 0 && newVersionAssignIndex < appFetchIndex);
});

test('App.vue footer shows app version beside cloudflared version with all three fallback branches', () => {
    const source = fs.readFileSync(APP_VUE, 'utf8');
    const active = readActiveTemplate();

    const footerBlock = active.match(
        /<div\b[^>]*\bv-if="version\.trim\(\)\.length \|\| appUpdateInfo\.current_version\.trim\(\)\.length"[^>]*>([\s\S]*?)<\/div>/
    );
    assert.ok(footerBlock, 'expected footer version block that renders when either version exists');
    const footer = footerBlock[1];

    assert.match(
        footer,
        /<code\b[^>]*\bv-if="appUpdateInfo\.current_version\.trim\(\)\.length && version\.trim\(\)\.length"[^>]*>\s*app version v\{\{\s*appUpdateInfo\.current_version\s*\}\}\.\s*\{\{\s*version\s*\}\}\s*<\/code>/,
        'both versions branch must render "app version v<current>. <cloudflared version>"'
    );
    assert.match(
        footer,
        /<code\b[^>]*\bv-else-if="appUpdateInfo\.current_version\.trim\(\)\.length"[^>]*>\s*app version v\{\{\s*appUpdateInfo\.current_version\s*\}\}\s*<\/code>/,
        'app-only branch must render "app version v<current>"'
    );
    assert.match(
        footer,
        /<code\b[^>]*\bv-else[^>]*>\s*\{\{\s*version\s*\}\}\s*<\/code>/,
        'cloudflared-only branch must preserve rendering the cloudflared version'
    );

    // Sanity-check the source ordering as well: app version precedes cloudflared version.
    const codeTags = footer.match(/<code\b[^>]*>[\s\S]*?<\/code>/g) || [];
    assert.equal(codeTags.length, 3, 'expected exactly three footer version branches');
    assert.ok(codeTags[0].includes('appUpdateInfo.current_version'));
    assert.ok(codeTags[0].indexOf('appUpdateInfo.current_version') < codeTags[0].indexOf('{{ version }}'));
});

test('all 10 locales define appUpdateAvailable with {version} and English copy matches the required wording', () => {
    const files = fs.readdirSync(LOCALES_DIR).filter((name) => name.endsWith('.ts')).sort();
    assert.deepEqual(files, [...LOCALES].sort(), 'expected exactly the 10 supported locale files');

    const values = {};
    for (const file of LOCALES) {
        const source = fs.readFileSync(path.join(LOCALES_DIR, file), 'utf8');
        const match = source.match(
            /['"]appUpdateAvailable['"]\s*:\s*(['"])((?:\\.|(?!\1)[^\\])*)\1/
        );
        assert.ok(match, `${file} missing appUpdateAvailable key`);
        const value = match[2];
        assert.ok(value.length > 0, `${file} appUpdateAvailable must not be empty`);
        assert.ok(value.includes('{version}'), `${file} appUpdateAvailable missing {version} placeholder`);
        values[file] = value;
    }

    const english = values['en.ts'];
    assert.ok(
        english.includes('A new app update is available'),
        'English copy should start with the new app update explanation'
    );
    assert.ok(english.includes('bug fixes and UI updates'), 'English copy should mention bug fixes and UI updates');
    assert.ok(english.includes('cloudflared-web image'), 'English copy should mention the cloudflared-web image');
    assert.ok(english.includes('v{version}'), 'English copy should include the v{version} placeholder');
    assert.ok(english.includes('apply the latest changes.'), 'English copy should instruct applying the latest changes');
});

test('compiled frontend build preserves the app version separator before cloudflared version text', (t) => {
    if (!fs.existsSync(DIST_ASSETS_DIR)) {
        t.skip('frontend build not present (run npm run build in app/frontend)');
        return;
    }

    const jsFiles = fs.readdirSync(DIST_ASSETS_DIR).filter((name) => name.endsWith('.js'));
    if (jsFiles.length === 0) {
        t.skip('no compiled JS asset found in app/frontend/dist/assets');
        return;
    }

    const bundle = jsFiles
        .map((name) => fs.readFileSync(path.join(DIST_ASSETS_DIR, name), 'utf8'))
        .join('\n');

    assert.match(
        bundle,
        /app version v["']\s*\+\s*[^;]{0,200}?current_version\s*\)\s*\+\s*["']\. ["']\s*\+\s*[^;]{0,120}?\.value/,
        'compiled build must keep the ". " separator between app version and cloudflared version text'
    );
});
