"use strict";

const { errorCode, logIssue, reportIssue, validCounters } = require("./provider.js");

const providers = Object.freeze([
  require("./claude.js"),
  require("./codex.js"),
  require("./workbuddy.js"),
  require("./kimi.js"),
  require("./qoder.js"),
  require("./zcode.js"),
  require("./pi.js"),
  require("./dsh.js"),
  require("./antigravity.js"),
  require("./opencode.js"),
]);
const sources = Object.freeze(providers.map((provider) => provider.id));
const byId = new Map(providers.map((provider) => [provider.id, provider]));
const getProvider = (id) => byId.get(id);

async function* readProvider(provider, context = {}) {
  const { id } = provider;
  const problem = (issue) => (context.issue ?? logIssue)(issue);
  const discoveryError = (error, origin) => reportIssue(context, id, errorCode(error), origin);
  const seen = context.seen ?? new Set();
  async function* inputs() {
    try {
      yield* provider.discover({ ...context, discoveryError });
    } catch (error) {
      discoveryError(error);
    }
  }
  for await (const input of inputs()) {
    if (seen.has(input.file)) continue;
    seen.add(input.file);
    context.found?.();
    const { origin } = input;
    let incomplete = false, cursor, invalidCounters = 0;
    const issue = (value) => {
      if (!["missing-timestamps", "invalid-quantities", "line-too-large"].includes(value.code)) incomplete = true;
      problem(value);
    };
    const local = {
      ...context, provider, issue,
      setCursor: (value) => { cursor = value; },
      completed: (...args) => {
        if (!incomplete) context.completed?.(...args);
      },
    };
    async function* observations(previous) {
      for await (const row of provider.read(input, { ...local, cursor: previous })) {
        if (!validCounters(row.usage)) {
          incomplete = true;
          invalidCounters++;
          continue;
        }
        yield provider.normalize(row);
      }
    }
    try {
      if (!provider.signature) {
        yield* observations();
        continue;
      }
      const signature = provider.signature(input);
      if (!signature) {
        reportIssue(local, id, "file-disappeared", origin);
        continue;
      }
      const progress = context.checkpoint?.(origin, signature);
      if (progress?.unchanged || context.unchanged?.(origin, signature)) continue;
      yield* observations(progress?.cursor);
      if (!incomplete) {
        if (signature === provider.signature(input)) context.completed?.(origin, signature, cursor ?? null);
        else reportIssue(local, id, "file-changed", origin);
      }
    } catch (error) {
      reportIssue(local, id, errorCode(error), origin);
    } finally {
      if (invalidCounters) reportIssue(local, id, "invalid-counters", origin, invalidCounters);
    }
  }
}

module.exports = { getProvider, providers, readProvider, sources };
