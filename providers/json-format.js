"use strict";

const { createHash } = require("node:crypto");

function digest(text) {
  return createHash("sha256").update(text).digest("hex");
}

function numericFields(obj, keys) {
  const selected = {};
  for (const key of keys) {
    if (Number.isFinite(obj?.[key])) selected[key] = obj[key];
  }
  return selected;
}

function string(value) {
  return typeof value === "string" && value.length ? value : undefined;
}

function dateMs(value) {
  return typeof value === "number" ? value : Date.parse(value);
}

function anthropicFields(u) {
  return {
    input: u.input_tokens,
    output: u.output_tokens,
    cacheRead: u.cache_read_input_tokens,
    cacheWrite: u.cache_creation_input_tokens,
    cacheWrite1h: u.cache_creation?.ephemeral_1h_input_tokens,
    cacheWrite5m: u.cache_creation?.ephemeral_5m_input_tokens,
    reasoning: u.output_tokens_details?.thinking_tokens,
    total: u.total_tokens,
    speed: string(u.speed),
    serviceTier: string(u.service_tier),
    inferenceGeo: string(u.inference_geo),
    ...numericFields(u.server_tool_use, ["web_search_requests", "web_fetch_requests"]),
  };
}

module.exports = { anthropicFields, dateMs, digest, numericFields, string };
