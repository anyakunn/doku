/*
 * Sandbox CLI server: PTY shells behind an HTTP API, with an xterm.js view of
 * each shell that Playwright Chromium can screenshot.
 *
 *   GET    /health
 *   POST   /sessions                 { id, workspace? } -> { id, viewUrl }   (idempotent)
 *   POST   /sessions/:id/exec        { command, timeoutMs? } -> NDJSON output/exit events
 *   GET    /sessions/:id/screenshot  -> image/png
 *   DELETE /sessions/:id
 *   GET    /term/:id?k=<viewKey>     read-only xterm.js page (WebSocket /sessions/:id/ws)
 *
 * The shell is a real bash process. Isolation comes from the container this
 * server runs in (see Dockerfile); never run it directly on a host you care about.
 */
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import pty from "node-pty";
import { WebSocketServer } from "ws";

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "0.0.0.0";
const TOKEN = process.env.SANDBOX_TOKEN;
const WORK_ROOT = process.env.WORK_ROOT || "/workspace";
const MAX_SESSIONS = Number(process.env.MAX_SESSIONS || 16);
const MAX_LIFETIME_MS = Number(process.env.MAX_LIFETIME_MS || 15 * 60_000);
const IDLE_MS = Number(process.env.IDLE_MS || 120_000);
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 300_000;
const MAX_BODY_BYTES = 1_000_000;
const REPLAY_CHARS = 200_000;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;

if (!TOKEN) {
  console.error("SANDBOX_TOKEN is required.");
  process.exit(1);
}

const require = createRequire(import.meta.url);
const ASSETS = {
  "/assets/xterm.js": { file: require.resolve("@xterm/xterm/lib/xterm.js"), type: "text/javascript" },
  "/assets/xterm.css": { file: require.resolve("@xterm/xterm/css/xterm.css"), type: "text/css" },
};

const sessions = new Map();
let browserPromise = null;

const digest = (value) => createHash("sha256").update(value).digest();
const sameSecret = (a, b) => timingSafeEqual(digest(a), digest(b));

function authorized(req) {
  const header = req.headers.authorization || "";
  return header.startsWith("Bearer ") && sameSecret(header.slice(7), TOKEN);
}

function send(res, status, body, type = "application/json") {
  const payload = type === "application/json" ? JSON.stringify(body) : body;
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(payload);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error("Body too large"), { status: 413 });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return body && typeof body === "object" ? body : {};
  } catch {
    throw Object.assign(new Error("Body must be JSON"), { status: 400 });
  }
}

async function createSession(id, workspace) {
  const cwd = path.join(WORK_ROOT, workspace);
  const scratch = path.join(os.tmpdir(), "sandbox-" + id);
  await mkdir(cwd, { recursive: true });
  await mkdir(scratch, { recursive: true });

  // --noediting keeps readline from echoing input, so `stty -echo` silences the commands we type.
  const shell = pty.spawn("bash", ["--noprofile", "--norc", "--noediting"], {
    name: "xterm-256color",
    cols: 120,
    rows: 30,
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      TERM: "xterm-256color",
      LANG: "C.UTF-8",
      PS1: "",
      PS2: "",
      CI: "true",
      DEBIAN_FRONTEND: "noninteractive",
    },
  });

  const session = {
    id,
    shell,
    scratch,
    viewKey: randomBytes(16).toString("hex"),
    replay: "",
    viewers: new Set(),
    listener: null,
    busy: false,
    closed: false,
    idleTimer: null,
    lifeTimer: setTimeout(() => destroySession(session), MAX_LIFETIME_MS),
  };

  shell.onData((data) => {
    session.listener?.onData(data);
  });
  shell.onExit(({ exitCode }) => {
    session.listener?.onExit(exitCode);
    destroySession(session);
  });
  shell.write("stty -echo\n");

  sessions.set(id, session);
  touch(session);
  return session;
}

function touch(session) {
  clearTimeout(session.idleTimer);
  session.idleTimer = setTimeout(() => {
    if (session.busy) touch(session);
    else destroySession(session);
  }, IDLE_MS);
}

function destroySession(session) {
  if (session.closed) return;
  session.closed = true;
  clearTimeout(session.idleTimer);
  clearTimeout(session.lifeTimer);
  sessions.delete(session.id);
  try {
    session.shell.kill("SIGKILL");
  } catch {}
  for (const socket of session.viewers) socket.close();
  rm(session.scratch, { recursive: true, force: true }).catch(() => {});
}

function show(session, text) {
  if (!text) return;
  session.replay = (session.replay + text).slice(-REPLAY_CHARS);
  for (const socket of session.viewers) if (socket.readyState === socket.OPEN) socket.send(text);
}

/*
 * Runs one command by sourcing it from a file, so a syntax error cannot leave
 * the shell waiting for more input and `cd`/exports persist between commands.
 * Output is the text between two markers; the markers are typed in two halves
 * so a stray echo of the typed line can never be mistaken for them.
 */
async function exec(session, command, timeoutMs, res) {
  const nonce = randomBytes(8).toString("hex");
  const begin = "__SBX_B_" + nonce + "__";
  const end = "__SBX_E_" + nonce + "__";
  const script = path.join(session.scratch, "cmd-" + nonce + ".sh");
  await writeFile(script, command + "\n", { mode: 0o600 });

  session.busy = true;
  touch(session);
  res.writeHead(200, { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" });
  const emit = (event) => res.write(JSON.stringify(event) + "\n");
  show(session, "\x1b[2m$ " + command.replace(/\n/g, "\r\n  ") + "\x1b[0m\r\n");

  await new Promise((resolve) => {
    let buffer = "";
    let started = false;
    let finished = false;

    const finish = (event) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      session.listener = null;
      session.busy = false;
      res.off("close", onClose);
      rm(script, { force: true }).catch(() => {});
      if (!res.writableEnded) {
        emit(event);
        res.end();
      }
      resolve();
    };

    const output = (text) => {
      if (!text) return;
      show(session, text);
      emit({ type: "output", data: text });
    };

    const onClose = () => {
      if (finished) return;
      finish({ type: "exit", code: null });
      destroySession(session);
    };

    const timer = setTimeout(() => {
      finish({ type: "exit", code: 124, timedOut: true });
      destroySession(session);
    }, timeoutMs);

    res.on("close", onClose);

    session.listener = {
      onData(data) {
        buffer += data;
        if (!started) {
          const at = buffer.indexOf(begin);
          if (at === -1) {
            buffer = buffer.slice(-begin.length);
            return;
          }
          const lineEnd = buffer.indexOf("\n", at);
          if (lineEnd === -1) return;
          buffer = buffer.slice(lineEnd + 1);
          started = true;
        }
        const at = buffer.indexOf(end);
        if (at === -1) {
          const keep = end.length + 2;
          if (buffer.length > keep) {
            output(buffer.slice(0, buffer.length - keep));
            buffer = buffer.slice(buffer.length - keep);
          }
          return;
        }
        const lineEnd = buffer.indexOf("\n", at);
        if (lineEnd === -1) return;
        output(buffer.slice(0, at).replace(/\r?\n$/, ""));
        show(session, "\r\n");
        const code = Number.parseInt(buffer.slice(at + end.length, lineEnd), 10);
        finish({ type: "exit", code: Number.isNaN(code) ? null : code });
      },
      onExit(exitCode) {
        if (started) output(buffer.replace(end, ""));
        finish({ type: "exit", code: exitCode });
      },
    };

    const half = (marker) => '"' + marker.slice(0, 8) + '" "' + marker.slice(8) + '"';
    session.shell.write(
      "printf '\\n%s%s\\n' " + half(begin) + "; source '" + script + "'; printf '\\n%s%s%s\\n' " + half(end) + ' "$?"\n'
    );
  });
  touch(session);
}

function termPage(session) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Sandbox terminal</title>
<link rel="stylesheet" href="/assets/xterm.css">
<style>html,body{margin:0;height:100%;background:#0f0f0f}#term{padding:12px}</style>
</head>
<body>
<div id="term"></div>
<script src="/assets/xterm.js"></script>
<script>
  const term = new Terminal({ cols: 120, rows: 30, disableStdin: true, cursorBlink: false, fontSize: 13,
    theme: { background: "#0f0f0f", foreground: "#ededed" } });
  term.open(document.getElementById("term"));
  const scheme = location.protocol === "https:" ? "wss://" : "ws://";
  const socket = new WebSocket(scheme + location.host + "/sessions/${session.id}/ws?k=${session.viewKey}");
  socket.onmessage = (event) => term.write(event.data, () => { window.__painted = Date.now(); });
  socket.onopen = () => { window.__ready = true; };
</script>
</body>
</html>`;
}

async function screenshot(session) {
  if (!browserPromise) {
    browserPromise = import("playwright").then(({ chromium }) => chromium.launch());
    browserPromise.catch(() => {
      browserPromise = null;
    });
  }
  const browser = await browserPromise;
  const page = await browser.newPage({ viewport: { width: 1040, height: 560 } });
  try {
    await page.goto("http://127.0.0.1:" + PORT + "/term/" + session.id + "?k=" + session.viewKey);
    await page.waitForFunction(() => window.__ready === true, null, { timeout: 10_000 });
    await page.waitForTimeout(250);
    return await page.screenshot({ type: "png" });
  } finally {
    await page.close();
  }
}

const viewKeyMatches = (session, url) => {
  const key = url.searchParams.get("k") || "";
  return Boolean(key) && sameSecret(key, session.viewKey);
};

async function handle(req, res) {
  const url = new URL(req.url, "http://sandbox");
  const parts = url.pathname.split("/").filter(Boolean);

  if (req.method === "GET" && url.pathname === "/health") {
    return send(res, 200, { ok: true, sessions: sessions.size });
  }

  if (req.method === "GET" && ASSETS[url.pathname]) {
    const asset = ASSETS[url.pathname];
    res.writeHead(200, { "Content-Type": asset.type, "Cache-Control": "public, max-age=86400" });
    return res.end(await readFile(asset.file));
  }

  if (req.method === "GET" && parts[0] === "term" && parts.length === 2) {
    const session = sessions.get(parts[1]);
    if (!session || !viewKeyMatches(session, url)) return send(res, 404, { error: "Not found" });
    return send(res, 200, termPage(session), "text/html; charset=utf-8");
  }

  if (!authorized(req)) return send(res, 401, { error: "Unauthorized" });

  if (req.method === "POST" && url.pathname === "/sessions") {
    const body = await readJson(req);
    const id = typeof body.id === "string" ? body.id : randomBytes(8).toString("hex");
    const workspace = typeof body.workspace === "string" ? body.workspace : id;
    if (!ID_PATTERN.test(id) || !ID_PATTERN.test(workspace)) return send(res, 400, { error: "Invalid id" });

    let session = sessions.get(id);
    if (!session) {
      if (sessions.size >= MAX_SESSIONS) return send(res, 429, { error: "Too many sessions" });
      session = await createSession(id, workspace);
    }
    return send(res, 200, { id, viewUrl: "/term/" + id + "?k=" + session.viewKey });
  }

  if (parts[0] === "sessions" && parts.length >= 2) {
    const session = sessions.get(parts[1]);
    if (!session) return send(res, 404, { error: "No such session" });

    if (req.method === "DELETE" && parts.length === 2) {
      destroySession(session);
      return send(res, 200, { ok: true });
    }

    if (req.method === "POST" && parts[2] === "exec" && parts.length === 3) {
      const body = await readJson(req);
      if (typeof body.command !== "string" || !body.command.trim()) {
        return send(res, 400, { error: "command is required" });
      }
      if (session.busy) return send(res, 409, { error: "Session is busy" });
      const requested = Number.isInteger(body.timeoutMs) ? body.timeoutMs : DEFAULT_TIMEOUT_MS;
      const timeoutMs = Math.min(Math.max(requested, 1000), MAX_TIMEOUT_MS);
      return exec(session, body.command, timeoutMs, res);
    }

    if (req.method === "GET" && parts[2] === "screenshot" && parts.length === 3) {
      try {
        const image = await screenshot(session);
        res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
        return res.end(image);
      } catch (error) {
        return send(res, 501, { error: "Screenshot unavailable: " + error.message });
      }
    }
  }

  return send(res, 404, { error: "Not found" });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((error) => {
    if (res.headersSent) res.end();
    else send(res, error.status || 500, { error: error.status ? error.message : "Sandbox error" });
  });
});

const sockets = new WebSocketServer({ noServer: true });

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, "http://sandbox");
  const parts = url.pathname.split("/").filter(Boolean);
  const session = parts[0] === "sessions" && parts[2] === "ws" && parts.length === 3 ? sessions.get(parts[1]) : null;
  if (!session || !viewKeyMatches(session, url)) {
    socket.destroy();
    return;
  }
  sockets.handleUpgrade(req, socket, head, (client) => {
    session.viewers.add(client);
    client.on("close", () => session.viewers.delete(client));
    client.on("error", () => session.viewers.delete(client));
    if (session.replay) client.send(session.replay);
  });
});

const shutdown = async () => {
  for (const session of [...sessions.values()]) destroySession(session);
  if (browserPromise) await browserPromise.then((browser) => browser.close()).catch(() => {});
  server.close(() => process.exit(0));
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

server.listen(PORT, HOST, () => {
  console.log("Sandbox listening on " + HOST + ":" + PORT);
});
