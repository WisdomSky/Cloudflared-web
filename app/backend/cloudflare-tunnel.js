/**
 MIT License

 Copyright (c) 2022 Louis Lam

 Permission is hereby granted, free of charge, to any person obtaining a copy
 of this software and associated documentation files (the "Software"), to deal
 in the Software without restriction, including without limitation the rights
 to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 copies of the Software, and to permit persons to whom the Software is
 furnished to do so, subject to the following conditions:

 The above copyright notice and this permission notice shall be included in all
 copies or substantial portions of the Software.

 THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 SOFTWARE.
*/

const childProcess = require("child_process");
const commandExistsSync = require("command-exists").sync;
const { EventEmitter } = require("node:events");

// Delay between relaunch attempts after an unexpected cloudflared exit.
const RESTART_DELAY_SECONDS = 10;

// How long to wait for cloudflared to exit on SIGINT before escalating to SIGKILL.
const STOP_KILL_TIMEOUT_MS = 5000;

// Error lines that indicate the tunnel can never connect with the current token.
const FATAL_ERROR_PATTERNS = [
    /Register tunnel error from server side/i,
    /Unauthorized/i,
    /Tunnel not found/i,
    /Invalid tunnel secret/i,
    /\binvalid token\b/i,
    /\binvalid tunnel token\b/i,
    /\btoken is invalid\b/i,
    /\bmalformed token\b/i,
    /\bfailed to (?:parse|decode|unmarshal) (?:the )?(?:tunnel )?token\b/i
];

// Known transient startup errors. They do not fail startup immediately, but
// they are reported if cloudflared never becomes ready.
const KNOWN_STARTUP_ERRORS = [
    "ERR Unable to establish connection with Cloudflare edge",
    "ERR Failed to fetch features, default to disable error",
    "ERR edge discovery: error looking up Cloudflare Edge IPs:"
];

class CloudflaredTunnel extends EventEmitter {

    constructor(cloudflaredPath = "cloudflared") {
        super();
        this.cloudflaredPath = cloudflaredPath;

        this.url = "http://localhost:80";
        this.hostname = "";
        this._stopping = false;
        this._restartTimer = null;
        this._state = "stopped";
        this._startupError = null;
        this._lastStartupError = null;
    }

    get token() {
        return this._token;
    }

    set token(token) {
        if (token && typeof token === "string") {
            token = token.trim();

            // try to strip out "cloudflared.exe service install"
            let array = token.split(" ");
            if (array.length > 1) {
                for (let i = 0; i < array.length - 1; i++) {
                    if (array[i] === "install") {
                        token = array[i + 1];
                    }
                }
            }
        }

        this._token = token;
    }

    checkInstalled() {
        return commandExistsSync(this.cloudflaredPath);
    }

    emitChange(msg, code) {
        console.log('TUNNEL: ', msg);
    }

    emitError(msg) {
        console.error('TUNNEL: ', msg);
    }

    _failStartup(message) {
        if (this._state === "error") {
            return;
        }
        if (this._state !== "starting") {
            this._lastStartupError = message;
            return;
        }

        this._startupError = message;
        this._lastStartupError = message;
        this._state = "error";
        this.emit("startupError", message);
    }

    _handleOutputLine(line, child) {
        // Ignore output from stale/old children.
        if (this.childProcess !== child) {
            return;
        }

        const trimmed = line.trim();
        if (!trimmed) {
            return;
        }

        // Ready: cloudflared registered at least one tunnel connection.
        if (/Registered tunnel connection/i.test(trimmed) || /Connection\s+\S+\s+registered/i.test(trimmed)) {
            if (this._state === "starting") {
                this._state = "running";
                this._startupError = null;
                this.emit("ready");
            }
            return;
        }

        const errMatch = trimmed.match(/(?:^|\s)ERR(?:\s+|$)(.*)$/);
        if (!errMatch) {
            return;
        }

        const detail = errMatch[1] ? errMatch[1].trim() : "";

        const isFatal = FATAL_ERROR_PATTERNS.some((pattern) => pattern.test(trimmed));
        if (isFatal) {
            const errorMatch = trimmed.match(/error="([^"]*)"/);
            let message;
            if (errorMatch && errorMatch[1].trim().length > 0) {
                const errorText = errorMatch[1].trim();
                if (/Register tunnel error from server side/i.test(trimmed)) {
                    message = "Register tunnel error: " + errorText;
                } else {
                    message = errorText;
                }
            } else if (detail) {
                message = detail;
            } else {
                message = trimmed;
            }

            if (this._state === "error") {
                // Deduplicate repeated fatal error lines.
                return;
            }
            if (this._state === "starting") {
                this._startupError = message;
                this._lastStartupError = message;
                this._state = "error";
                this.emit("startupError", message);
            } else {
                this._lastStartupError = message;
            }
            return;
        }

        if (KNOWN_STARTUP_ERRORS.some((subStr) => trimmed.includes(subStr))) {
            if (this._state === "starting") {
                this._lastStartupError = detail || trimmed;
            }
        }
    }

    _attachLineParser(child, stream) {
        let buffer = "";

        const processBuffer = (flush) => {
            let newlineIndex;
            while ((newlineIndex = buffer.indexOf("\n")) !== -1) {
                const line = buffer.slice(0, newlineIndex).replace(/\r$/, "");
                buffer = buffer.slice(newlineIndex + 1);
                this._handleOutputLine(line, child);
            }
            if (flush && buffer.length > 0) {
                const line = buffer.replace(/\r$/, "");
                buffer = "";
                this._handleOutputLine(line, child);
            }
        };

        stream.on("data", (chunk) => {
            if (this.childProcess !== child) {
                return;
            }
            buffer += chunk.toString();
            processBuffer(false);
        });

        stream.on("end", () => {
            processBuffer(true);
        });
    }

    waitForReady(timeoutMs = 10000) {
        if (this._state === "running") {
            return Promise.resolve();
        }
        if (this._state === "error") {
            return Promise.reject(new Error(this._startupError || "Cloudflared failed to start"));
        }
        if (this._state !== "starting") {
            return Promise.reject(new Error("cloudflared is not running"));
        }

        return new Promise((resolve, reject) => {
            let settled = false;
            let timer = null;

            const cleanup = () => {
                this.removeListener("ready", onReady);
                this.removeListener("startupError", onStartupError);
                this.removeListener("stopped", onStopped);
                if (timer) {
                    clearTimeout(timer);
                    timer = null;
                }
            };

            const onReady = () => {
                if (settled) {
                    return;
                }
                settled = true;
                cleanup();
                resolve();
            };

            const onStartupError = (message) => {
                if (settled) {
                    return;
                }
                settled = true;
                cleanup();
                reject(new Error(message || "Cloudflared failed to start"));
            };

            const onStopped = () => {
                if (settled) {
                    return;
                }
                settled = true;
                cleanup();
                reject(new Error(this._lastStartupError || "cloudflared is not running"));
            };

            this.on("ready", onReady);
            this.on("startupError", onStartupError);
            this.on("stopped", onStopped);

            timer = setTimeout(() => {
                if (settled) {
                    return;
                }
                settled = true;
                cleanup();
                reject(new Error(this._lastStartupError || "Timed out waiting for cloudflared to start."));
            }, timeoutMs);
        });
    }

    start(additionalArgs = {}) {
        if (this.childProcess) {
            this.emitChange("Already started");
            return;
        }

        if (!this.checkInstalled()) {
            throw new Error(`Cloudflared error: ${this.cloudflaredPath} is not found`);
        }

        if (!this.token) {
            throw new Error("Cloudflared error: Token is not set");
        }

        const args = [
            "tunnel",
            "--no-autoupdate",
        ];

        if (!!additionalArgs.configPath) {
            args.push("--config");
            args.push(additionalArgs.configPath);
        }

        if (!!additionalArgs.metrics) {
            args.push("--metrics");
            args.push(`0.0.0.0:${additionalArgs.metrics}`);
        }

        if (!!additionalArgs.edgeIpVersion) {
            args.push("--edge-ip-version");
            args.push(additionalArgs.edgeIpVersion);
        }

        if (!!additionalArgs.edgeBindAddress) {
            args.push("--edge-bind-address");
            args.push(additionalArgs.edgeBindAddress);
        }

        if (!!additionalArgs.gracePeriod) {
            args.push("--grace-period");
            args.push(additionalArgs.gracePeriod);
        }

        if (!!additionalArgs.region) {
            args.push("--region");
            args.push(additionalArgs.region);
        }

        if (!!additionalArgs.retries) {
            args.push("--retries");
            args.push(additionalArgs.retries);
        }

        if (!!additionalArgs.protocol) {
            args.push("--protocol");
            args.push(additionalArgs.protocol);
        }

        args.push("run");
        args.push("--token");
        args.push(this.token);

        console.log('EXEC COMMAND: ', args.join(' '));

        this._stopping = false;
        this._state = "starting";
        this._startupError = null;
        this._lastStartupError = null;
        this._additionalArgs = additionalArgs;
        if (this._restartTimer) {
            clearTimeout(this._restartTimer);
            this._restartTimer = null;
        }

        this.emitChange("Starting cloudflared");
        const child = childProcess.spawn(this.cloudflaredPath, args);
        this.childProcess = child;
        child.stdout.pipe(process.stdout);
        child.stderr.pipe(process.stderr);

        this._attachLineParser(child, child.stdout);
        this._attachLineParser(child, child.stderr);

        child.on("close", (code) => {
            // Ignore children that are no longer the active one (e.g. closed
            // during a stop/restart) so they cannot clobber the new child or
            // schedule an unexpected auto-restart.
            if (this.childProcess !== child) {
                return;
            }

            this.childProcess = null;
            this.emitChange("Stopped cloudflared", code);

            if (this._stopping) {
                return;
            }

            if (this._state === "starting") {
                this._failStartup(`cloudflared exited unexpectedly (code ${code})`);
            } else if (this._state === "running") {
                this._state = "stopped";
            }

            // cloudflared exits fatally when the very first edge lookup fails
            // (e.g. DNS not ready yet right after the host boots). Relaunch the
            // child process, keeping the WebUI alive, unless stop() was called.
            this.emitChange(`cloudflared exited unexpectedly (code ${code}). Restarting in ${RESTART_DELAY_SECONDS}s`);
            this._restartTimer = setTimeout(() => {
                try {
                    this.start(this._additionalArgs);
                } catch (e) {
                    this.emitError(e && e.message ? e.message : String(e));
                }
            }, RESTART_DELAY_SECONDS * 1000);
        });

        child.on("error", (err) => {
            if (this.childProcess !== child) {
                return;
            }

            let message;
            if (err && err.code === "ENOENT") {
                message = `Cloudflared error: ${this.cloudflaredPath} is not found`;
            } else if (err && err.message) {
                message = `Cloudflared error: ${err.message}`;
            } else {
                message = `Cloudflared error: ${String(err)}`;
            }

            this.emitError(message);
            if (this._state === "starting") {
                this._failStartup(message);
            }
        });
    }

    stop() {
        this.emitChange("Stopping cloudflared");
        this._stopping = true;
        this._state = "stopped";
        this.emit("stopped");
        if (this._restartTimer) {
            clearTimeout(this._restartTimer);
            this._restartTimer = null;
        }

        const child = this.childProcess;
        if (!child) {
            return Promise.resolve();
        }

        // Detach the current child right away so a new start() can spawn a
        // fresh process without waiting for this one to finish closing.
        this.childProcess = null;

        return new Promise((resolve) => {
            let settled = false;
            let killTimer = null;

            const finish = () => {
                if (settled) {
                    return;
                }
                settled = true;
                if (killTimer) {
                    clearTimeout(killTimer);
                    killTimer = null;
                }
                resolve();
            };

            // Attach the exit listeners before signalling so a fast exit
            // cannot be missed. Both events are guarded against double-resolve.
            child.once("close", finish);
            child.once("exit", finish);

            killTimer = setTimeout(() => {
                killTimer = null;
                try {
                    child.kill("SIGKILL");
                } catch (e) {
                    // Already gone.
                }
                finish();
            }, STOP_KILL_TIMEOUT_MS);

            try {
                child.kill("SIGINT");
            } catch (e) {
                finish();
            }
        });
    }
}

module.exports = {
    CloudflaredTunnel
};
