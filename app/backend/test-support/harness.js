'use strict';

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const BACKEND_DIR = path.resolve(__dirname, '..');
const APP_JS = path.join(BACKEND_DIR, 'app.js');
const PRELOAD = path.join(__dirname, 'preload.cjs');

function chmodExecutable(file) {
    fs.chmodSync(file, 0o755);
}

function makeFakeCloudflaredScript(options) {
    const {
        version,
        spawnLog,
        dynamicVersion = false,
        sigintDelayMs = 150,
        ignoreSigint = false,
        startupOutput = [],
        exitDuringStartup = null
    } = options;

    return `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const args = process.argv.slice(2);
const version = ${JSON.stringify(version)};
const spawnLog = ${JSON.stringify(spawnLog)};
const startupOutput = ${JSON.stringify(startupOutput)};
const exitDuringStartup = ${JSON.stringify(exitDuringStartup)};

if (args.includes('-v') || args.includes('--version')) {
  if (${dynamicVersion ? 'true' : 'false'}) {
    const versionFile = process.env.TEST_CLOUDFLARED_VERSION_FILE;
    let cfg = null;
    if (versionFile && fs.existsSync(versionFile)) {
      try {
        cfg = JSON.parse(fs.readFileSync(versionFile, 'utf8'));
      } catch (e) {
        cfg = null;
      }
    }
    if (cfg) {
      if (cfg.exitCode) {
        process.exit(cfg.exitCode);
      }
      if (typeof cfg.stderr === 'string') {
        process.stderr.write(cfg.stderr);
      }
      if (typeof cfg.stdout === 'string') {
        process.stdout.write(cfg.stdout);
      }
      process.exit(0);
    }
  }
  process.stdout.write('cloudflared version ' + version + ' (built 2026-12-16-0000 UTC)\\n');
  process.exit(0);
}

function logEvent(event, extra) {
  try {
    fs.appendFileSync(spawnLog, JSON.stringify(Object.assign({
      event,
      pid: process.pid,
      version,
      args,
      ts: Date.now()
    }, extra || {})) + '\\n');
  } catch (e) {}
}

logEvent('start');
if (${ignoreSigint ? 'true' : 'false'}) {
  process.on('SIGINT', () => logEvent('sigint-ignored'));
} else {
  process.on('SIGINT', () => {
    logEvent('sigint');
    setTimeout(() => {
      logEvent('exit');
      process.exit(0);
    }, ${sigintDelayMs});
  });
}
process.on('SIGTERM', () => {
  logEvent('sigterm');
  logEvent('exit');
  process.exit(0);
});

for (const step of startupOutput) {
  const stream = step.stream === 'stderr' ? process.stderr : process.stdout;
  const data = String(step.data === undefined ? '' : step.data);
  const baseDelay = typeof step.delayMs === 'number' ? step.delayMs : 0;
  const chunkSize = typeof step.chunkSize === 'number' && step.chunkSize > 0 ? step.chunkSize : 0;
  if (chunkSize > 0 && data.length > chunkSize) {
    const chunkDelay = typeof step.chunkDelayMs === 'number' ? step.chunkDelayMs : 5;
    let index = 0;
    for (let offset = 0; offset < data.length; offset += chunkSize) {
      const chunk = data.slice(offset, offset + chunkSize);
      const delay = baseDelay + index * chunkDelay;
      setTimeout(() => {
        stream.write(chunk);
      }, delay);
      index += 1;
    }
  } else {
    setTimeout(() => {
      stream.write(data);
    }, baseDelay);
  }
}

if (exitDuringStartup) {
  const delay = typeof exitDuringStartup.delayMs === 'number' ? exitDuringStartup.delayMs : 20;
  const code = typeof exitDuringStartup.code === 'number' ? exitDuringStartup.code : 1;
  setTimeout(() => {
    logEvent('unexpected-exit', { code });
    process.exit(code);
  }, delay);
}

setInterval(() => {}, 1000);
`;
}

function createWorkspace(options = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudflared-update-test-'));
    const binDir = path.join(root, 'bin');
    const binariesDir = path.join(root, 'binaries');
    const configDir = path.join(root, 'config');
    const cloudflaredDir = path.join(root, 'cloudflared-config');

    fs.mkdirSync(binDir);
    fs.mkdirSync(binariesDir);
    fs.mkdirSync(configDir);
    fs.mkdirSync(cloudflaredDir);

    const spawnLog = path.join(root, 'spawn.log');
    const fetchLog = path.join(root, 'fetch.log');
    const versionFile = path.join(root, 'version.json');
    const dpkgFile = path.join(root, 'dpkg-arch.txt');
    const downloadFile = path.join(root, 'downloaded-cloudflared.js');
    const gateFile = path.join(root, 'download.gate');
    const configPath = path.join(configDir, 'config.json');
    const binaryPath = path.join(binariesDir, 'cloudflared');
    const linkPath = path.join(binDir, 'cloudflared');

    const oldVersion = options.installedVersion || '2026.12.0';
    const newVersion = options.downloadVersion || '2027.1.0';
    const initialConfig = {
        token: options.token !== undefined ? options.token : 'test-token',
        start: options.start === true
    };

    fs.writeFileSync(configPath, JSON.stringify(initialConfig, null, 2) + '\n');
    fs.writeFileSync(
        binaryPath,
        makeFakeCloudflaredScript({
            version: oldVersion,
            spawnLog,
            dynamicVersion: true,
            sigintDelayMs: options.sigintDelayMs !== undefined ? options.sigintDelayMs : 150,
            ignoreSigint: options.ignoreSigint === true,
            startupOutput: options.startupOutput,
            exitDuringStartup: options.exitDuringStartup
        })
    );
    chmodExecutable(binaryPath);
    fs.symlinkSync(binaryPath, linkPath);

    fs.writeFileSync(
        downloadFile,
        makeFakeCloudflaredScript({
            version: newVersion,
            spawnLog,
            dynamicVersion: false,
            sigintDelayMs: options.sigintDelayMs !== undefined ? options.sigintDelayMs : 150,
            ignoreSigint: options.ignoreSigint === true,
            startupOutput: options.startupOutput,
            exitDuringStartup: options.exitDuringStartup
        })
    );
    chmodExecutable(downloadFile);

    fs.writeFileSync(dpkgFile, (options.dpkgArch || 'amd64') + '\n');

    const dpkgScript = path.join(binDir, 'dpkg');
    fs.writeFileSync(
        dpkgScript,
        `#!/bin/sh
if [ -n "$TEST_DPKG_FILE" ] && [ -f "$TEST_DPKG_FILE" ]; then
  arch=$(cat "$TEST_DPKG_FILE")
  if [ "$arch" = "__FAIL__" ]; then
    exit 1
  fi
  if [ -n "$arch" ]; then
    printf '%s\\n' "$arch"
    exit 0
  fi
fi
exit 1
`
    );
    chmodExecutable(dpkgScript);

    return {
        root,
        binDir,
        binariesDir,
        configDir,
        cloudflaredDir,
        spawnLog,
        fetchLog,
        versionFile,
        dpkgFile,
        downloadFile,
        gateFile,
        configPath,
        binaryPath,
        linkPath,
        oldVersion,
        newVersion
    };
}

function getFreePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.unref();
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const address = server.address();
            const port = address.port;
            server.close(() => resolve(port));
        });
    });
}

function readJsonLines(file) {
    if (!fs.existsSync(file)) {
        return [];
    }
    const content = fs.readFileSync(file, 'utf8');
    const lines = content.split('\n').filter((line) => line.trim().length > 0);
    const entries = [];
    for (const line of lines) {
        try {
            entries.push(JSON.parse(line));
        } catch (e) {
            entries.push({ raw: line });
        }
    }
    return entries;
}

async function waitFor(predicate, options = {}) {
    const timeout = options.timeout !== undefined ? options.timeout : 6000;
    const interval = options.interval !== undefined ? options.interval : 20;
    const label = options.label || 'condition';
    const start = Date.now();
    let lastError = null;

    while (Date.now() - start < timeout) {
        try {
            const result = await predicate();
            if (result) {
                return result;
            }
        } catch (e) {
            lastError = e;
        }
        await new Promise((resolve) => setTimeout(resolve, interval));
    }

    throw new Error(
        `Timed out waiting for ${label}` + (lastError ? ` (last error: ${lastError.message})` : '')
    );
}

function killPids(pids) {
    const unique = new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0));
    for (const pid of unique) {
        try {
            process.kill(pid, 'SIGKILL');
        } catch (e) {
            // Already exited.
        }
    }
}

async function startTestServer(options = {}) {
    const workspace = options.workspace || createWorkspace(options);
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const downloadBaseUrl = options.baseUrl !== undefined
        ? options.baseUrl
        : 'https://updates.test/cloudflared/releases/download';

    const env = {
        ...process.env,
        PATH: `${workspace.binDir}:${process.env.PATH}`,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ? process.env.NODE_OPTIONS + ' ' : ''}--require ${PRELOAD}`,
        WEBUI_PORT: String(port),
        WEBUI_HOST: '127.0.0.1',
        VERSION: options.version !== undefined ? options.version : workspace.oldVersion,
        TEST_PLATFORM: options.platform !== undefined ? options.platform : 'linux',
        TEST_ARCH: options.arch !== undefined ? options.arch : 'x64',
        TEST_CONFIG_PATH: workspace.configPath,
        TEST_CLOUDFLARED_DIR: workspace.cloudflaredDir,
        TEST_FETCH_LOG: workspace.fetchLog,
        TEST_SPAWN_LOG: workspace.spawnLog,
        TEST_CLOUDFLARED_VERSION_FILE: workspace.versionFile,
        TEST_DPKG_FILE: workspace.dpkgFile,
        TEST_HUB_MODE: options.hubMode || 'ok',
        TEST_DOWNLOAD_MODE: options.downloadMode || 'ok',
        TEST_DOWNLOAD_FILE: workspace.downloadFile,
        TEST_DOWNLOAD_GATE: workspace.gateFile,
        TEST_APP_VERSION_MODE: options.appVersionMode || 'ok',
        TEST_APP_VERSION: options.appVersion !== undefined ? String(options.appVersion) : '1.0.0',
        TEST_FAIL_RENAME: options.failRename ? '1' : '0'
    };

    if (downloadBaseUrl === null || downloadBaseUrl === undefined) {
        delete env.CLOUDFLARED_BASE_URL;
    } else {
        env.CLOUDFLARED_BASE_URL = downloadBaseUrl;
    }

    if (options.appVersionUrl === null || options.appVersionUrl === undefined) {
        delete env.APP_VERSION_URL;
    } else {
        env.APP_VERSION_URL = options.appVersionUrl;
    }

    if (options.startTimeoutMs !== undefined) {
        env.CLOUDFLARED_START_TIMEOUT_MS = String(options.startTimeoutMs);
    }

    if (options.hubTags) {
        env.TEST_HUB_TAGS = JSON.stringify(options.hubTags);
    }

    if (options.appVersionJson !== undefined) {
        env.TEST_APP_VERSION_JSON = typeof options.appVersionJson === 'string'
            ? options.appVersionJson
            : JSON.stringify(options.appVersionJson);
    }

    if (options.env) {
        Object.assign(env, options.env);
    }

    let stdout = '';
    let stderr = '';
    const child = spawn(process.execPath, [APP_JS], {
        cwd: BACKEND_DIR,
        env,
        stdio: ['ignore', 'pipe', 'pipe']
    });

    let exited = false;
    let exitInfo = null;
    child.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
    });
    child.on('exit', (code, signal) => {
        exited = true;
        exitInfo = { code, signal };
    });

    async function request(pathname, requestOptions = {}) {
        const method = requestOptions.method || 'GET';
        const headers = { ...(requestOptions.headers || {}) };
        const init = { method, headers };
        if (requestOptions.signal) {
            init.signal = requestOptions.signal;
        }
        if (requestOptions.body !== undefined) {
            if (typeof requestOptions.body === 'string' || Buffer.isBuffer(requestOptions.body)) {
                init.body = requestOptions.body;
            } else {
                init.body = JSON.stringify(requestOptions.body);
                if (!headers['Content-Type'] && !headers['content-type']) {
                    headers['Content-Type'] = 'application/json';
                }
            }
        }
        const response = await fetch(baseUrl + pathname, init);
        const text = await response.text();
        let json = null;
        try {
            json = JSON.parse(text);
        } catch (e) {
            json = null;
        }
        return { status: response.status, headers: response.headers, text, json };
    }

    let stopped = false;
    async function stop() {
        if (stopped) {
            return;
        }
        stopped = true;

        const spawnedPids = readJsonLines(workspace.spawnLog)
            .filter((entry) => entry && entry.event === 'start')
            .map((entry) => entry.pid);
        killPids(spawnedPids);

        if (!exited) {
            try {
                child.kill('SIGTERM');
            } catch (e) {
                // Already exited.
            }
            const start = Date.now();
            while (!exited && Date.now() - start < 3000) {
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            if (!exited) {
                try {
                    child.kill('SIGKILL');
                } catch (e) {
                    // Already exited.
                }
            }
        }

        // Give killed tunnel test processes a moment to disappear.
        await new Promise((resolve) => setTimeout(resolve, 30));

        if (!options.keepWorkspace) {
            try {
                fs.rmSync(workspace.root, { recursive: true, force: true });
            } catch (e) {
                // Ignore cleanup failures for temp directories.
            }
        }
    }

    try {
        await waitFor(async () => {
            if (exited) {
                throw new Error(
                    `Test app exited early (${JSON.stringify(exitInfo)}).\nstdout:\n${stdout}\nstderr:\n${stderr}`
                );
            }
            const response = await fetch(baseUrl + '/config');
            return response.status === 200;
        }, { timeout: 8000, interval: 30, label: 'test app server readiness' });
    } catch (e) {
        await stop();
        throw e;
    }

    return {
        workspace,
        port,
        baseUrl,
        child,
        request,
        stop,
        readSpawnLog: () => readJsonLines(workspace.spawnLog),
        readFetchLog: () => readJsonLines(workspace.fetchLog),
        logs: () => ({ stdout, stderr })
    };
}

module.exports = {
    BACKEND_DIR,
    APP_JS,
    PRELOAD,
    createWorkspace,
    makeFakeCloudflaredScript,
    startTestServer,
    readJsonLines,
    waitFor,
    killPids,
    chmodExecutable
};
