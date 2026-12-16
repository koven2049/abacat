"use strict";

const path = require("node:path");
const { getProvider, providers } = require("../providers");
const { configuredProviders, findOverlap, readConfig, stockSpecs, withLinkedSources } = require("./source-config.js");
const { readLinks, writeLinks } = require("./source-link-store.js");
const { absolute, displayPath, inHome, inspectPath, overlaps, sourcePath } = require("./source-paths.js");
const { buildProvider, probe, probeOptions } = require("./source-registry.js");

const messages = {
  INVALID_SOURCE: "Choose a supported agent.",
  INVALID_PATH: "Choose an accessible data directory or SQLite file.",
  OVERLAPPING_PATH: "This location overlaps another agent's data.",
  SOURCE_CONFIGURED: "This agent already has a manual source configuration.",
  SOURCE_STATE: "Local source links are unavailable.",
  SOURCE_BUSY: "A local source update is already running.",
  NO_USAGE: "No usage records were found.",
  MISSING: "This location does not exist.",
  INVALID_FORMAT: "This location does not contain compatible usage records.",
  PERMISSION_DENIED: "This agent's data cannot be opened.",
  READ_FAILED: "This agent's data could not be read.",
  RUNTIME_UNAVAILABLE: "The reader for this agent is unavailable.",
  TIMEOUT: "Reading this agent's data timed out.",
};

function sourceError(code) {
  if (!Object.hasOwn(messages, code)) code = "READ_FAILED";
  return Object.assign(new Error(messages[code]), { code });
}

function manualConfig() {
  try { return readConfig(); }
  catch { throw sourceError("SOURCE_STATE"); }
}

function verified(target, base) {
  try {
    const stat = inspectPath(target, { external: true });
    if (base.defaultDb ? !stat.isFile() : !stat.isDirectory()) throw sourceError("INVALID_PATH");
    return stat;
  } catch (error) {
    const known = { ENOENT: "MISSING", EACCES: "PERMISSION_DENIED", EPERM: "PERMISSION_DENIED",
      ENOTDIR: "INVALID_PATH", INVALID_PATH: "INVALID_PATH" };
    throw sourceError(known[error.code]);
  }
}

function ensureAvailable(base, target, entries, links) {
  const { id } = base;
  if (entries.has(id)) throw sourceError("SOURCE_CONFIGURED");
  const existing = configuredProviders(entries, { links, connected: true });
  if (findOverlap(id, target, existing) || providers.some((other) => other.id !== id &&
      stockSpecs(other).some(({ value }) => overlaps(target, absolute(value))))) throw sourceError("OVERLAPPING_PATH");
  return verified(target, base);
}

async function probeRoots(id, localPaths) {
  return probe(buildProvider({ id, format: id, paths: [], localPaths }));
}

async function authorizeSource(id, absolutePath) {
  try {
    const base = getProvider(id);
    if (!base) throw sourceError("INVALID_SOURCE");
    if (typeof absolutePath !== "string" || !path.isAbsolute(absolutePath)) throw sourceError("INVALID_PATH");
    let target;
    try { target = sourcePath(absolutePath, { external: true }); }
    catch { throw sourceError("INVALID_PATH"); }
    const selected = ensureAvailable(base, target, manualConfig(), readLinks());
    const localPaths = [{ value: displayPath(target), external: !inHome(target) }];
    const { code } = await probeRoots(id, localPaths);
    if (code !== "ok") throw sourceError(code === "empty" ? "NO_USAGE" : code.replaceAll("-", "_").toUpperCase());
    writeLinks((links) => {
      const current = ensureAvailable(base, target, manualConfig(), links);
      if (selected.ino !== current.ino || selected.dev !== current.dev) throw sourceError("INVALID_PATH");
      return [{ id, kind: "authorized", roots: localPaths }];
    });
    return { id, status: "ok" };
  } catch (error) { throw sourceError(error.code); }
}

function discoveryCandidates(provider) {
  const stock = stockSpecs(getProvider(provider.id));
  const paths = probeOptions(provider).localPaths ?? [];
  return paths.filter((spec) => !spec.external && !spec.blocked && inHome(absolute(spec.value)) &&
    !stock.some(({ value }) => path.relative(absolute(value), absolute(spec.value)) === ""));
}

async function inspectSources({ remember = false, diagnostics = false } = {}) {
  const links = readLinks();
  const targets = configuredProviders(manualConfig(), { links, connected: true }).filter((provider) => !provider.custom);
  const checked = await Promise.all(targets.map(async (provider) => {
    const { id, disabled, overridden } = provider;
    if (disabled) return { id, code: "invalid-path" };
    const candidates = remember && !overridden && !links.has(id + ":authorized") ? discoveryCandidates(provider) : [];
    const old = links.get(id + ":detected");
    const specKey = ({ value, projection, shallow }) => JSON.stringify([value, projection, shallow]);
    const previous = new Set(Array.isArray(old) ? old.filter(Boolean).map(specKey) : []);
    const fresh = new Set(candidates.map(specKey).filter((key) => !previous.has(key)));
    const verified = new Set();
    const result = await probe(provider, fresh.size ? {
      reportRoot(spec, code) {
        if (code === "ok" && fresh.has(specKey(spec))) verified.add(specKey(spec));
      },
    } : undefined);
    const roots = verified.size ? candidates.filter((spec) => previous.has(specKey(spec)) || verified.has(specKey(spec)))
      .map(({ value, projection, shallow }) => ({ value,
        ...(typeof projection === "boolean" ? { projection } : {}), ...(shallow ? { shallow: true } : {}),
      })) : [];
    return { id, code: result.code, roots };
  }));
  const changes = checked.filter(({ id, roots }) => roots?.length &&
    JSON.stringify(roots) !== JSON.stringify(links.get(id + ":detected")));
  if (changes.length) {
    try {
      writeLinks((current) => {
        const entries = manualConfig();
        const latest = new Map(configuredProviders(entries, { links: current, connected: true }).map((p) => [p.id, p]));
        return changes.flatMap(({ id, roots }) => {
          if (entries.has(id) || current.has(id + ":authorized")) return [];
          const eligible = discoveryCandidates(latest.get(id));
          roots = roots.filter(({ value }) => {
            if (!eligible.some((spec) => spec.value === value)) return false;
            try { verified(absolute(value), getProvider(id)); return true; }
            catch { return false; }
          });
          return roots.length ? [{ id, kind: "detected", roots }] : [];
        });
      });
    } catch (error) { throw sourceError(error.code); }
  }
  return checked.flatMap(({ id, code }) => code === "missing" ? []
    : code === "ok" || code === "empty" ? [{ id, status: code }]
    : [{ id, status: "blocked", ...(diagnostics ? { reason: code } : {}) }]);
}

module.exports = { authorizeSource, inspectSources, withLinkedSources };
