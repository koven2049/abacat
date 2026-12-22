"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { isGitPath } = require("./source-paths.js");
const { boxTable } = require("./table.js");
const { handleCliOutput, isDisplayIdentifier, terminalJson, terminalText } = require("./cli-io.js");
const { readTool } = require("./skills-read.js");
const sources = {
  claude: [
    "Claude",
    "./skills-transcripts",
    "Claude transcripts record Skill tool calls and marked slash-command loads.",
  ],
  codex: [
    "Codex",
    "./skills-transcripts",
    "Codex transcripts record explicit invocations as client-selected skills.",
  ],
  zcode: [
    "ZCode",
    "./skills-zcode",
    "ZCode records skill calls in its local session database.",
  ],
  kimi: [
    "Kimi",
    "./skills-sessions",
    "Use --include-inferred to include skill reads from older Kimi session logs.",
  ],
  dsh: [
    "DSH",
    "./skills-sessions",
    "DSH skill counts require v4 session logs with event details.",
  ],
  workbuddy: [
    "WorkBuddy",
    "./skills-clients",
    "WorkBuddy transcripts record Skill tool calls and marked skill preloads.",
  ],
  pi: [
    "pi",
    "./skills-sessions",
    "Use --include-inferred for pi v3 sessions, which record skill reads.",
  ],
  qoder: [
    "Qoder",
    "./skills-clients",
    "Qoder CLI transcripts record Skill tool calls and marked slash-command loads.",
  ],
};

function localDay(date) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((v) => String(v).padStart(2, "0"))
    .join("-");
}

function interval(since, now) {
  const start = since
    ? since.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3")
    : null;
  const lower = start ? new Date(start + "T00:00:00") : null;
  if (start && localDay(lower) !== start) throw Error("Invalid start date");
  const end = new Date(now);
  end.setDate(end.getDate() + 1);
  end.setHours(0, 0, 0, 0);
  return {
    start,
    end: localDay(now),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    lower: lower ? lower.getTime() : -Infinity,
    upper: end.getTime(),
  };
}

function validSkillName(value) {
  if (!isDisplayIdentifier(value)) return null;
  const name = value.trim();
  return /^[\p{L}\p{M}\p{N}_.:-]+$/u.test(name) ? name : null;
}

// Compare original events before applying the date window. Replayed tool calls
// may carry the timestamp of the transcript that received the copy.
function collector(includeInferred) {
  const events = new Map();
  const notes = new Set();
  const datedGaps = [];
  const edits = new Set();
  const turnKey = (e) => JSON.stringify([e.session, (e.name && e.turn) || e.id, e.name]);
  let parsed = false;
  let explicitParsed = false;
  const ctx = {
    includeInferred,
    readTool,
    parsed(kind = "explicit") {
      parsed = true;
      if (kind !== "inferred") explicitParsed = true;
    },
    edit(e) {
      const name = validSkillName(e.name);
      if (e.turn && name) edits.add(turnKey({ ...e, name }));
    },
    gapDuring(note, start, end) {
      datedGaps.push({ note, start, end });
    },
    gap(note) {
      notes.add(note.replace(/[。；]+$/u, ""));
    },
    event(e) {
      if (e.kind === "inferred" && !includeInferred) return;
      const time = typeof e.time === "number" ? e.time : Date.parse(e.time);
      if (!Number.isFinite(time) || !e.id) {
        notes.add("部分事件缺少原始时间或标识");
        return;
      }
      const name = validSkillName(e.name);
      const key = JSON.stringify([e.kind, e.id]);
      const previous = events.get(key);
      if (!previous || previous.time > time)
        events.set(key, { ...e, name, time });
    },
  };
  function finish(range) {
    // Skill tools may preserve a plugin namespace while file reads carry only
    // the directory basename. Correlate them only inside the same known turn.
    const explicitDirs = new Set();
    for (const e of events.values()) {
      if (e.kind === "explicit" && e.turn && e.name?.includes(":"))
        explicitDirs.add(turnKey({ ...e, name: e.name.split(":").at(-1) }));
    }
    const groups = new Map();
    for (const event of events.values()) {
      const key = turnKey(event);
      if (
        event.kind === "inferred" &&
        (edits.has(key) || explicitDirs.has(key))
      )
        continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(event);
    }
    const counts = new Map();
    function count(e) {
      if (e.time < range.lower || e.time >= range.upper) return;
      const { name } = e;
      if (!counts.has(name)) counts.set(name, zero());
      const result = counts.get(name);
      result[e.kind]++;
      result.total++;
    }
    for (const group of groups.values()) {
      const explicit = group.filter((e) => e.kind === "explicit");
      if (explicit.length) {
        for (const e of explicit) count(e);
      } else {
        let read = false;
        for (const e of group.sort((a, b) => a.time - b.time)) {
          if (!read || !e.chunk) count(e);
          read = true;
        }
      }
    }
    return {
      counts,
      coverage: windowCoverage(coverage(includeInferred), datedGaps, range),
    };
  }
  function coverage(inferred) {
    const available = inferred ? parsed : explicitParsed;
    return {
      status: available ? (notes.size ? "partial" : "covered") : "unavailable",
      notes: !available && !notes.size ? ["缺少可解析的会话日志"] : [...notes],
    };
  }
  return { ctx, finish, coverage, events, edits, datedGaps };
}

function windowCoverage(base, gaps, range) {
  const notes = new Set(base.notes);
  for (const gap of gaps) {
    if (gap.start < range.upper && gap.end >= range.lower) notes.add(gap.note);
  }
  return {
    status: base.status === "covered" && notes.size ? "partial" : base.status,
    notes: [...notes],
  };
}

function zero() {
  return { explicit: 0, inferred: 0, total: 0 };
}
function sum(cells) {
  const available = cells.filter(Boolean);
  if (!available.length) return null;
  const total = zero();
  for (const c of available) {
    total.explicit += c.explicit;
    total.inferred += c.inferred;
    total.total += c.total;
  }
  return total;
}

function publicSkillNames(root = path.join(os.homedir(), ".agents", "skills")) {
  const names = new Set();
  const visited = new Set();
  function visit(dir) {
    if (isGitPath(dir)) return;
    const stat = fs.statSync(dir, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) return;
    const real = fs.realpathSync(dir);
    if (isGitPath(real) || visited.has(real)) return;
    visited.add(real);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const file = path.join(dir, entry.name);
      if (entry.isSymbolicLink() && isGitPath(fs.readlinkSync(file))) continue;
      if (
        entry.name === "SKILL.md" &&
        fs.statSync(file, { throwIfNoEntry: false })?.isFile()
      ) {
        const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(
          fs.readFileSync(file, "utf8"),
        );
        const declared =
          /^name:[ \t]*["']?([\p{L}\p{M}\p{N}_.:-]+)["']?[ \t]*(?:#.*)?\r?$/mu.exec(
            header?.[1] ?? "",
          );
        const name = validSkillName(declared?.[1] ?? path.basename(dir));
        if (name) names.add(name);
      } else if (entry.isDirectory() || entry.isSymbolicLink()) visit(file);
    }
  }
  visit(root);
  return names;
}

function summarize(results, range, includeInferred, allowedNames = null) {
  const coverage = {},
    subtotals = {},
    names = new Set();
  for (const [source, { counts, coverage: state }] of Object.entries(results)) {
    coverage[source] = state;
    if (state.status === "unavailable") {
      subtotals[source] = null;
      continue;
    }
    const visible = [];
    for (const [name, count] of counts) {
      if (allowedNames && !allowedNames.has(name)) continue;
      names.add(name);
      visible.push(count);
    }
    subtotals[source] = sum(visible) || zero();
  }
  const rows = Array.from(names, (name) => {
    const bySource = {};
    for (const [s, { counts }] of Object.entries(results))
      bySource[s] = subtotals[s] ? counts.get(name) || zero() : null;
    return { name, bySource, total: sum(Object.values(bySource)) };
  });
  const label = (row) => row.name ?? "技能名未知";
  rows.sort(
    (a, b) =>
      b.total.total - a.total.total ||
      (label(a) < label(b) ? -1 : label(a) > label(b) ? 1 : 0),
  );
  return {
    interval: { start: range.start, end: range.end, timezone: range.timezone },
    scope: allowedNames ? "strict" : "full",
    mode: includeInferred ? "include-inferred" : "explicit",
    coverage,
    rows,
    subtotals,
    total: sum(Object.values(subtotals)),
    skillCount: rows.filter((row) => row.name !== null).length,
  };
}

function render(report) {
  const keys = Object.keys(report.coverage);
  const single = keys.length === 1;
  const inferred = report.mode === "include-inferred";
  const labels = keys.map(
    (k) => sources[k][0] + (report.coverage[k].status === "partial" ? "*" : ""),
  );
  const display = (c) =>
    !c ? "—" : inferred && c.inferred ? `${c.total} (~${c.inferred})` : c.total;
  function cells(name, bySource, total) {
    if (single)
      return inferred
        ? [
            name,
            displayTotal(total),
            total?.explicit ?? "—",
            total?.inferred ?? "—",
          ]
        : [name, displayTotal(total)];
    return [name, display(total), ...keys.map((k) => display(bySource[k]))];
  }
  function displayTotal(c) {
    return c?.total ?? "—";
  }
  const headers = single
    ? ["技能", ...(inferred ? ["合计", "明确", "推断"] : ["调用次数"])]
    : ["技能", "合计", ...labels];
  const { start, end } = report.interval;
  const title = [
    "技能调用次数",
    report.scope === "strict" ? "公共技能" : "全部技能",
    ...(single ? labels : []),
    `${start || "全历史"} 至 ${end}`,
    inferred ? "含推断调用" : "仅明确调用",
  ].join(" · ");
  const rows = report.rows.map((r) =>
    cells(r.name ?? "技能名未知", r.bySource, r.total),
  );
  const lines = [
    title,
    boxTable(
      [rows],
      headers,
      cells("合计", report.subtotals, report.total),
      new Set(headers.map((_, i) => i).slice(1)),
    ),
  ];
  const covered = Object.values(report.subtotals).filter(Boolean).length;
  lines.push(
    `共 ${report.skillCount} 个技能，${displayTotal(report.total)} 次调用。已覆盖 ${covered}/${keys.length} 个来源。`,
  );
  if (inferred)
    lines.push(
      `明确 ${report.total?.explicit ?? "—"} 次，推断 ${report.total?.inferred ?? "—"} 次，合计 ${displayTotal(report.total)} 次。`,
    );
  keys.forEach((k, i) => {
    if (report.coverage[k].notes.length)
      lines.push(labels[i] + "：" + report.coverage[k].notes.map(terminalText).join("；"));
  });
  if (report.syncedAt)
    lines.push(
      "账本同步于 " + new Date(report.syncedAt).toLocaleString("zh-CN"),
    );
  return lines.join("\n");
}

async function scanSource(source, inferred) {
  const collected = collector(inferred);
  const adapter = require(sources[source][1]);
  try {
    await adapter.scan(source, collected.ctx);
  } catch (err) {
    collected.ctx.gap(
      err.code === "ENOENT"
        ? "缺少本地日志或数据库"
        : "部分日志无法读取或格式不受支持",
    );
    collected.incomplete = true;
  }
  return collected;
}

function skillsUsage(source) {
  const prefix = `Usage: abacat ${source ? source + " " : ""}skills `;
  return (
    `${prefix}[--strict|--full] [--since DATE|Nd|all]\n` +
    `${" ".repeat(prefix.length)}[--include-inferred] [--json]`
  );
}

const usage = skillsUsage("[SOURCE]");
function showHelp(source) {
  const scoped = Object.hasOwn(sources, source);
  const [label, , coverage] = scoped ? sources[source] : [];
  const purpose = scoped
    ? `Count ${label} skill invocations.`
    : "Count skill invocations across local providers.";
  const sourceInfo = scoped
    ? coverage
    : `Supported sources: ${Object.keys(sources).join(", ")}.`;
  const examples = scoped
    ? `  abacat ${source} skills --since 3d --include-inferred`
    : `  abacat skills --since 3d
  abacat codex skills --full --since all --include-inferred --json`;
  console.log(`${skillsUsage(scoped ? source : "")}

${purpose}
Read events from the local ledger or raw records before the first skill sync.
${sourceInfo}

  --strict             Match skills installed in ~/.agents/skills (default).
  --full               Show all observed skills, including unknown names.
  --since DATE|Nd|all   Include the start day through today in local time.
                       Default: 30d, starting 30 days ago. Use YYYY-MM-DD,
                       YYYYMMDD, a day count, or all for retained history.
  --include-inferred   Include calls inferred from SKILL.md reads.
                       By default, count explicit calls only.
  --json               Print JSON with counts and coverage (default: table).
  -h, --help           Show this help.

Examples:
${examples}`);
}

async function main(args) {
  if (args.includes("--help") || args.includes("-h")) {
    const onlyIndex = args.indexOf("--only");
    showHelp(onlyIndex < 0 ? "" : args[onlyIndex + 1]);
    return;
  }
  const [onlyFlag, only, sinceFlag, since, ...flags] = args;
  if (
    onlyFlag !== "--only" ||
    sinceFlag !== "--since" ||
    (only && !Object.hasOwn(sources, only)) ||
    (flags.includes("--strict") && flags.includes("--full")) ||
    flags.some(
      (f) =>
        !["--json", "--include-inferred", "--strict", "--full"].includes(f),
    )
  )
    throw Error(usage);
  const range = interval(since, new Date());
  const inferred = flags.includes("--include-inferred");
  const keys = only ? [only] : Object.keys(sources);
  const saved = require("./skills-ledger").readSkills(keys, inferred, range);
  const results = saved?.results ?? {};
  if (!saved) {
    for (const key of keys)
      results[key] = (await scanSource(key, inferred)).finish(range);
  }
  const report = summarize(
    results,
    range,
    inferred,
    flags.includes("--full") ? null : publicSkillNames(),
  );
  report.syncedAt = saved?.syncedAt ?? null;
  console.log(
    flags.includes("--json") ? terminalJson(report) : render(report),
  );
}

module.exports = {
  skillSources: Object.keys(sources),
  collector,
  interval,
  summarize,
  render,
  scanSource,
  windowCoverage,
  publicSkillNames,
};

if (require.main === module) {
  handleCliOutput();
  main(process.argv.slice(2)).catch((error) => {
    if (error.message !== usage) console.error(terminalText(error.message));
    console.error(usage);
    process.exitCode = 2;
  });
}
