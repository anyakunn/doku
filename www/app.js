/*
 * The frontend only renders agent events; it never runs commands itself.
 * Settings holds the bridge URL (AGENT_ENDPOINT) plus the model endpoint, key
 * and model. With no bridge URL a built-in mock stream runs instead.
 */
const CONFIG_KEY = "agentic-studio:config";
const SECRETS_KEY = "agentic-studio:secrets";

const $ = (id) => document.getElementById(id);
const form = $("composer");
const input = $("prompt");
const sendBtn = $("send");
const log = $("log");
const statusEl = $("status");
const sessionsEl = $("sessions");
const scroller = $("scroll");
const modelSelect = $("model");
const settings = $("settings");

function readStore(name, key) {
  try {
    return JSON.parse(window[name].getItem(key)) || {};
  } catch {
    return {};
  }
}

function writeStore(name, key, value) {
  try {
    window[name].setItem(key, JSON.stringify(value));
  } catch {}
}

const config = {
  bridge: "",
  modelEndpoint: "",
  model: "",
  models: [],
  bridgeToken: "",
  apiKey: "",
  ...readStore("localStorage", CONFIG_KEY),
  ...readStore("sessionStorage", SECRETS_KEY),
};

function saveConfig() {
  const { bridge, modelEndpoint, model, models, bridgeToken, apiKey } = config;
  writeStore("localStorage", CONFIG_KEY, { bridge, modelEndpoint, model, models });
  writeStore("sessionStorage", SECRETS_KEY, { bridgeToken, apiKey });
}

let busy = false;
let controller = null;
let bridgeState = config.bridge ? "unknown" : "mock";
let current = null;
let sessions = [
  { id: "s1", name: "my-app", ago: "2m ago" },
  { id: "s2", name: "data-pipeline", ago: "1h ago" },
  { id: "s3", name: "website-redesign", ago: "3h ago" },
].map((session) => ({ ...session, messages: [], node: null }));

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function renderSessions() {
  sessionsEl.replaceChildren(
    ...sessions.map((s) => {
      const li = el("li");
      const btn = el("button", "nav-item" + (s === current ? " active" : ""));
      btn.type = "button";
      btn.innerHTML =
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="5" y="3" width="14" height="18" rx="2"/><path d="M12 8v.01M12 12v.01M12 16v.01"/></svg>';
      btn.append(el("span", "name", s.name), el("time", "", s.ago));
      btn.addEventListener("click", () => openSession(s));
      li.append(btn);
      return li;
    })
  );
}

function sessionNode(session) {
  if (!session.node) session.node = el("div", "session-log");
  return session.node;
}

function openSession(session) {
  if (busy) return;
  current = session;
  log.replaceChildren(...(session ? [sessionNode(session)] : []));
  renderSessions();
  document.body.classList.remove("nav-open");
  input.focus();
}

function renderStatus() {
  const states = {
    mock: ["Mock mode", "mock"],
    ok: ["Connected", ""],
    offline: ["Bridge offline", "off"],
    unknown: ["Connecting", "mock"],
  };
  const [label, className] = busy ? ["Working", "busy"] : states[bridgeState];
  statusEl.textContent = label;
  statusEl.className = "status" + (className ? " " + className : "");
}

async function checkBridge() {
  if (!config.bridge) {
    bridgeState = "mock";
  } else {
    bridgeState = "unknown";
    renderStatus();
    try {
      await AgentStream.health({ endpoint: config.bridge });
      bridgeState = "ok";
    } catch {
      bridgeState = "offline";
    }
  }
  renderStatus();
}

function renderModels() {
  const ids = config.bridge ? [...new Set([config.model, ...config.models].filter(Boolean))] : [];
  if (!ids.length) {
    modelSelect.replaceChildren(new Option(config.bridge ? "No model set" : "Mock agent", ""));
  } else {
    modelSelect.replaceChildren(...ids.map((id) => new Option(id, id, false, id === config.model)));
  }
  modelSelect.disabled = ids.length < 2;
}

function setBusy(value) {
  busy = value;
  renderStatus();
  sendBtn.classList.toggle("stop", value);
  sendBtn.setAttribute("aria-label", value ? "Stop" : "Send");
  sendBtn.disabled = !value && !input.value.trim();
}

/* Keep the log pinned to the bottom while it grows, unless the reader scrolled up. */
let pinned = true;
scroller.addEventListener("scroll", () => {
  pinned = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
});
new ResizeObserver(() => {
  if (pinned) scroller.scrollTop = scroller.scrollHeight;
}).observe(log);

const stripAnsi = (text) => text.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)/g, "");

function createTerminal() {
  const node = el("div", "term");
  const head = el("div", "term-head");
  const title = el("span", "term-title", "bash");
  const code = el("span", "term-code");
  const body = el("div", "term-body");
  head.append(el("span", "mark"), title, code);
  node.append(head, body);

  let write;
  const mount = () => {
    if (typeof window.Terminal !== "function") {
      const pre = el("pre");
      body.append(pre);
      write = (data) => pre.append(stripAnsi(data).replace(/\r/g, ""));
      return;
    }
    const term = new window.Terminal({
      convertEol: true,
      disableStdin: true,
      cursorBlink: false,
      cursorInactiveStyle: "none",
      fontFamily: '"Geist Mono", ui-monospace, monospace',
      fontSize: 13,
      rows: 2,
      cols: 80,
      scrollback: 2000,
      theme: { background: "#0f0f0f", foreground: "#ededed", cursor: "#0f0f0f", selectionBackground: "#3a3a3a" },
    });
    const fit = window.FitAddon ? new window.FitAddon.FitAddon() : null;
    if (fit) term.loadAddon(fit);
    term.open(body);

    const resize = () => {
      const buffer = term.buffer.active;
      const used = buffer.baseY + buffer.cursorY + (buffer.cursorX > 0 ? 1 : 0);
      const rows = Math.min(Math.max(used, 1), 14);
      const proposed = fit && fit.proposeDimensions();
      const cols = proposed && proposed.cols >= 20 ? proposed.cols : term.cols;
      if (cols !== term.cols || rows !== term.rows) term.resize(cols, rows);
    };
    new ResizeObserver(resize).observe(body);
    write = (data) => term.write(data, resize);
  };

  return {
    node,
    mount,
    start(command) {
      head.dataset.state = "running";
      title.textContent = command.split("\n")[0];
      code.textContent = "";
      write("\x1b[2m$ " + command + "\x1b[0m\n");
    },
    output(data) {
      write(data);
    },
    exit(exitCode) {
      head.dataset.state = exitCode === 0 ? "done" : "failed";
      code.textContent = exitCode == null ? "interrupted" : "exit " + exitCode;
    },
    stop() {
      if (head.dataset.state === "running") head.dataset.state = "failed";
    },
  };
}

/* A lane is one agent's chronological column: steps, reasoning, terminals, text, sub-agents. */
function createLane(container, lanes) {
  const steps = new Map();
  const subs = new Map();
  let last = null;
  let activeTerm = null;

  const add = (kind, node, extra) => {
    if (last && last.kind === "think") {
      last.node.open = false;
      last.summary.textContent = "Thought";
    }
    container.append(node);
    last = { kind, node, ...extra };
    return last;
  };

  return {
    step(event) {
      let row = steps.get(event.id);
      if (!row) {
        row = el("div", "step");
        row.append(el("span", "mark"), el("span", "label"));
        steps.set(event.id, row);
        add("step", row);
      }
      row.dataset.state = event.status;
      if (event.label) row.querySelector(".label").textContent = event.label;
    },
    file(event) {
      const chip = el("div", "chip");
      chip.append(
        el("span", "verb", event.verb || "Editing"),
        el("span", "", event.path),
        el("span", "add", "+" + (event.added || 0)),
        el("span", "del", "\u2212" + (event.removed || 0))
      );
      const row = steps.get(event.id);
      if (row) row.after(chip);
      else add("file", chip);
    },
    reasoning(delta) {
      if (!last || last.kind !== "think") {
        const details = el("details", "think");
        const summary = el("summary", "", "Thinking");
        const body = el("div", "think-body");
        details.open = true;
        details.append(summary, body);
        add("think", details, { summary, body });
      }
      last.body.append(delta);
    },
    text(delta) {
      if (!last || last.kind !== "text") add("text", el("p", "reply"));
      last.node.append(delta);
    },
    note(text, className) {
      add("note", el("p", "note" + (className ? " " + className : ""), text));
    },
    terminal(event) {
      if (event.phase === "start") {
        if (!last || last.kind !== "term") {
          const term = createTerminal();
          add("term", term.node, { term });
          term.mount();
        }
        activeTerm = last.term;
        activeTerm.start(event.command || "");
      } else if (activeTerm && event.phase === "output") {
        activeTerm.output(event.data || "");
      } else if (activeTerm && event.phase === "exit") {
        activeTerm.exit(event.code);
      }
    },
    subagent(event) {
      if (event.status === "start") {
        const card = el("div", "sub");
        const head = el("div", "sub-head");
        const body = el("div", "lane");
        head.dataset.state = "running";
        head.append(el("span", "mark"), el("span", "who", "Sub-agent"), el("span", "task", event.task || ""));
        card.append(head, body);
        add("sub", card);
        const lane = createLane(body, lanes);
        lanes.set(event.id, lane);
        subs.set(event.id, { head, lane });
        return;
      }
      const sub = subs.get(event.id);
      if (!sub) return;
      sub.head.dataset.state = event.status === "done" ? "done" : "failed";
      sub.lane.finish();
    },
    finish() {
      for (const row of steps.values()) if (row.dataset.state === "running") row.dataset.state = "failed";
      for (const sub of subs.values()) {
        if (sub.head.dataset.state === "running") sub.head.dataset.state = "failed";
        sub.lane.finish();
      }
      if (activeTerm) activeTerm.stop();
      if (last && last.kind === "think") {
        last.node.open = false;
        last.summary.textContent = "Thought";
      }
    },
  };
}

function createRun(prompt) {
  const run = el("section", "run");
  const body = el("div", "lane");
  const cursor = el("div", "cursor");
  cursor.setAttribute("aria-hidden", "true");
  run.append(el("p", "run-prompt", prompt), body, cursor);
  sessionNode(current).append(run);
  pinned = true;

  const lanes = new Map();
  const main = createLane(body, lanes);
  lanes.set("main", main);
  let reply = "";

  return {
    handle(event) {
      const lane = lanes.get(event.agent) || main;
      if (event.type === "step") lane.step(event);
      else if (event.type === "file") lane.file(event);
      else if (event.type === "reasoning") lane.reasoning(event.delta || "");
      else if (event.type === "text") {
        lane.text(event.delta || "");
        if (lane === main) reply += event.delta || "";
      } else if (event.type === "terminal") lane.terminal(event);
      else if (event.type === "subagent") (lanes.get(event.parent) || main).subagent(event);
      else if (event.type === "error") main.note("Something went wrong: " + (event.message || "unknown error"), "error");
    },
    note(text) {
      main.note(text);
    },
    finish() {
      main.finish();
      cursor.remove();
    },
    get reply() {
      return reply.trim();
    },
  };
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new DOMException("Aborted", "AbortError"));
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function* mockStream(prompt, signal) {
  const pause = (ms) => sleep(ms, signal);
  const typed = async function* (type, text, agent) {
    for (let i = 0; i < text.length; i += 7) {
      yield { type, delta: text.slice(i, i + 7), agent };
      await pause(28);
    }
  };
  const shell = async function* (id, agent, command, lines, code = 0) {
    yield { type: "terminal", id, agent, phase: "start", command };
    for (const line of lines) {
      await pause(260);
      yield { type: "terminal", id, agent, phase: "output", data: line + "\n" };
    }
    yield { type: "terminal", id, agent, phase: "exit", code };
  };
  const short = prompt.slice(0, 60) + (prompt.length > 60 ? "..." : "");

  yield { type: "step", id: "analyze", status: "running", label: "Analyzing project..." };
  yield* typed("reasoning", "The request: " + short + " I should look at the project layout before changing anything.", "main");
  yield* shell("main-1", "main", "ls src/components", ["Chart.tsx  Dashboard.tsx  Sidebar.tsx  useLiveData.ts"]);
  yield { type: "step", id: "analyze", status: "done" };

  yield { type: "step", id: "plan", status: "running", label: "Planning implementation..." };
  yield* typed(
    "text",
    "<think>Dashboard.tsx owns the layout. The data hook can be tested on its own, so that part can go to a sub-agent.</think>" +
      "I'll update the dashboard layout myself and hand the hook tests to a sub-agent.",
    "main"
  );
  yield { type: "step", id: "plan", status: "done" };

  yield { type: "step", id: "work", status: "running", label: "Working on: " + short };
  yield { type: "subagent", id: "sub1", parent: "main", status: "start", task: "Add tests for the useLiveData hook" };
  yield* typed("reasoning", "Three cases matter: first payload, reconnect, and cleanup on unmount.", "sub1");
  yield* shell("sub1-1", "sub1", "npm test -- useLiveData", [
    "\x1b[32m \u2713\x1b[0m emits the first payload \x1b[2m(12 ms)\x1b[0m",
    "\x1b[32m \u2713\x1b[0m reconnects after a dropped socket \x1b[2m(41 ms)\x1b[0m",
    "\x1b[32m \u2713\x1b[0m closes the socket on unmount \x1b[2m(6 ms)\x1b[0m",
    "",
    "\x1b[1mTests:\x1b[0m \x1b[32m3 passed\x1b[0m, 3 total",
  ]);
  yield* typed("text", "All three hook tests pass.", "sub1");
  yield { type: "subagent", id: "sub1", parent: "main", status: "done" };
  await pause(500);
  yield { type: "file", id: "work", verb: "Editing", path: "src/components/Dashboard.tsx", added: 42, removed: 7 };
  await pause(900);
  yield { type: "step", id: "work", status: "done" };

  yield { type: "step", id: "run", status: "running", label: "Running npm run dev..." };
  yield* shell("main-2", "main", "npm run dev", [
    "",
    "  \x1b[32mVITE\x1b[0m ready in 312 ms",
    "  \x1b[32m\u279c\x1b[0m  Local:   \x1b[36mhttp://localhost:5173/\x1b[0m",
  ]);
  yield { type: "step", id: "run", status: "done" };

  yield* typed("text", "Done. This was a mock run. Open Settings and add your bridge URL to stream a real agent.", "main");
  yield { type: "done" };
}

async function submit() {
  const prompt = input.value.trim();
  if (!prompt || busy) return;
  if (config.bridge && !config.model) {
    openSettings("Choose a model before sending.");
    return;
  }

  if (!current) {
    current = { id: "s" + Date.now(), name: prompt.slice(0, 24), ago: "now", messages: [], node: null };
    sessions.unshift(current);
    log.replaceChildren(sessionNode(current));
    renderSessions();
  }

  input.value = "";
  autosize();
  controller = new AbortController();
  const { signal } = controller;
  setBusy(true);
  const run = createRun(prompt);
  try {
    const stream = config.bridge
      ? AgentStream.connect({
          endpoint: config.bridge,
          bridgeToken: config.bridgeToken,
          modelEndpoint: config.modelEndpoint,
          apiKey: config.apiKey,
          model: config.model,
          prompt,
          session: current.id,
          messages: current.messages,
          signal,
        })
      : AgentStream.normalize(mockStream(prompt, signal));
    for await (const event of stream) run.handle(event);
  } catch (error) {
    if (signal.aborted) run.note("Stopped.");
    else run.handle({ type: "error", message: error.message });
  } finally {
    run.finish();
    current.messages.push({ role: "user", content: prompt });
    if (run.reply) current.messages.push({ role: "assistant", content: run.reply });
    controller = null;
    setBusy(false);
    input.focus();
  }
}

function autosize() {
  input.style.height = "auto";
  input.style.height = input.scrollHeight + "px";
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  if (busy) controller.abort();
  else submit();
});

input.addEventListener("input", () => {
  autosize();
  if (!busy) sendBtn.disabled = !input.value.trim();
});

input.addEventListener("keydown", (event) => {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
    event.preventDefault();
    submit();
  }
});

modelSelect.addEventListener("change", () => {
  config.model = modelSelect.value;
  saveConfig();
});

$("new-session").addEventListener("click", () => openSession(null));

$("toggle").addEventListener("click", () => {
  const mobile = window.matchMedia("(max-width: 720px)").matches;
  document.body.classList.toggle(mobile ? "nav-open" : "nav-closed");
});

/* Settings */
const fields = {
  bridge: $("cfg-bridge"),
  bridgeToken: $("cfg-bridge-token"),
  modelEndpoint: $("cfg-endpoint"),
  apiKey: $("cfg-key"),
  model: $("cfg-model"),
};
const messageEl = $("cfg-message");
let loadedModels = [];

function setMessage(text, kind) {
  messageEl.textContent = text || "";
  messageEl.className = "dialog-message" + (kind ? " " + kind : "");
}

function fillModelList(ids) {
  $("cfg-models").replaceChildren(...ids.map((id) => new Option(id, id)));
}

function httpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href.replace(/\/+$/, "") : null;
  } catch {
    return null;
  }
}

function openSettings(message) {
  for (const [key, field] of Object.entries(fields)) field.value = config[key];
  loadedModels = config.models.slice();
  fillModelList(loadedModels);
  setMessage(message, message ? "error" : "");
  document.body.classList.remove("nav-open");
  settings.showModal();
}

$("open-settings").addEventListener("click", () => openSettings());
$("cfg-cancel").addEventListener("click", () => settings.close());

$("cfg-load").addEventListener("click", async () => {
  const endpoint = httpUrl(fields.bridge.value.trim());
  if (!endpoint) {
    setMessage("Enter the bridge URL first.", "error");
    return;
  }
  const button = $("cfg-load");
  button.disabled = true;
  setMessage("Loading models...");
  try {
    loadedModels = await AgentStream.listModels({
      endpoint,
      bridgeToken: fields.bridgeToken.value,
      modelEndpoint: fields.modelEndpoint.value.trim(),
      apiKey: fields.apiKey.value,
    });
    fillModelList(loadedModels);
    if (!fields.model.value && loadedModels.length) fields.model.value = loadedModels[0];
    setMessage(loadedModels.length + " model" + (loadedModels.length === 1 ? "" : "s") + " available.", "ok");
  } catch (error) {
    setMessage(error.message || "Could not load models.", "error");
  } finally {
    button.disabled = false;
  }
});

$("settings-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const bridgeInput = fields.bridge.value.trim();
  const endpointInput = fields.modelEndpoint.value.trim();
  const bridge = bridgeInput ? httpUrl(bridgeInput) : "";
  const modelEndpoint = endpointInput ? httpUrl(endpointInput) : "";
  if (bridge === null) return setMessage("Bridge URL must be an http(s) URL.", "error");
  if (modelEndpoint === null) return setMessage("Model endpoint must be an http(s) URL.", "error");

  Object.assign(config, {
    bridge,
    modelEndpoint,
    bridgeToken: fields.bridgeToken.value,
    apiKey: fields.apiKey.value,
    model: fields.model.value.trim(),
    models: loadedModels,
  });
  saveConfig();
  settings.close();
  renderModels();
  checkBridge();
});

renderSessions();
renderModels();
checkBridge();
