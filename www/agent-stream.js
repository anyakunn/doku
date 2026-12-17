/*
 * AgentStream: client for the bridge's event stream.
 *
 * Normalized events (every event may carry `agent`, default "main"):
 *   { type: "step", id, status: "pending" | "running" | "done" | "failed", label }
 *   { type: "file", id, verb, path, added, removed }
 *   { type: "reasoning", delta }
 *   { type: "text", delta }
 *   { type: "subagent", id, parent, status: "start" | "done" | "failed", task }
 *   { type: "terminal", id, phase: "start" | "output" | "exit", command, data, code }
 *   { type: "error", message }
 *   { type: "done" }
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.AgentStream = api;
})(typeof self !== "undefined" ? self : globalThis, function () {
  "use strict";

  const THINK_TAGS = ["think", "thinking"];

  async function* readChunks(body) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        if (text) yield text;
      }
      const tail = decoder.decode();
      if (tail) yield tail;
    } finally {
      reader.cancel().catch(() => {});
    }
  }

  async function* parseSSE(chunks) {
    let buffer = "";
    let event = "message";
    let data = [];

    const takeMessage = () => {
      const message = data.length ? { event, data: data.join("\n") } : null;
      event = "message";
      data = [];
      return message;
    };

    const readLine = (line) => {
      if (line[0] === ":") return;
      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? "" : line.slice(colon + 1);
      if (value[0] === " ") value = value.slice(1);
      if (field === "event") event = value;
      else if (field === "data") data.push(value);
    };

    for await (const chunk of chunks) {
      buffer += chunk;
      for (;;) {
        const match = /\r\n|\n|\r/.exec(buffer);
        if (!match) break;
        // A trailing "\r" may be the first half of "\r\n" split across chunks.
        if (match[0] === "\r" && match.index === buffer.length - 1) break;
        const line = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        if (line === "") {
          const message = takeMessage();
          if (message) yield message;
        } else {
          readLine(line);
        }
      }
    }

    const rest = buffer.replace(/\r$/, "");
    if (rest) readLine(rest);
    const message = takeMessage();
    if (message) yield message;
  }

  async function* parseNDJSON(chunks) {
    let buffer = "";
    for await (const chunk of chunks) {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) if (line.trim()) yield JSON.parse(line);
    }
    if (buffer.trim()) yield JSON.parse(buffer);
  }

  /*
   * Splits streamed text into visible text and <think>...</think> reasoning.
   * Tags may be cut anywhere across chunk boundaries, so a suffix that could
   * still grow into a tag is held back until the next chunk decides it.
   */
  function createThinkSplitter(tags = THINK_TAGS) {
    const openers = tags.map((tag) => ({ marker: "<" + tag + ">", close: "</" + tag + ">" }));
    let pending = "";
    let closing = null;
    let trimNext = false;

    const emit = (out, text) => {
      if (trimNext) {
        text = text.replace(/^\s+/, "");
        if (!text) return;
        trimNext = false;
      }
      if (text) out.push({ type: closing ? "reasoning" : "text", delta: text });
    };

    const heldBack = (text, markers) => {
      const lower = text.toLowerCase();
      let keep = 0;
      for (const marker of markers) {
        const max = Math.min(marker.length - 1, lower.length);
        for (let size = max; size > keep; size--) {
          if (marker.startsWith(lower.slice(lower.length - size))) {
            keep = size;
            break;
          }
        }
      }
      return keep;
    };

    return {
      push(chunk) {
        const out = [];
        pending += chunk;
        for (;;) {
          const lower = pending.toLowerCase();
          let index = -1;
          let found = null;
          if (closing) {
            index = lower.indexOf(closing);
            found = { marker: closing, close: null };
          } else {
            for (const opener of openers) {
              const at = lower.indexOf(opener.marker);
              if (at !== -1 && (index === -1 || at < index)) {
                index = at;
                found = opener;
              }
            }
          }
          if (index === -1) break;
          emit(out, pending.slice(0, index));
          pending = pending.slice(index + found.marker.length);
          closing = found.close;
          trimNext = true;
        }
        const markers = closing ? [closing] : openers.map((opener) => opener.marker);
        const keep = heldBack(pending, markers);
        emit(out, pending.slice(0, pending.length - keep));
        pending = pending.slice(pending.length - keep);
        return out;
      },
      flush() {
        const out = [];
        emit(out, pending);
        pending = "";
        return out;
      },
    };
  }

  async function* normalize(events) {
    const splitters = new Map();
    const splitterFor = (agent) => {
      if (!splitters.has(agent)) splitters.set(agent, createThinkSplitter());
      return splitters.get(agent);
    };
    const drain = function* (agent) {
      const splitter = splitters.get(agent);
      if (!splitter) return;
      for (const piece of splitter.flush()) yield { ...piece, agent };
    };

    for await (const raw of events) {
      if (!raw || typeof raw.type !== "string") continue;
      const event = raw.type === "reply" ? { type: "text", delta: raw.text, agent: raw.agent } : raw;
      const agent = event.agent || "main";

      if (event.type === "text") {
        if (typeof event.delta !== "string") continue;
        for (const piece of splitterFor(agent).push(event.delta)) yield { ...piece, agent };
        continue;
      }
      if (event.type === "subagent" && event.status !== "start") yield* drain(event.id);
      if (event.type === "done" || event.type === "error") {
        for (const key of splitters.keys()) yield* drain(key);
      }
      yield { ...event, agent };
    }
    for (const key of splitters.keys()) yield* drain(key);
  }

  function decode(response) {
    const chunks = readChunks(response.body);
    const type = response.headers.get("content-type") || "";
    if (!type.includes("text/event-stream")) return parseNDJSON(chunks);
    return (async function* () {
      for await (const message of parseSSE(chunks)) {
        let payload;
        try {
          payload = JSON.parse(message.data);
        } catch {
          continue;
        }
        if (!payload || typeof payload !== "object") continue;
        yield message.event === "message" ? payload : { ...payload, type: message.event };
      }
    })();
  }

  const joinUrl = (base, path) => String(base).replace(/\/+$/, "") + "/" + path;

  function bridgeHeaders(options) {
    const headers = {};
    if (options.bridgeToken) headers["X-Bridge-Token"] = options.bridgeToken;
    if (options.modelEndpoint) headers["X-Model-Endpoint"] = options.modelEndpoint;
    if (options.apiKey) headers["X-Model-Key"] = options.apiKey;
    return headers;
  }

  async function failure(response, fallback) {
    let detail = "";
    try {
      const body = await response.json();
      detail = body && typeof body.error === "string" ? body.error : "";
    } catch {}
    return new Error(detail || fallback + " (" + response.status + ")");
  }

  async function* connect(options) {
    const response = await fetch(joinUrl(options.endpoint, "agent"), {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream", ...bridgeHeaders(options) },
      body: JSON.stringify({
        prompt: options.prompt,
        model: options.model,
        session: options.session,
        messages: options.messages || [],
      }),
      signal: options.signal,
    });
    if (!response.ok || !response.body) throw await failure(response, "Agent request failed");
    yield* normalize(decode(response));
  }

  async function listModels(options) {
    const response = await fetch(joinUrl(options.endpoint, "models"), {
      headers: bridgeHeaders(options),
      signal: options.signal,
    });
    if (!response.ok) throw await failure(response, "Could not load models");
    const body = await response.json();
    return Array.isArray(body.models) ? body.models.filter((id) => typeof id === "string") : [];
  }

  async function health(options) {
    const response = await fetch(joinUrl(options.endpoint, "health"), { signal: options.signal });
    if (!response.ok) throw await failure(response, "Bridge is unreachable");
    return response.json();
  }

  return { connect, listModels, health, normalize, parseSSE, parseNDJSON, createThinkSplitter };
});
