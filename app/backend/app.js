const express = require('express')
const app = express()
const port = process.env.WEBUI_PORT;
const host = process.env.WEBUI_HOST ?? '0.0.0.0';
const path = require('path');
const bodyParser = require('body-parser')
const cors = require('cors');
const fs = require('node:fs');
const basicAuth = require('express-basic-auth')
const tmp = require('tmp');
const { execSync } = require("node:child_process");

const { CloudflaredTunnel } = require('./cloudflare-tunnel.js');
const tunnel = new CloudflaredTunnel();

const configpath = "/config/config.json";

const cloudflaredconfigdir = "/root/.cloudflared";
const cloudflaredconfigpath = `${cloudflaredconfigdir}/config.yml`;

const viewpath = path.normalize(__dirname + '/../frontend/dist');

const VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const APP_VERSION = "1.1.0";
const DEFAULT_APP_VERSION_URL = 'https://raw.githubusercontent.com/WisdomSky/Cloudflared-web/main/app-version.json';
const DEFAULT_CLOUDFLARED_BASE_URL = 'https://github.com/cloudflare/cloudflared/releases/download';
const RELEASE_ASSETS_BY_DEBIAN_ARCH = {
  amd64: 'cloudflared-linux-amd64',
  arm64: 'cloudflared-linux-arm64',
  armhf: 'cloudflared-linux-armhf',
  armel: 'cloudflared-linux-arm',
  arm: 'cloudflared-linux-arm',
  i386: 'cloudflared-linux-386'
};
const RELEASE_ASSETS_BY_NODE_ARCH = {
  x64: 'cloudflared-linux-amd64',
  arm64: 'cloudflared-linux-arm64',
  arm: 'cloudflared-linux-arm',
  ia32: 'cloudflared-linux-386'
};
const updateState = {
  updating: false,
  version: null,
  error: null
};
const START_VERIFY_TIMEOUT_MS = Number(process.env.CLOUDFLARED_START_TIMEOUT_MS) > 0 ? Number(process.env.CLOUDFLARED_START_TIMEOUT_MS) : 10000;

app.use(bodyParser.json())
app.use(bodyParser.urlencoded({ extended: false }))
app.use(cors());

app.use(express.static(viewpath));

if (!!process.env.BASIC_AUTH_PASS) {
  let users = {};

  let user = process.env.BASIC_AUTH_USER || 'admin';

  users[user] = process.env.BASIC_AUTH_PASS;

  app.use(basicAuth({
    users: users,
    challenge: true
  }))

}



app.get('/', (req, res) => {
  res.sendFile(viewpath + "index.html");
})

app.get('/config', (req, res) => {
  let config = getConfig();
  res.status(200).set('Content-Type', 'application/json').send(JSON.stringify(config));
})

app.get('/version', (req, res) => {
  let version = execSync('cloudflared -v');
  res.status(200).set('Content-Type', 'text/plain').send(version);
})

app.get('/new-version', async (req, res) => {
  const current_version = getInstalledVersion();
  const latest_version = (await fetchLatestVersion()) || current_version;

  res.status(200).set('Content-Type', 'application/json').send({
    current_version,
    latest_version,
    update: current_version !== latest_version
  });
})

app.get('/app-version', async (req, res) => {
  const current_version = APP_VERSION;
  const latest_version = (await fetchLatestAppVersion()) || current_version;

  res.status(200).set('Content-Type', 'application/json').send({
    current_version,
    latest_version,
    update: current_version !== latest_version
  });
})

app.get('/new-app-version', async (req, res) => {
  const current_version = APP_VERSION;
  const latest_version = (await fetchLatestAppVersion()) || current_version;

  res.status(200).set('Content-Type', 'application/json').send({
    current_version,
    latest_version,
    update: current_version !== latest_version
  });
})

app.get('/update/status', (req, res) => {
  res.status(200).set('Content-Type', 'application/json').send(JSON.stringify(updateState));
})

app.post('/update', async (req, res) => {
  if (updateState.updating) {
    return res.status(409).send('An update is already in progress.');
  }

  updateState.updating = true;
  updateState.version = null;
  updateState.error = null;

  try {
    const installedVersion = getInstalledVersion();

    let targetVersion = null;
    const requestedVersion = req.body ? req.body.version : undefined;

    if (requestedVersion !== undefined && requestedVersion !== null) {
      if (typeof requestedVersion !== 'string') {
        const message = 'Invalid cloudflared version. Expected a version string like 2026.12.0.';
        updateState.error = message;
        return sendUpdateResponse(res, 400, message);
      }
      const trimmedVersion = requestedVersion.trim();
      if (trimmedVersion.length > 0) {
        if (!isValidVersion(trimmedVersion)) {
          const message = 'Invalid cloudflared version. Expected a version like 2026.12.0.';
          updateState.error = message;
          return sendUpdateResponse(res, 400, message);
        }
        targetVersion = trimmedVersion;
      }
    }

    if (!targetVersion) {
      targetVersion = await fetchLatestVersion();
      if (!targetVersion) {
        const message = 'Unable to determine the latest cloudflared version.';
        updateState.error = message;
        return sendUpdateResponse(res, 502, message);
      }
    }

    updateState.version = targetVersion;

    if (targetVersion === installedVersion) {
      console.log(`UPDATE: cloudflared is already up to date (${installedVersion}).`);
      return sendUpdateResponse(res, 200, `cloudflared is already up to date (${installedVersion}).`);
    }

    const assetName = getReleaseAssetName();
    if (!assetName) {
      const message = `Unsupported platform ${process.platform}/${process.arch}. In-place cloudflared updates are only supported on Linux (amd64, arm64, armhf, arm, 386).`;
      updateState.error = message;
      return sendUpdateResponse(res, 400, message);
    }

    const binaryPath = await downloadAndReplaceBinary(targetVersion, assetName);
    console.log(`UPDATE: Replaced ${binaryPath} with cloudflared ${targetVersion}. Restarting tunnel...`);

    const config = getConfig();
    await tunnel.stop();
    if (config.start) {
      init(config);
    }

    console.log(`UPDATE: cloudflared updated to ${targetVersion}.`);
    return sendUpdateResponse(res, 200, `Updated cloudflared to ${targetVersion}.`);
  } catch (e) {
    console.error(`UPDATE: Failed to update cloudflared: ${e && e.message ? e.message : e}`);
    const detail = getSafeErrorMessage(e);
    updateState.error = detail;
    const status = e && e.status === 400 ? 400 : 500;
    return sendUpdateResponse(res, status, `Failed to update cloudflared: ${detail}`);
  } finally {
    updateState.updating = false;
  }
})

function sendUpdateResponse(res, status, message) {
  if (res.headersSent || res.writableEnded || res.destroyed) {
    return;
  }
  try {
    res.status(status).send(message);
  } catch (e) {
    console.log(`UPDATE: Failed to send response: ${getSafeErrorMessage(e)}`);
  }
}

app.post('/start', async (req, res) => {
  try {
    const config = getConfig();
    const start = req.body ? req.body.start : undefined;

    if (start !== undefined && typeof start !== 'boolean') {
      return res.status(400).send('Invalid start value. Expected a boolean.');
    }

    if (start !== undefined) {
      config.start = start;
      saveConfig(config);
    }

    const targetStart = start !== undefined ? start : Boolean(config.start);

    if (!targetStart) {
      await tunnel.stop();
      return res.status(200).send('Stopped');
    }

    config.start = true;
    const result = init(config);
    if (!result.ok) {
      revertStartConfig();
      return res.status(500).send(result.error);
    }

    try {
      await tunnel.waitForReady(START_VERIFY_TIMEOUT_MS);
    } catch (e) {
      const message = getSafeErrorMessage(e);
      console.log(`START: Failed to start cloudflared: ${message}`);
      await tunnel.stop();
      revertStartConfig();
      return res.status(500).send(message);
    }

    return res.status(200).send('Started');
  } catch (e) {
    const message = getSafeErrorMessage(e);
    console.log(`START: Failed to start cloudflared: ${message}`);
    return res.status(500).send(message);
  }
})


app.post('/token', (req, res) => {

  let config = getConfig();

  const token = req.body.token; 

  if (String(token).trim().length === 0) {
    res.status(400).send("FAIL: TOKEN REQUIRED!");
  }

  config.token = token;

  saveConfig(config);
  try {
    res.status(200).send(`OK!`);
  } catch(e) {}
  console.log(`Token updated: ${token}`);
})


app.get('/advanced/config/local', (req, res) => {

  res.status(200).set('Content-Type', 'text/plain').send(fs.existsSync(cloudflaredconfigpath) ? fs.readFileSync(cloudflaredconfigpath) : '');

})
app.post('/advanced/config/local', (req, res) => {

  const tmpobj = tmp.fileSync();

  fs.writeFileSync(tmpobj.name, req.body.yaml);

  try {

    if (req.body.yaml.trim().length) {
      execSync(`cloudflared --config ${tmpobj.name} tunnel ingress validate`);
    }

    if (!fs.existsSync(cloudflaredconfigdir)) {
      fs.mkdirSync(cloudflaredconfigdir)
    }

    fs.writeFileSync(cloudflaredconfigpath, req.body.yaml);

    tmpobj.removeCallback();
    res.status(200).send('Changes saved into the config file.');

  } catch (e) {
    tmpobj.removeCallback();
    res.status(400).send(e.message.split("\n").splice(1).join("\n"));
  }


})


app.listen(port, host, () => {
  console.log('STATUS: Init');
  console.log('ENVIRONMENT: ', JSON.stringify(process.env));
  let config = getConfig();
  if (config.start) {
    init({start: false});
    setTimeout(() => {
      init(config);
    }, 2000);
  }
  console.log(`WEBUI PORT: ${port}`);
  console.log(`WEBUI HOST: ${host}`);
})


function getConfig() {
  let config = {
    token: '',
    start: false
  };
  try {
    const json = JSON.parse(fs.readFileSync(configpath));
    config = json;
  } catch(e) {
    console.log('CONFIG: No pre-existing config file found.');
  }
  return config;
}

function init(config) {

  tunnel.token = config.token;
  try {
    if (config.start) {

      let additionalArgs = { }

      if (process.env.METRICS_ENABLE === 'true') {
        additionalArgs.metrics = process.env.METRICS_PORT;
      }

      if ('EDGE_BIND_ADDRESS' in process.env) {
        additionalArgs.edgeBindAddress = process.env.EDGE_BIND_ADDRESS;
      }

      if ('GRACE_PERIOD' in process.env) {
        additionalArgs.gracePeriod = process.env.GRACE_PERIOD;
      }

      if ('REGION' in process.env) {
        additionalArgs.region = process.env.REGION;
      }

      if ('RETRIES' in process.env) {
        additionalArgs.retries = process.env.RETRIES;
      }

      if ('EDGE_IP_VERSION' in process.env) {
        additionalArgs.edgeIpVersion = process.env.EDGE_IP_VERSION;
      }

      if ('PROTOCOL' in process.env) {
        additionalArgs.protocol = process.env.PROTOCOL;
      }

      if (fs.existsSync(cloudflaredconfigpath)) {
        additionalArgs.configPath = cloudflaredconfigpath;
      }

      console.log('ADDITIONAL ARGS: ', additionalArgs);

      tunnel.start(additionalArgs);
      console.log(`STATUS: Started`);
      console.log('-------------------------- CLOUDFLARE TUNNEL LOGS START --------------------------')
      // console.log(`Using token: ${config.token}`);
      return { ok: true };
    } else {
      tunnel.stop();
      console.log("STATUS: Stopped");
      return { ok: true };
    }
  } catch (e) {
    console.log(e);
    return { ok: false, error: getSafeErrorMessage(e) };
  }
}

function revertStartConfig() {
  try {
    const config = getConfig();
    config.start = false;
    saveConfig(config);
  } catch (e) {
    console.log(`CONFIG: Failed to persist start=false: ${getSafeErrorMessage(e)}`);
  }
}


function saveConfig(config) {
  fs.writeFileSync(configpath, JSON.stringify(config, null, 2) + "\n");
}

function isValidVersion(version) {
  return typeof version === 'string' && VERSION_PATTERN.test(version);
}

async function fetchLatestVersion() {
  try {
    const resp = await fetch('https://registry.hub.docker.com/v2/repositories/wisdomsky/cloudflared-web/tags/?page_size=100&page=1');

    if (!resp.ok) {
      throw new Error(`Docker Hub responded with status ${resp.status}`);
    }

    const image_info = await resp.json();

    const tags = image_info.results.filter(tag => tag.name !== 'latest');

    const candidate = tags[0] && tags[0].name;
    if (!isValidVersion(candidate)) {
      return null;
    }
    return candidate;
  } catch (e) {
    return null;
  }
}

async function fetchLatestAppVersion() {
  try {
    const resp = await fetch(process.env.APP_VERSION_URL || DEFAULT_APP_VERSION_URL);

    if (!resp.ok) {
      throw new Error(`App version endpoint responded with status ${resp.status}`);
    }

    const payload = await resp.json();

    let candidate;
    if (typeof payload === 'string') {
      candidate = payload;
    } else if (payload && typeof payload === 'object') {
      candidate = typeof payload.version === 'string' ? payload.version : payload.app_version;
    }

    if (typeof candidate !== 'string') {
      return null;
    }

    const trimmedCandidate = candidate.trim();
    if (!isValidVersion(trimmedCandidate)) {
      return null;
    }
    return trimmedCandidate;
  } catch (e) {
    return null;
  }
}

function getInstalledVersion() {
  try {
    // Capture stderr too: some cloudflared builds print the version there.
    const output = execSync('cloudflared -v 2>&1').toString();
    const match = output.match(/version\s+([0-9]+\.[0-9]+\.[0-9]+)/);
    if (match) {
      return match[1];
    }
  } catch (e) {
    console.log('VERSION: Failed to detect installed cloudflared version, falling back to VERSION env.');
  }
  return process.env.VERSION;
}

function detectDebianArchitecture() {
  try {
    const output = execSync('dpkg --print-architecture', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    return output || null;
  } catch (e) {
    return null;
  }
}

function getReleaseAssetName(platform = process.platform, arch = process.arch, dpkgArch) {
  if (platform !== 'linux') {
    return null;
  }

  const debianArch = dpkgArch === undefined ? detectDebianArchitecture() : dpkgArch;
  const normalizedDebianArch = typeof debianArch === 'string' ? debianArch.trim() : '';

  if (normalizedDebianArch && RELEASE_ASSETS_BY_DEBIAN_ARCH[normalizedDebianArch]) {
    return RELEASE_ASSETS_BY_DEBIAN_ARCH[normalizedDebianArch];
  }

  return RELEASE_ASSETS_BY_NODE_ARCH[arch] || null;
}

function resolveCloudflaredBinaryPath() {
  const located = execSync('command -v cloudflared').toString().trim();
  if (!located) {
    throw new Error('cloudflared binary not found in PATH.');
  }
  return fs.realpathSync(located);
}

function getSafeErrorMessage(error) {
  const message = error && error.message ? String(error.message) : 'Unknown error';
  return message.split('\n')[0].slice(0, 300);
}

async function downloadAndReplaceBinary(targetVersion, assetName) {
  const binaryPath = resolveCloudflaredBinaryPath();
  const baseUrl = (process.env.CLOUDFLARED_BASE_URL || DEFAULT_CLOUDFLARED_BASE_URL).replace(/\/+$/, '');
  const url = `${baseUrl}/${targetVersion}/${assetName}`;

  console.log(`UPDATE: Downloading cloudflared ${targetVersion} from ${url}`);

  const resp = await fetch(url);
  if (!resp.ok) {
    throw new Error(`Failed to download cloudflared ${targetVersion} (HTTP ${resp.status}).`);
  }

  const buffer = Buffer.from(await resp.arrayBuffer());
  if (buffer.length === 0) {
    throw new Error(`Downloaded cloudflared ${targetVersion} is empty.`);
  }

  const tmpPath = `${binaryPath}.update-${Date.now()}`;

  try {
    fs.writeFileSync(tmpPath, buffer, { mode: 0o755 });
    fs.chmodSync(tmpPath, 0o755);
    fs.renameSync(tmpPath, binaryPath);
  } catch (e) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch (cleanupError) {}
    throw e;
  }

  return binaryPath;
}