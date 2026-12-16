"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomBytes } = require("node:crypto");
const { AsyncLocalStorage } = require("node:async_hooks");
const { fileJSON } = require("./file-json.js");
const { providers, getProvider } = require("../providers");
const { buildProvider, defaultPaths, probeOptions, rootSpecs, stockPaths } = require("./source-registry.js");
const { readLinks } = require("./source-link-store.js");
const { absolute, blockedPath, containsPath, displayPath, inHome, inspectPath, overlaps, sourcePath } = require("./source-paths.js");

const configPath = () => path.join(os.homedir(), ".ai", "aiusage", "sources.json");
const connectedScope = new AsyncLocalStorage();
const externalEnv = {
  claude: ["CLAUDE_CONFIG_DIR"], codex: ["CODEX_HOME"], dsh: ["AIUSAGE_DSH_DIR", "AIUSAGE_DSH_PROJCACHE"],
  workbuddy: ["AIUSAGE_WORKBUDDY_DIR"], kimi: ["AIUSAGE_KIMI_DIR"], qoder: ["AIUSAGE_QODER_DIR"],
  zcode: ["AIUSAGE_ZCODE_DB"], pi: ["AIUSAGE_PI_DIR"], antigravity: ["AIUSAGE_ANTIGRAVITY_DIR"],
  opencode: ["AIUSAGE_OPENCODE_DB"],
};

function formatOf(id) {
  if (getProvider(id)) return id;
  const format = typeof id === "string" && /^custom-([a-z0-9]+)-[a-f0-9]{12}$/.exec(id)?.[1];
  return getProvider(format)?.id;
}

function reject(code = "INVALID_SOURCE") {
  throw Object.assign(new Error("Invalid source configuration"), { code });
}

function localPath(value, stored) {
  try { return displayPath(sourcePath(value, { stored })); }
  catch { reject("INVALID_PATH"); }
}

function normalized({ id, name, format, paths, disabled = false }, { stored = false } = {}) {
  if (!format || formatOf(id) !== format || typeof disabled !== "boolean" || (id === format && disabled) ||
      typeof name !== "string" || !name.trim() || name.length > 80 || /\p{Cc}/u.test(name)) reject();
  if (!Array.isArray(paths) || !paths.length || paths.length > 12) reject("INVALID_PATH");
  if (getProvider(format).defaultDb && paths.length !== 1) reject("SINGLE_DATABASE");
  return { id, name: name.trim(), format, paths: paths.map((value) => localPath(value, stored)), disabled };
}

function readConfig() {
  const config = fileJSON(configPath(), { version: 1, sources: [] });
  if (config?.version !== 1 || !Array.isArray(config.sources) || config.sources.length > 64) reject();
  const entries = new Map();
  for (const entry of config.sources) {
    if (!entry || entries.has(entry.id)) reject();
    entries.set(entry.id, normalized(entry, { stored: true }));
  }
  return entries;
}

function stockSpecs(base) {
  return stockPaths(base).map((value) => ({
      value,
      ...(base.id === "dsh" ? { projection: value === base.paths.at(-1) } : {}),
      ...(base.id === "antigravity" ? { shallow: true } : {}),
    }));
}

function sameRoots(left, right) {
  return left.length === right.length && left.every(({ value }, i) => value === right[i].value);
}

function linkedSpecs(links, base, authorized) {
  const roots = links.get(base.id + (authorized ? ":authorized" : ":detected"));
  if (!Array.isArray(roots) || roots.length > 12 || ((authorized || base.defaultDb) && roots.length !== 1)) return [];
  return roots.flatMap((spec) => {
    if (!spec || typeof spec !== "object") return [];
    const { value, projection, shallow } = spec;
    try {
      const target = sourcePath(value, { external: authorized, stored: true });
      return [{ value: displayPath(target), ...(authorized ? { external: !inHome(target) } : {}),
        ...(base.id === "dsh" && typeof projection === "boolean" ? { projection } : {}),
        ...(base.id === "antigravity" && !authorized && shallow ? { shallow: true } : {}) }];
    } catch { return []; }
  });
}

function autoSpecs(base, links, connected) {
  const stock = stockSpecs(base);
  const generic = base.id === "claude" && !process.env.CLAUDE_CONFIG_DIR && process.env.XDG_CONFIG_HOME ||
    base.id === "opencode" && !process.env.AIUSAGE_OPENCODE_DB && process.env.XDG_DATA_HOME;
  // A generic XDG directory outside this account is not a grant for an Agent.
  const current = generic && (!path.isAbsolute(generic) || !inHome(path.resolve(generic)))
    ? stock : rootSpecs(base, defaultPaths(base).slice(0, 12), true);
  if (!sameRoots(stock, current)) {
    const overrides = externalEnv[base.id] ?? [];
    return current.map((spec) => {
      if (inHome(absolute(spec.value))) return spec;
      const legacy = !connected && overrides.some((key) => process.env[key] &&
        // Each DSH environment setting applies to only one kind of file.
        (base.id !== "dsh" || spec.projection === (key === "AIUSAGE_DSH_PROJCACHE")));
      return { ...spec, external: legacy, legacyAlias: legacy, blocked: !legacy };
    });
  }
  const detected = linkedSpecs(links, base, false);
  if (!detected.length) return stock;
  if (base.defaultDb) {
    // Preserve the last verified database while it exists. A removed database
    // must not prevent discovery at the standard path.
    try { return inspectPath(absolute(detected[0].value), { missing: true }) ? detected : stock; }
    catch { return detected; }
  }
  const covers = (parent, child) => parent.projection === child.projection && parent.shallow === child.shallow &&
    containsPath(absolute(parent.value), absolute(child.value));
  return [...stock.filter((spec) => !detected.some((saved) => covers(saved, spec) && !covers(spec, saved))),
    ...detected.filter((saved) => !stock.some((spec) => covers(spec, saved)))];
}

function describe(entry, overridden, localPaths, paths = entry.paths) {
  const custom = entry.id !== entry.format;
  const disabled = Boolean(entry.disabled || entry.paths?.some((value) => blockedPath(absolute(value))));
  return Object.assign(buildProvider({ ...entry, paths, localPaths }), { custom, overridden: !custom && overridden, disabled });
}

function manualSpecs(entry) {
  return rootSpecs(getProvider(entry.format), entry.paths, false);
}

function configuredProviders(entries = readConfig(), { links = readLinks(), connected = connectedScope.getStore() } = {}) {
  const claimed = new Map();
  // An environment hint or remembered root must not take over a manual or known
  // standard root, even if that particular Agent has not started writing yet.
  for (const entry of entries.values()) claimed.set(entry.id, entry.paths.map(absolute));
  function conflicting(id, value) {
    return [...claimed].some(([other, roots]) => other !== id && roots.some((root) => overlaps(value, root)));
  }
  const planned = new Map();
  for (const entry of entries.values())
    planned.set(entry.id, manualSpecs(entry).map((spec) => ({
      ...spec, blocked: conflicting(entry.id, absolute(spec.value)),
    })));
  for (const base of providers) {
    const reserved = stockSpecs(base).map(({ value }) => absolute(value));
    claimed.set(base.id, [...(claimed.get(base.id) ?? []), ...reserved]);
  }
  for (const base of providers) {
    if (entries.has(base.id)) continue;
    const specs = linkedSpecs(links, base, true);
    if (!specs.length) continue;
    planned.set(base.id, specs.map((spec) => ({ ...spec, blocked: conflicting(base.id, absolute(spec.value)) })));
    claimed.get(base.id).push(...specs.map(({ value }) => absolute(value)));
  }
  const defaults = providers.map((base) => {
    const { id } = base;
    const entry = entries.get(id);
    if (entry) return describe(entry, true, planned.get(id));
    if (planned.has(id)) return describe({ id, format: id }, false, planned.get(id), []);
    const seen = new Set();
    const specs = autoSpecs(base, links, connected).flatMap((spec) => {
      const target = absolute(spec.value);
      const identity = target.toLowerCase().normalize("NFC");
      if (seen.has(identity)) return [];
      seen.add(identity);
      let blocked = spec.blocked || conflicting(id, target);
      try { sourcePath(spec.value, { external: spec.external }); }
      catch { blocked = true; }
      if (!blocked) claimed.get(id).push(target);
      return [{ ...spec, blocked }];
    });
    return describe({ id, format: id }, false, specs, specs.filter(({ value }) => inHome(absolute(value))).map(({ value }) => value));
  });
  for (const entry of entries.values()) {
    if (!getProvider(entry.id)) defaults.push(describe(entry, false, planned.get(entry.id)));
  }
  return defaults;
}

function findOverlap(id, value, current) {
  return current.some((other) => other.id !== id &&
    (probeOptions(other).localPaths ?? []).some((spec) => overlaps(value, absolute(spec.value))));
}

function configure(change, persist) {
  const entries = readConfig();
  const current = configuredProviders(entries);
  const existing = current.find((p) => p.id === change.id);
  if (change.id !== undefined && !existing) reject();
  const format = existing?.format ?? change.format;
  if (!getProvider(format) || (change.format !== undefined && change.format !== format)) reject();
  const id = existing?.id ?? "custom-" + format + "-" + randomBytes(6).toString("hex");
  const reset = id === format && change.paths === null;
  const entry = reset ? { id, format } : normalized({
    id, format, name: id === format ? getProvider(id).label : change.name ?? existing?.label,
    paths: change.paths, disabled: change.disabled ?? entries.get(id)?.disabled,
  });
  const next = reset
    ? configuredProviders(new Map([...entries].filter(([key]) => key !== id))).find((p) => p.id === id)
    : describe(entry, true, manualSpecs(entry));
  const occupied = [];
  for (const other of current) {
    if (other.id === id) continue;
    if (next.label.toLowerCase() === other.label.toLowerCase()) reject("DUPLICATE_SOURCE");
    occupied.push(...(probeOptions(other).localPaths ?? []).map(({ value }) => absolute(value)));
  }
  for (const spec of reset ? [] : probeOptions(next).localPaths) {
    const target = absolute(spec.value);
    if (occupied.some((dir) => overlaps(target, dir))) reject("OVERLAPPING_PATH");
    occupied.push(target);
    if (next.disabled) continue;
    try { inspectPath(target, { missing: true }); }
    catch { reject("INVALID_PATH"); }
  }
  if (reset) entries.delete(id);
  else entries.set(id, entry);
  if (entries.size > 64) reject();
  if (persist) {
    const file = configPath();
    const temporary = file + "." + randomBytes(12).toString("hex") + ".tmp";
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    try {
      fs.writeFileSync(temporary, JSON.stringify({ version: 1, sources: [...entries.values()] }) + "\n",
        { mode: 0o600, flag: "wx" });
      fs.renameSync(temporary, file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }
  return next;
}

module.exports = { configPath, configuredProviders, findOverlap, formatOf, readConfig, stockSpecs,
  withLinkedSources: (work) => connectedScope.run(true, work),
  previewSource: (change) => configure(change, false), saveSource: (change) => configure(change, true) };
