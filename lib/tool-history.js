"use strict";

// Tool, skill, and MCP telemetry derived strictly from local Claude Code and
// Codex transcripts. Prompt text, commands, arguments, full paths, URLs, and
// tool result bodies are never persisted — only counters, byte sizes, hashes
// computed in memory, and sanitized tool/skill identifiers enter SQLite.
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const { createHash } = require("node:crypto");
const { fileSignature, logIssue, originOf } = require("../providers/provider.js");
const { configuredProviders } = require("./source-config.js");
const { sourceReadFlags } = require("./source-paths.js");
const { splitLegacyLines } = require("./ledger-json.js");
const { moduleFingerprint } = require("./ledger-fingerprint.js");
const { claudeSkillEvent, codexContext, codexMessageSkillEvents } = require("./skills-transcripts.js");

function publicSessionKey(deviceId, source, session) {
  const { sessionId } = require("./session-report.js");
  return sessionId(deviceId, source, sessionId(deviceId, source, session));
}

const maxSamples = 64;
const skillScopeRequests = 8;
const dupReadMinBytes = 1024;
const compactPrevMin = 40_000;
const compactDropRatio = 0.65;
const rebuildMaxGapMs = 5 * 60_000;
const rebuildPrevMin = 30_000;
const rebuildPrevCacheShare = 0.5;
const rebuildDropCacheRatio = 0.25;
const rebuildWriteShare = 0.5;

const subagentTools = new Set(["Agent", "Task", "dispatch_agent", "invoke_subagent", "spawn_agent"]);
const agentControls = new Set(["close_agent", "followup_task", "interrupt_agent", "list_agents",
  "resume_agent", "send_input", "send_message", "wait_agent"]);
const dupReadTools = new Set(["Read", "WebFetch", "Grep", "Glob"]);
const searchTools = new Set(["Read", "Grep", "Glob", "LS", "ToolSearch", "tool_search", "exec_command", "Bash", "shell", "shell_command"]);
const editTools = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "apply_patch"]);
const validToolChars = /^[\w.:-]+$/;
const validSkillChars = /^[\p{L}\p{M}\p{N}_.:-]+$/u;

const hashHex = (value) => createHash("sha256").update(value).digest("hex");
const hashId = (value) => hashHex(value).slice(0, 24);
const nonNegInt = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0;
function timeOf(value) {
  const at = typeof value === "number" ? Math.round(value)
    : typeof value === "string" ? Date.parse(value) : NaN;
  return Math.abs(at) <= 8.64e15 ? at : NaN;
}

function localDate(time) {
  const d = new Date(time);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()]
    .map((part) => String(part).padStart(2, "0")).join("-");
}

function initToolSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tool_files (
      file_id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      signature TEXT NOT NULL,
      checked_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tool_sessions (
      file_id TEXT NOT NULL,
      source TEXT NOT NULL,
      session TEXT NOT NULL,
      first_at INTEGER NOT NULL,
      last_at INTEGER NOT NULL,
      turn1_input INTEGER,
      max_input INTEGER,
      requests INTEGER NOT NULL,
      compact_drops INTEGER NOT NULL,
      cache_rebuilds INTEGER NOT NULL,
      cache_rebuild_tokens INTEGER NOT NULL,
      model_switches INTEGER NOT NULL,
      pre_edit_search_turns INTEGER NOT NULL,
      subagent_calls INTEGER NOT NULL,
      workflow_sig TEXT,
      PRIMARY KEY(file_id, source, session)
    );
    CREATE TABLE IF NOT EXISTS tool_calls (
      file_id TEXT NOT NULL,
      source TEXT NOT NULL,
      session TEXT NOT NULL,
      day TEXT NOT NULL,
      kind TEXT NOT NULL,
      server TEXT,
      name TEXT NOT NULL,
      calls INTEGER NOT NULL,
      errors INTEGER NOT NULL,
      retry_streaks INTEGER NOT NULL,
      retry_calls INTEGER NOT NULL,
      dup_reads INTEGER NOT NULL,
      dup_bytes INTEGER NOT NULL,
      result_bytes INTEGER NOT NULL,
      image_count INTEGER NOT NULL,
      schema_loads INTEGER NOT NULL,
      assoc_requests INTEGER NOT NULL,
      assoc_input INTEGER NOT NULL,
      assoc_cache_read INTEGER NOT NULL,
      assoc_cache_write INTEGER NOT NULL,
      assoc_output INTEGER NOT NULL,
      sizes_json TEXT NOT NULL,
      PRIMARY KEY(file_id, source, session, day, kind, name)
    );
    CREATE INDEX IF NOT EXISTS tool_calls_day ON tool_calls(day, source, kind);
    CREATE INDEX IF NOT EXISTS tool_sessions_time ON tool_sessions(last_at, source);
  `);
}

function safeIdentifier(value, maxLen = 128) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen || /[\p{Cc}\p{Cf}\s/\\]/u.test(trimmed)) return null;
  if (trimmed === "." || trimmed === "..") return null;
  return trimmed;
}

function classifyToolName(rawName, inputObj, namespace) {
  if (typeof rawName !== "string") return null;
  const trimmed = rawName.trim();
  if (!trimmed || trimmed.length > 160 || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;

  const mcp = /^mcp__([a-zA-Z0-9_.-]+?)__(.+)$/.exec(trimmed);
  const scoped = /^mcp__([a-zA-Z0-9_.-]+?)(?:__)?$/.exec(namespace);
  if (mcp || scoped) {
    const server = safeIdentifier(mcp?.[1] ?? scoped[1], 80);
    const tool = safeIdentifier(mcp?.[2] ?? trimmed, 120);
    if (!server || !tool || !validToolChars.test(tool)) return null;
    return { kind: "mcp", server, name: `${server}/${tool}` };
  }

  if (trimmed === "Skill" || trimmed === "skill") {
    const rawSkill = inputObj && typeof inputObj === "object" ? (inputObj.skill ?? inputObj.name) : null;
    const safeSkill = safeIdentifier(rawSkill, 128);
    const skillName = safeSkill && validSkillChars.test(safeSkill) ? safeSkill : "unknown";
    return { kind: "skill", server: null, name: skillName };
  }

  if (subagentTools.has(trimmed) || (namespace === "collaboration" && agentControls.has(trimmed))) {
    return { kind: "subagent", server: null, name: trimmed };
  }

  if (!validToolChars.test(trimmed)) return null;
  return { kind: "builtin", server: null, name: trimmed };
}

function parseJson(text) {
  if (typeof text !== "string") return text;
  try { return JSON.parse(text); } catch { return null; }
}

function schemaDefinitions(output) {
  const decoded = parseJson(output);
  const targets = new Map();
  function add(tool, namespace) {
    const classified = classifyToolName(tool, null, namespace);
    if (classified?.kind === "mcp") targets.set(classified.name, classified);
  }
  function addDefinition(definition, namespace) {
    if (typeof definition === "string") add(definition, namespace);
    else if (definition?.type === "namespace" && Array.isArray(definition.tools)) {
      for (const tool of definition.tools) add(tool?.name, definition.name);
    } else add(definition?.name, definition?.namespace ?? namespace);
  }
  const results = Array.isArray(decoded) ? decoded : decoded?.content;
  if (Array.isArray(results)) {
    for (const block of results) {
      if (block?.type === "tool_reference") add(block.tool_name);
      else if (block?.type === "namespace" || block?.type === "function") addDefinition(block);
    }
  }
  if (Array.isArray(decoded?.tools)) {
    for (const definition of decoded.tools) addDefinition(definition);
  }
  return targets;
}

function extractResultInfo(content) {
  let bytes = 0;
  let images = 0;
  let hasher = null;
  const feed = (text) => {
    if (typeof text !== "string" || !text) return;
    bytes += Buffer.byteLength(text, "utf8");
    hasher ??= createHash("sha256");
    hasher.update(text);
  };
  function visit(part, root = false) {
    if (typeof part === "string") feed(part);
    else if (Array.isArray(part)) {
      for (const item of part) visit(item);
    } else if (!part || typeof part !== "object") return;
    else if (part.type === "image" || part.type === "input_image" || part.type === "output_image" ||
        part.source?.type === "base64") {
      images++;
    } else if (typeof part.text === "string") feed(part.text);
    else if (part.content != null) visit(part.content);
    else if (part.output != null) visit(part.output);
    else if (part.structuredContent != null) feed(JSON.stringify(part.structuredContent));
    else if (root) {
      feed(JSON.stringify(part));
    }
  }
  visit(content, true);
  const digest = bytes >= dupReadMinBytes && hasher ? hasher.digest("hex") : null;
  return { bytes, images, digest };
}

function detectCodexError(output) {
  if (Array.isArray(output)) return output.some((part) => detectCodexError(part?.text));
  if (output && typeof output === "object") {
    if (output.is_error === true || output.isError === true || output.success === false) return true;
    const code = output.metadata?.exit_code ?? output.exit_code;
    if (Number.isFinite(code) && code !== 0) return true;
  }
  if (typeof output === "string") {
    const trimmed = output.trimStart();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        const code = parsed?.metadata?.exit_code ?? parsed?.exit_code;
        if (Number.isFinite(code) && code !== 0) return true;
        if (parsed?.is_error === true) return true;
      } catch {
        // Treat as plain text output below.
      }
    }
    const exitMatch = /^(?:Process exited with code|Exit code:?)\s+(-?\d+)/i.exec(trimmed);
    if (exitMatch && Number(exitMatch[1]) !== 0) return true;
  }
  return false;
}

function addResultSize(bucket, bytes) {
  if (bytes < 0 || !Number.isFinite(bytes)) return;
  const rounded = Math.round(bytes);
  // Maintain exact top 5 largest returns.
  if (bucket.top5.length < 5 || rounded > bucket.top5[4]) {
    bucket.top5.push(rounded);
    bucket.top5.sort((a, b) => b - a);
    if (bucket.top5.length > 5) bucket.top5.length = 5;
  }
  // Exact for small returns. Above 1 KiB, group by upper bound with at most
  // 1.6% size error; every response retains its full weight across sessions.
  const width = rounded <= 1024 ? 1 : 2 ** Math.max(0, Math.floor(Math.log2(rounded)) - 6);
  const upper = Math.ceil(rounded / width) * width;
  bucket.hist.set(upper, (bucket.hist.get(upper) ?? 0) + 1);
}

function resultSizes(bucket) {
  const hist = [...bucket.hist].sort(([a], [b]) => a - b);
  const total = hist.reduce((sum, [, count]) => sum + count, 0);
  const samples = Math.min(maxSamples, total);
  const s = [];
  let cumulative = 0;
  for (const [upper, count] of hist) {
    cumulative += count;
    while (s.length < samples && (s.length + 0.5) * total / samples <= cumulative) {
      s.push(upper);
    }
  }
  return JSON.stringify({ s, top5: bucket.top5, hist });
}

function getBucket(sessionState, day, classified) {
  const key = `${day}\0${classified.kind}\0${classified.name}`;
  let bucket = sessionState.buckets.get(key);
  if (!bucket) {
    bucket = {
      day,
      kind: classified.kind,
      server: classified.server,
      name: classified.name,
      calls: 0,
      errors: 0,
      retryStreaks: 0,
      retryCalls: 0,
      dupReads: 0,
      dupBytes: 0,
      resultBytes: 0,
      imageCount: 0,
      schemaLoads: 0,
      assocRequests: 0,
      assocInput: 0,
      assocCacheRead: 0,
      assocCacheWrite: 0,
      assocOutput: 0,
      top5: [],
      hist: new Map(),
    };
    sessionState.buckets.set(key, bucket);
  }
  return bucket;
}

function newSessionState(sessionId) {
  return {
    session: sessionId,
    firstAt: Infinity,
    lastAt: 0,
    requests: [],
    callsById: new Map(),
    buckets: new Map(),
    lastErrorByTool: new Map(),
    seenDigests: new Set(),
    pendingAssoc: new Map(),
    activeSkill: null,
    selectedSkills: new Map(),
    subagentCalls: 0,
    searchTurnCount: 0,
    toolSequence: [],
    usageKeys: new Set(),
  };
}

function touchTime(sessionState, at) {
  if (!Number.isFinite(at) || at <= 0) return;
  if (at < sessionState.firstAt) sessionState.firstAt = at;
  if (at > sessionState.lastAt) sessionState.lastAt = at;
}

function registerCall(sessionState, callId, rawName, inputObj, at, namespace, { retryEvidence = true } = {}) {
  if (callId && sessionState.callsById.has(callId)) return null;
  const classified = classifyToolName(rawName, inputObj, namespace);
  if (!classified) return null;
  const validAt = Number.isFinite(at) && at > 0 ? at : sessionState.lastAt;
  if (!validAt) return null;
  touchTime(sessionState, validAt);
  const day = localDate(validAt);
  const bucket = getBucket(sessionState, day, classified);
  bucket.calls++;
  if (subagentTools.has(rawName) && classified.kind === "subagent") sessionState.subagentCalls++;

  const toolKey = `${classified.kind}\0${classified.name}`;
  const prevState = sessionState.lastErrorByTool.get(toolKey);
  if (retryEvidence && prevState?.failed) {
    bucket.retryCalls++;
    if (!prevState.inStreak) {
      bucket.retryStreaks++;
      prevState.inStreak = true;
    }
  }

  const record = {
    day,
    classified,
    toolKey,
    completed: false,
  };
  if (callId) sessionState.callsById.set(callId, record);
  if (sessionState.toolSequence.length < 64) {
    const label = classified.kind === "mcp" ? `mcp:${classified.name}`
      : classified.kind === "skill" ? `skill:${classified.name}`
        : classified.name;
    if (sessionState.toolSequence.at(-1) !== label) sessionState.toolSequence.push(label);
  }
  return record;
}

function completeCall(sessionState, callId, output, isError, definitions, options = {}) {
  const record = callId ? sessionState.callsById.get(callId) : null;
  if (!record || record.completed) return false;
  record.completed = true;
  const info = options.info === undefined ? extractResultInfo(output) : options.info;
  const bucket = getBucket(sessionState, record.day, record.classified);
  if (info) {
    bucket.resultBytes += info.bytes;
    bucket.imageCount += info.images;
    addResultSize(bucket, info.bytes);
  }

  if (!isError && (record.classified.name === "ToolSearch" || record.classified.name === "tool_search")) {
    const targets = schemaDefinitions(definitions ?? output);
    if (info?.bytes > 0 || targets.size > 0) bucket.schemaLoads++;
    for (const classified of targets.values()) {
      getBucket(sessionState, record.day, classified).schemaLoads++;
    }
  }
  if (isError) {
    bucket.errors++;
    const prev = sessionState.lastErrorByTool.get(record.toolKey);
    sessionState.lastErrorByTool.set(record.toolKey, { failed: true, inStreak: Boolean(prev?.inStreak) });
  } else {
    sessionState.lastErrorByTool.set(record.toolKey, { failed: false, inStreak: false });
  }

  const checksDup = record.classified.kind === "mcp" || dupReadTools.has(record.classified.name);
  if (checksDup && info?.digest) {
    if (sessionState.seenDigests.has(info.digest)) {
      bucket.dupReads++;
      bucket.dupBytes += info.bytes;
    } else {
      sessionState.seenDigests.add(info.digest);
    }
  }
  sessionState.pendingAssoc.set(record.toolKey, record);
  return true;
}

function buildWorkflowSignature(sessionState) {
  const seq = sessionState.toolSequence;
  if (seq.length < 3) return null;
  const unique = [...new Set(seq)];
  const hasMcp = unique.some((item) => item.startsWith("mcp:"));
  const nonTrivial = hasMcp || unique.length >= 4 || sessionState.searchTurnCount >= 6;
  if (!nonTrivial) return null;
  const parts = unique.slice(0, 6).sort();
  const label = parts.join(">").slice(0, 140);
  const sig = hashHex(label).slice(0, 16);
  return `${sig}|${label}`;
}

function finalizeSession(sessionState) {
  const requests = sessionState.requests;
  const firstAt = Number.isFinite(sessionState.firstAt) ? sessionState.firstAt : 0;
  const lastAt = sessionState.lastAt || firstAt;
  let turn1Input = null;
  let maxInput = null;
  let compactDrops = 0;
  let cacheRebuilds = 0;
  let cacheRebuildTokens = 0;
  let modelSwitches = 0;
  let prev = null;
  let editSeen = false;
  let preEditSearchTurns = 0;

  for (let i = 0; i < requests.length; i++) {
    const req = requests[i];
    const totalInput = req.uncachedInput + req.cacheRead + req.cacheWrite;
    if (turn1Input === null) turn1Input = totalInput;
    if (maxInput === null || totalInput > maxInput) maxInput = totalInput;

    if (prev) {
      const prevTotal = prev.uncachedInput + prev.cacheRead + prev.cacheWrite;
      if (prevTotal >= compactPrevMin && totalInput <= prevTotal * compactDropRatio) {
        compactDrops++;
      }
      const gapMs = (Number.isFinite(req.at) && Number.isFinite(prev.at) && req.at >= prev.at)
        ? req.at - prev.at
        : null;
      const withinCacheTtl = gapMs === null || gapMs <= rebuildMaxGapMs;
      if (withinCacheTtl &&
          prevTotal >= rebuildPrevMin &&
          prev.cacheRead >= prevTotal * rebuildPrevCacheShare &&
          req.cacheRead < prev.cacheRead * rebuildDropCacheRatio &&
          (req.cacheWrite + req.uncachedInput) >= prevTotal * rebuildWriteShare) {
        cacheRebuilds++;
        cacheRebuildTokens += req.cacheWrite + req.uncachedInput;
      }
      if (req.model && prev.model && req.model !== prev.model) {
        modelSwitches++;
      }
    }

    if (!editSeen && req.toolNames?.length) {
      if (req.toolNames.some((n) => editTools.has(n))) {
        editSeen = true;
      } else if (req.toolNames.some((n) => searchTools.has(n))) {
        preEditSearchTurns++;
      }
    }

    // Associate each distinct tool/skill once per request.
    const at = req.at || lastAt;
    if (at && req.assoc?.size) {
      const day = localDate(at);
      for (const classified of req.assoc.values()) {
        const bucket = getBucket(sessionState, day, classified);
        bucket.assocRequests++;
        bucket.assocInput += req.uncachedInput;
        bucket.assocCacheRead += req.cacheRead;
        bucket.assocCacheWrite += req.cacheWrite;
        bucket.assocOutput += req.output;
      }
    }
    prev = req;
  }

  sessionState.searchTurnCount = preEditSearchTurns;
  const finalizedPreEdit = editSeen || preEditSearchTurns >= 6 ? preEditSearchTurns : 0;
  const workflowSig = buildWorkflowSignature(sessionState);

  const buckets = [...sessionState.buckets.values()].map((b) => ({
    day: b.day,
    kind: b.kind,
    server: b.server,
    name: b.name,
    calls: b.calls,
    errors: b.errors,
    retryStreaks: b.retryStreaks,
    retryCalls: b.retryCalls,
    dupReads: b.dupReads,
    dupBytes: b.dupBytes,
    resultBytes: b.resultBytes,
    imageCount: b.imageCount,
    schemaLoads: b.schemaLoads,
    assocRequests: b.assocRequests,
    assocInput: b.assocInput,
    assocCacheRead: b.assocCacheRead,
    assocCacheWrite: b.assocCacheWrite,
    assocOutput: b.assocOutput,
    sizesJson: resultSizes(b),
  }));

  return {
    session: sessionState.session,
    firstAt,
    lastAt,
    turn1Input,
    maxInput,
    requests: requests.length,
    compactDrops,
    cacheRebuilds,
    cacheRebuildTokens,
    modelSwitches,
    preEditSearchTurns: finalizedPreEdit,
    subagentCalls: sessionState.subagentCalls,
    workflowSig,
    buckets,
  };
}

function attachPendingAssoc(sessionState, req) {
  req.assoc ??= new Map();
  for (const [toolKey, record] of sessionState.pendingAssoc) {
    if (!record.turn || !req.turn || record.turn === req.turn) {
      req.assoc.set(toolKey, record.classified);
    }
  }
  sessionState.pendingAssoc.clear();
  const activeSkill = sessionState.activeSkill;
  if (activeSkill?.turn && req.turn && activeSkill.turn !== req.turn) sessionState.activeSkill = null;
  else if (activeSkill?.remaining > 0) {
    const sk = activeSkill.classified;
    req.assoc.set(`${sk.kind}\0${sk.name}`, sk);
    activeSkill.remaining--;
  }
}

async function readJsonLines(file, onEvent) {
  let stream = fs.createReadStream(file, { flags: sourceReadFlags });
  const source = stream;
  if (file.endsWith(".zst")) {
    const unzip = zlib.createZstdDecompress();
    stream.on("error", (err) => unzip.destroy(err));
    stream = stream.pipe(unzip);
  }
  try {
    for await (const { bytes, terminated } of splitLegacyLines(stream)) {
      const line = bytes?.toString("utf8");
      if (!line?.trim()) continue;
      const event = parseJson(line);
      if (event && typeof event === "object") onEvent(event);
      else if (!terminated) throw Object.assign(new Error("Incomplete tool transcript"), { code: "ERR_AIUSAGE_TRUNCATED" });
    }
  } finally {
    stream.destroy();
    source.destroy();
  }
}

function associateInvocation(req, record) {
  req.toolNames.push(record.classified.name);
  req.assoc.set(record.toolKey, record.classified);
}

function selectSkill(state, event) {
  const record = registerCall(state, `selection:${event.id}`, "Skill", { skill: event.name }, event.time);
  if (!record) return;
  const turn = event.turn ?? state.turn;
  const selections = state.selectedSkills.get(turn) ?? new Map();
  selections.set(record.toolKey, record.classified);
  state.selectedSkills.set(turn, selections);
}

function associateSelectedSkills(state, req) {
  const selections = state.selectedSkills.get(req.turn) ?? state.selectedSkills.get(undefined);
  if (!selections) return;
  for (const [key, classified] of selections) req.assoc.set(key, classified);
  state.selectedSkills.delete(undefined);
}

async function parseClaudeTools(file) {
  const inSubagentFile = path.basename(path.dirname(file)) === "subagents";
  const fallback = inSubagentFile ? path.basename(path.dirname(path.dirname(file))) : path.basename(file, ".jsonl");
  const sessions = new Map();

  await readJsonLines(file, (event) => {
    const type = event?.type;
    // Claude keeps detailed sidechain activity in dedicated subagent files.
    // Sidechain entries in the main transcript can replay those same events.
    if ((event?.isSidechain && !inSubagentFile) || (type !== "assistant" && type !== "user")) return;
    const session = safeIdentifier(event.parentSessionId) ?? safeIdentifier(event.sessionId) ?? fallback;
    let state = sessions.get(session);
    if (!state) {
      state = newSessionState(session);
      state.claudeRequests = new Map();
      sessions.set(session, state);
    }
    const at = timeOf(event.timestamp);
    touchTime(state, at);
    const content = event.message?.content;
    if (type === "assistant") {
      const msgId = event.message?.id;
      const reqId = event.requestId;
      const key = msgId || reqId ? JSON.stringify([msgId, reqId]) : event.uuid;
      const usage = event.message?.usage;
      let req = key ? state.claudeRequests.get(key) : null;
      if (!req && usage && Number.isSafeInteger(usage.input_tokens)) {
        req = {
          at: Number.isFinite(at) ? at : state.lastAt,
          turn: event.promptId ?? state.turn,
          model: typeof event.message?.model === "string" ? event.message.model : null,
          uncachedInput: nonNegInt(usage.input_tokens),
          cacheRead: nonNegInt(usage.cache_read_input_tokens),
          cacheWrite: nonNegInt(usage.cache_creation_input_tokens),
          output: nonNegInt(usage.output_tokens),
          toolNames: [],
          assoc: new Map(),
        };
        attachPendingAssoc(state, req);
        associateSelectedSkills(state, req);
        state.requests.push(req);
        if (key) state.claudeRequests.set(key, req);
      } else if (req && usage) {
        req.uncachedInput = Math.max(req.uncachedInput, nonNegInt(usage.input_tokens));
        req.cacheRead = Math.max(req.cacheRead, nonNegInt(usage.cache_read_input_tokens));
        req.cacheWrite = Math.max(req.cacheWrite, nonNegInt(usage.cache_creation_input_tokens));
        req.output = Math.max(req.output, nonNegInt(usage.output_tokens));
      }

      if (Array.isArray(content)) {
        for (const [i, item] of content.entries()) {
          if (item?.type !== "tool_use") continue;
          const id = item.id ?? (key && `message:${key}:${i}`);
          const record = registerCall(state, id, item.name, item.input, at);
          if (!record) continue;
          if (req) associateInvocation(req, record);
          if (record.classified.kind === "skill") {
            state.activeSkill = { classified: record.classified, remaining: skillScopeRequests };
          }
        }
      }
    } else {
      claudeSkillEvent(event, state, {
        parsed() {},
        event: (skill) => selectSkill(state, skill),
      });
      if (!Array.isArray(content)) return;
      for (const item of content) {
        if (item?.type !== "tool_result") continue;
        completeCall(state, item.tool_use_id, item.content, item.is_error === true);
      }
    }
  });

  return finishSessions(sessions.values());
}

function codexTurn(payload, context) {
  return payload?.internal_chat_message_metadata_passthrough?.turn_id || payload?.turn_id || context.turn;
}

function recordCodexUsage(state, payload, at, turn, context) {
  const info = payload.info;
  const last = info?.last_token_usage;
  if (!Number.isSafeInteger(last?.input_tokens)) return;
  const usageCounters = (usage) => [usage.input_tokens, usage.cached_input_tokens ?? usage.cache_read_input_tokens,
    usage.cache_write_input_tokens ?? usage.cache_creation_input_tokens, usage.output_tokens,
    usage.reasoning_output_tokens, usage.total_tokens].map(nonNegInt).join("/");
  const total = info.total_token_usage;
  const requestId = payload.request_id ?? info.request_id;
  const key = requestId ? `id:${requestId}` : total ? `total:${usageCounters(total)}`
    : `usage:${turn}:${at}:${usageCounters(last)}`;
  if (state.usageKeys.has(key)) return;
  state.usageKeys.add(key);
  const cacheRead = nonNegInt(last.cached_input_tokens ?? last.cache_read_input_tokens);
  const cacheWrite = nonNegInt(last.cache_write_input_tokens ?? last.cache_creation_input_tokens);
  const req = {
    at: Number.isFinite(at) ? at : state.lastAt,
    turn,
    model: info.model ?? info.model_name ?? info.metadata?.model ?? context.model,
    uncachedInput: Math.max(0, nonNegInt(last.input_tokens) - cacheRead - cacheWrite),
    cacheRead,
    cacheWrite,
    output: nonNegInt(last.output_tokens),
    toolNames: [],
    assoc: new Map(),
  };
  for (const record of state.pendingInvocations) {
    if (!record.turn || !turn || record.turn === turn) associateInvocation(req, record);
  }
  state.pendingInvocations.length = 0;
  attachPendingAssoc(state, req);
  associateSelectedSkills(state, req);
  state.requests.push(req);
}

function finishSessions(states) {
  return [...states].map(finalizeSession).filter((s) => s.requests > 0 || s.buckets.length > 0);
}

function codexInvocation(state, record, turn) {
  if (!record) return;
  record.turn = turn;
  const lastReq = state.requests.at(-1);
  if (lastReq && (!turn || lastReq.turn === turn)) associateInvocation(lastReq, record);
  else state.pendingInvocations.push(record);
  if (record.classified.kind === "skill") {
    state.activeSkill = { classified: record.classified, remaining: skillScopeRequests, turn };
  }
}

function codexMcpItem(state, payload, at, turn) {
  const item = payload.item;
  const server = safeIdentifier(item.server, 80);
  const tool = safeIdentifier(item.tool, 120);
  const id = item.call_id ?? item.id;
  if (!server || !tool || !id) return;
  const record = registerCall(state, id, tool, null, at, `mcp__${server}`);
  codexInvocation(state, record, turn);
  if (payload.type === "item_completed") {
    const output = item.result ?? item.error;
    completeCall(state, id, output, item.status === "failed" || item.error != null || detectCodexError(output),
      undefined, { info: output == null ? null : undefined });
  }
}

function codexDynamicItem(state, payload, at, turn) {
  const item = payload.item;
  if (typeof item.tool !== "string" || !item.id) return;
  const scoped = classifyToolName(item.tool, null, item.namespace)?.kind === "mcp";
  const namespace = safeIdentifier(item.namespace, 80);
  const name = !scoped && namespace ? `${namespace}.${item.tool}` : item.tool;
  const record = registerCall(state, item.id, name, null, at, item.namespace);
  codexInvocation(state, record, turn);
  if (payload.type === "item_completed") {
    const output = item.content_items ?? item.error;
    completeCall(state, item.id, output, item.success === false || item.status === "failed",
      undefined, { info: output == null ? null : undefined });
  }
}

function commandKey(turn, command) {
  return typeof command === "string" && command ? `${turn}\0${hashHex(command)}` : null;
}

function codexCommandItem(state, item, at, turn) {
  if (!item.id || item.source !== "unified_exec_startup" || state.callsById.get(item.id)?.completed) return;
  // A direct exec_command has both a function call and a process trace.
  // Pair active calls with the same command in the same turn before
  // recording a startup that has only a process trace.
  const key = commandKey(turn, Array.isArray(item.command) ? item.command.at(-1) : null);
  const direct = state.directCommands.get(key)?.find((entry) => !entry.record.completed);
  const id = direct?.id ?? item.id;
  if (direct) state.callsById.set(item.id, direct.record);
  else {
    const record = registerCall(state, id, "exec_command", null, at, undefined, { retryEvidence: false });
    codexInvocation(state, record, turn);
  }
  const failed = item.status === "failed" || (Number.isFinite(item.exit_code) && item.exit_code !== 0);
  completeCall(state, id, item.aggregated_output, failed,
    undefined, { info: typeof item.aggregated_output === "string" ? undefined : null });
}

function codexCollaborationItem(state, item, at, turn) {
  if (!item.id || item.tool !== "wait") return;
  const record = registerCall(state, item.id, "wait_agent", null, at, "collaboration");
  codexInvocation(state, record, turn);
  // The matching function result carries text. This event only proves that
  // the wait completed, so use it if the transcript lacks that result.
  state.collaborationCompletions.set(item.id, item.status === "failed");
}

function recordCodexItem(state, payload, at, turn) {
  const type = payload.item?.type;
  switch (type) {
    case "McpToolCall": case "mcp_tool_call":
      codexMcpItem(state, payload, at, turn);
      break;
    case "DynamicToolCall": case "dynamic_tool_call":
      codexDynamicItem(state, payload, at, turn);
      break;
    case "CommandExecution": case "command_execution":
      if (payload.type === "item_completed") codexCommandItem(state, payload.item, at, turn);
      break;
    case "CollabAgentToolCall": case "collab_agent_tool_call":
      if (payload.type === "item_completed") codexCollaborationItem(state, payload.item, at, turn);
      break;
  }
}

async function parseCodexTools(file) {
  const stem = path.basename(file).replace(/\.jsonl(?:\.zst)?$/i, "");
  const context = {};
  const state = newSessionState(stem);
  state.pendingInvocations = [];
  state.directCommands = new Map();
  state.collaborationCompletions = new Map();
  const schemaEvents = new Set();
  await readJsonLines(file, (event) => {
    const current = codexContext(event, context);
    const { type, payload } = event;
    if (type === "session_meta") {
      state.session = safeIdentifier(context.session) ?? stem;
      return;
    }
    if (!current) return;
    if (type === "turn_context") {
      context.model = payload.model ?? payload.metadata?.model ?? context.model;
      return;
    }
    const at = timeOf(event.timestamp);
    const turn = codexTurn(payload, context);
    if (type === "event_msg") {
      if (payload.type === "task_started" || payload.type === "turn_started") {
        context.turn = turn;
        return;
      }
      if (payload.type === "token_count") {
        touchTime(state, at);
        recordCodexUsage(state, payload, at, turn, context);
      } else if (payload.type === "item_started" || payload.type === "item_completed") {
        recordCodexItem(state, payload, at, turn);
      }
      return;
    }
    if (type !== "response_item") return;
    const metadata = payload.internal_chat_message_metadata_passthrough;
    const originalAt = typeof metadata?.create_time === "number" ? timeOf(metadata.create_time * 1000) : NaN;
    const eventAt = Number.isFinite(originalAt) ? originalAt : at;
    touchTime(state, eventAt);

    if (payload.type === "message") {
      codexMessageSkillEvents(payload, { turn, time: eventAt }, {
        event: (skill) => selectSkill(state, skill),
        gap() {},
      });
    } else if (payload.type === "additional_tools" && Number.isFinite(eventAt) && eventAt > 0) {
      for (const classified of schemaDefinitions(payload).values()) {
        const key = JSON.stringify([payload.id ?? event.ordinal ?? eventAt, turn, classified.name]);
        if (schemaEvents.has(key)) continue;
        schemaEvents.add(key);
        getBucket(state, localDate(eventAt), classified).schemaLoads++;
      }
    } else if (["function_call", "custom_tool_call", "tool_search_call"].includes(payload.type)) {
      const name = payload.type === "tool_search_call" ? "tool_search" : payload.name;
      const id = payload.call_id ?? payload.id;
      const args = name === "Skill" || name === "skill" || name === "exec_command"
        ? parseJson(payload.arguments ?? payload.input) : null;
      const record = registerCall(state, id, name, args, eventAt, payload.namespace);
      codexInvocation(state, record, turn);
      if (record?.classified.kind === "builtin" && name === "exec_command") {
        const key = commandKey(turn, args?.cmd);
        if (key) {
          const entries = state.directCommands.get(key) ?? [];
          entries.push({ id, record });
          state.directCommands.set(key, entries);
        }
      }
    } else if (["function_call_output", "custom_tool_call_output", "tool_search_output"].includes(payload.type)) {
      const id = payload.call_id ?? payload.id;
      const record = state.callsById.get(id);
      if (!record || record.completed) return;
      const output = payload.output ?? payload.content ?? (payload.tools && { tools: payload.tools });
      const error = payload.is_error === true || detectCodexError(output);
      completeCall(state, id, output, error);
    }
  });
  for (const [id, failed] of state.collaborationCompletions) {
    completeCall(state, id, null, failed, undefined, { info: null });
  }
  return finishSessions([state]);
}

function replaceToolFile(db, fileId, source, signature, records) {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM tool_calls WHERE file_id=?").run(fileId);
    db.prepare("DELETE FROM tool_sessions WHERE file_id=?").run(fileId);
    const saveSession = db.prepare(`INSERT OR REPLACE INTO tool_sessions
      (file_id, source, session, first_at, last_at, turn1_input, max_input, requests,
       compact_drops, cache_rebuilds, cache_rebuild_tokens, model_switches,
       pre_edit_search_turns, subagent_calls, workflow_sig)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const saveCall = db.prepare(`INSERT OR REPLACE INTO tool_calls
      (file_id, source, session, day, kind, server, name, calls, errors, retry_streaks,
       retry_calls, dup_reads, dup_bytes, result_bytes, image_count, schema_loads,
       assoc_requests, assoc_input, assoc_cache_read, assoc_cache_write, assoc_output, sizes_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    for (const s of records) {
      saveSession.run(
        fileId, source, s.session, s.firstAt, s.lastAt, s.turn1Input, s.maxInput, s.requests,
        s.compactDrops, s.cacheRebuilds, s.cacheRebuildTokens, s.modelSwitches,
        s.preEditSearchTurns, s.subagentCalls, s.workflowSig,
      );
      for (const b of s.buckets) {
        saveCall.run(
          fileId, source, s.session, b.day, b.kind, b.server, b.name, b.calls, b.errors,
          b.retryStreaks, b.retryCalls, b.dupReads, b.dupBytes, b.resultBytes, b.imageCount,
          b.schemaLoads, b.assocRequests, b.assocInput, b.assocCacheRead, b.assocCacheWrite,
          b.assocOutput, b.sizesJson,
        );
      }
    }
    db.prepare("INSERT OR REPLACE INTO tool_files (file_id, source, signature, checked_at) VALUES (?,?,?,?)")
      .run(fileId, source, signature, Date.now());
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

async function discoverToolFiles(provider) {
  const files = new Map();
  let complete = true;
  const incomplete = () => { complete = false; };
  try {
    for await (const input of provider.discover({
      discoveryError: incomplete,
      issue: incomplete,
      includeZstd: true,
    })) {
      if (!input.projection) files.set(input.file, input);
    }
  } catch { incomplete(); }
  return { files: files.values(), complete };
}

const adapterHelpers = {
  attachPendingAssoc, completeCall, extractResultInfo, finalizeSession, newSessionState,
  registerCall, timeOf, touchTime,
};

function parseZcodeTools(file) {
  return require("./tool-zcode.js").parseZcodeTools(file, adapterHelpers);
}

function parseClientTools(format, file) {
  return require("./tool-clients.js").parseClientTools(format, file, adapterHelpers);
}

async function syncToolHistory(db, { now = Date.now(), sources = null } = {}) {
  initToolSchema(db);
  const since = new Date(now);
  since.setHours(0, 0, 0, 0);
  since.setDate(since.getDate() - 89);
  const clientFormats = ["kimi", "dsh", "workbuddy", "qoder", "pi"];
  const transcriptParser = { key: "tools", module: "./skills-transcripts.js" };
  const parsers = new Map([
    ["claude", { ...transcriptParser, parse: parseClaudeTools }],
    ["codex", { ...transcriptParser, parse: parseCodexTools }],
    ["zcode", { key: "tools:zcode", module: "./tool-zcode.js", parse: parseZcodeTools }],
    ...clientFormats.map((format) => [format, {
      key: "tools:clients", module: "./tool-clients.js", parse: (file) => parseClientTools(format, file),
    }]),
  ]);
  const providers = configuredProviders().filter((provider) => {
    const format = provider.format || provider.id;
    return !provider.disabled && parsers.has(format) &&
      (!sources || sources.includes(format) || sources.includes(provider.id));
  });
  const readPrior = db.prepare("SELECT signature FROM tool_files WHERE file_id=?");
  const listExisting = db.prepare("SELECT file_id FROM tool_files WHERE source=?");
  const versions = new Map();
  for (const provider of providers) {
    const format = provider.format || provider.id;
    const parser = parsers.get(format);
    const source = provider.id;
    const { files, complete } = await discoverToolFiles(provider);
    const seen = new Set();
    for (const input of files) {
      const { file } = input;
      const fileId = hashId(JSON.stringify([source, originOf(file)]));
      seen.add(fileId);
      try {
        input.validate?.();
        const stat = fs.statSync(file);
        if (!stat.isFile()) continue;
        const prior = readPrior.get(fileId);
        if (format !== "zcode" && !prior && stat.mtimeMs < since.getTime()) continue;
        const signatureOf = () => provider.signature ? provider.signature(input) : fileSignature(file);
        const rawSig = signatureOf();
        if (!rawSig) continue;
        if (!versions.has(parser.key)) {
          versions.set(parser.key, moduleFingerprint(db, parser.key, ["./tool-history.js", parser.module]));
        }
        const signature = `${versions.get(parser.key)}:${rawSig}`;
        if (prior?.signature === signature) continue;
        const records = await parser.parse(file);
        if (signatureOf() !== rawSig) continue;
        replaceToolFile(db, fileId, source, signature, records);
      } catch {
        logIssue({ source, code: "tool-history-read-failed", origin: originOf(file) });
      }
    }
    if (!complete) {
      logIssue({ source, code: "tool-history-discovery-failed" });
      continue;
    }
    try {
      const existing = listExisting.all(source);
      for (const row of existing) {
        if (seen.has(row.file_id)) continue;
        db.exec("BEGIN IMMEDIATE");
        try {
          db.prepare("DELETE FROM tool_calls WHERE file_id=?").run(row.file_id);
          db.prepare("DELETE FROM tool_sessions WHERE file_id=?").run(row.file_id);
          db.prepare("DELETE FROM tool_files WHERE file_id=?").run(row.file_id);
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      }
    } catch { /* pruning is best effort */ }
  }
  return { sources: providers.map((p) => p.id) };
}

function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
}

function readLocalTools(db, deviceId, { from, to } = {}) {
  if (!hasTable(db, "tool_sessions") || !hasTable(db, "tool_calls")) {
    return { sessions: new Map(), calls: [] };
  }
  const sessions = new Map();
  for (const row of db.prepare("SELECT * FROM tool_sessions").all()) {
    const key = publicSessionKey(deviceId, row.source, row.session);
    const existing = sessions.get(key);
    if (!existing) {
      sessions.set(key, {
        key,
        source: row.source,
        deviceId,
        firstAt: row.first_at || 0,
        lastAt: row.last_at || 0,
        turn1Input: row.turn1_input,
        maxInput: row.max_input,
        requests: row.requests || 0,
        compactDrops: row.compact_drops || 0,
        cacheRebuilds: row.cache_rebuilds || 0,
        cacheRebuildTokens: row.cache_rebuild_tokens || 0,
        modelSwitches: row.model_switches || 0,
        preEditSearchTurns: row.pre_edit_search_turns || 0,
        subagentCalls: row.subagent_calls || 0,
        workflowSig: row.workflow_sig || null,
      });
    } else {
      if (row.first_at && (!existing.firstAt || row.first_at < existing.firstAt)) {
        existing.firstAt = row.first_at;
        existing.turn1Input = row.turn1_input;
      }
      if (row.last_at > existing.lastAt) existing.lastAt = row.last_at;
      if (row.max_input != null && (existing.maxInput == null || row.max_input > existing.maxInput)) {
        existing.maxInput = row.max_input;
      }
      existing.requests += row.requests || 0;
      existing.compactDrops += row.compact_drops || 0;
      existing.cacheRebuilds += row.cache_rebuilds || 0;
      existing.cacheRebuildTokens += row.cache_rebuild_tokens || 0;
      existing.modelSwitches += row.model_switches || 0;
      existing.preEditSearchTurns = Math.max(existing.preEditSearchTurns, row.pre_edit_search_turns || 0);
      existing.subagentCalls += row.subagent_calls || 0;
      if (!existing.workflowSig && row.workflow_sig) existing.workflowSig = row.workflow_sig;
    }
  }

  const sql = from && to
    ? "SELECT * FROM tool_calls WHERE day BETWEEN ? AND ?"
    : "SELECT * FROM tool_calls";
  const rows = from && to ? db.prepare(sql).all(from, to) : db.prepare(sql).all();
  const calls = rows.map((row) => {
    let sizes = { s: [], top5: [] };
    try {
      const parsed = JSON.parse(row.sizes_json);
      if (Array.isArray(parsed?.s) && Array.isArray(parsed?.top5)) sizes = parsed;
    } catch {}
    return {
      sessionKey: publicSessionKey(deviceId, row.source, row.session),
      source: row.source,
      deviceId,
      day: row.day,
      kind: row.kind,
      server: row.server || null,
      name: row.name,
      calls: row.calls || 0,
      errors: row.errors || 0,
      retryStreaks: row.retry_streaks || 0,
      retryCalls: row.retry_calls || 0,
      dupReads: row.dup_reads || 0,
      dupBytes: row.dup_bytes || 0,
      resultBytes: row.result_bytes || 0,
      imageCount: row.image_count || 0,
      schemaLoads: row.schema_loads || 0,
      assocRequests: row.assoc_requests || 0,
      assocInput: row.assoc_input || 0,
      assocCacheRead: row.assoc_cache_read || 0,
      assocCacheWrite: row.assoc_cache_write || 0,
      assocOutput: row.assoc_output || 0,
      sizes,
    };
  });

  return { sessions, calls };
}

module.exports = {
  classifyToolName,
  initToolSchema,
  parseClaudeTools,
  parseClientTools,
  parseCodexTools,
  parseZcodeTools,
  readLocalTools,
  syncToolHistory,
};
