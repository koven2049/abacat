"use strict";

const os = require("node:os");

// Require an installed skill location. A SKILL.md in a checkout, search result
// or write payload is often the subject of the task rather than a loaded skill.
function skillName(file) {
  if (typeof file !== "string" || /[\x00-\x1f$*?{}\x60\\]/.test(file))
    return null;
  file = file.replace(/^\.\//, "");
  if (file.split("/").some((part) => part === ".." || part === "."))
    return null;
  const home = os.homedir() + "/";
  const local = file.startsWith(home)
    ? file.slice(home.length)
    : file.startsWith("~/")
      ? file.slice(2)
      : null;
  const client =
    /(?:^|\/)\.(?:agents|claude|codex|kimi|kimi-code|pi\/agent|qoder(?:-cn)?|workbuddy|dsh|zcode)\/skills\//;
  const plugin =
    /^(?:\.(?:codex|claude|workbuddy)\/plugins\/(?:cache|marketplaces)\/.+|\.zcode\/cli\/plugins\/cache\/[^/]+\/[^/]+\/[^/]+|\.workbuddy\/skills-marketplace|Library\/Application Support\/kimi-desktop\/daimon-share\/daimon|(?:\.kimi-code|Library\/Application Support\/kimi-desktop\/daimon-share\/daimon\/runtime\/kimi-code\/home)\/plugins\/managed\/[^/]+)\/skills\//;
  // Relative client directories resolve against the tool's working directory.
  if (!(file.startsWith("/") || file.startsWith("~/") || file.startsWith(".")))
    return null;
  const root = client.exec(file) || (local && plugin.exec(local));
  if (!root) return null;
  const rest = root.input.slice(root.index + root[0].length);
  if (!/^(?:[\p{L}\p{N}._-]+\/)+SKILL\.md$/u.test(rest)) return null;
  return rest.split("/").at(-2);
}

// Only literal single-file shell commands. Never evaluate historical shell or
// JavaScript, or inspect command outputs for paths.
function shellRead(cmd) {
  if (typeof cmd !== "string") return null;
  // A literal head filter limits a single cat read to its first lines.
  const head =
    /^(.*?)[ \t]*\|[ \t]*(?:\/usr\/bin\/)?head(?: -n [1-9]\d*| -[1-9]\d*)?[ \t]*$/.exec(
      cmd,
    );
  if (head) cmd = head[1];
  if (/[\r\n;&|<>$\x60\\]/.test(cmd)) return null;
  const words = cmd.trim().match(/"[^"]*"|'[^']*'|[^\s'"]+/g);
  if (!words || words.join(" ") !== cmd.trim().replace(/[ \t]+/g, " "))
    return null;
  const rawPath = words.pop();
  if (/^['"]~\//.test(rawPath)) return null; // Quoted tilde is literal in shell.
  const unquote = (word) => word.replace(/^(['"])(.*)\1$/, "$2");
  const name = skillName(unquote(rawPath));
  if (!name) return null;
  const op = words.map(unquote).join(" ");
  if (/^(?:\/bin\/)?cat(?: --)?$/.test(op)) return { name, chunk: !!head };
  if (head) return null;
  if (
    /^(?:(?:\/usr\/bin\/)?(?:head|tail)(?: -n [1-9]\d*| -[1-9]\d*)?|(?:\/usr\/bin\/)?sed -n \d+(?:,\d+)?p)(?: --)?$/.test(
      op,
    )
  )
    return { name, chunk: true };
  return null;
}

function wrappedRead(input) {
  if (typeof input !== "string") return null;
  // Two literal, single-statement wrappers used by Codex. Anchor both ends so
  // dead JavaScript, fixture text and other statements cannot masquerade as calls.
  const wrapper =
    /^text\(await (tools\.exec_command\(.*\))\);?$/.exec(input.trim()) ||
    /^text\(\(await (tools\.exec_command\(.*\))\)\.output\);?$/.exec(
      input.trim(),
    );
  if (!wrapper) return null;
  const match =
    /^tools\.exec_command\(\{\s*(?:"cmd"|cmd)\s*:\s*("(?:(?:\\["\\])|[^"\\])*"|'[^'\\]*'|\x60[^\x60\\$]*\x60)(?:\s*,\s*(?:"(max_output_tokens|yield_time_ms)"|max_output_tokens|yield_time_ms)\s*:\s*\d+)*\s*\}\)$/.exec(
      wrapper[1],
    );
  if (!match) return null;
  const literal = match[1];
  if (/[\x00-\x1f]/.test(literal)) return null;
  return shellRead(
    literal.startsWith('"') ? JSON.parse(literal) : literal.slice(1, -1),
  );
}

function readTool(tool, args) {
  if (tool === "exec" || tool === "functions.exec") return wrappedRead(args);
  if (!args || typeof args !== "object") return null;
  switch (tool) {
    case "Read":
    case "read":
    case "ReadFile":
    case "read_file": {
      const name = skillName(args.file_path ?? args.path);
      const chunk = [
        "offset",
        "limit",
        "line_offset",
        "n_lines",
        "start_line",
        "end_line",
      ].some((key) => args[key] != null);
      return name ? { name, chunk } : null;
    }
    case "Bash":
    case "bash":
    case "Shell":
    case "shell":
      return shellRead(args.command);
    case "exec_command":
    case "functions.exec_command":
      return shellRead(args.cmd);
    default:
      return null;
  }
}

// An edit is evidence that a read in the same turn may be document maintenance.
// Consult only the edit target or patch headers, never replacement text.
function editedSkill(tool, args) {
  switch (tool) {
    case "Edit":
    case "edit":
    case "MultiEdit":
    case "Write":
    case "write":
    case "WriteFile":
    case "write_file":
    case "StrReplaceFile":
      return skillName(args?.file_path ?? args?.path);
    case "ApplyPatch":
    case "apply_patch":
    case "functions.apply_patch": {
      const patch =
        typeof args === "string" ? args : (args?.patch ?? args?.input);
      if (typeof patch !== "string") return null;
      const lines = patch.trimEnd().split(/\r?\n/);
      if (lines[0] !== "*** Begin Patch" || lines.at(-1) !== "*** End Patch")
        return null;
      const names = new Set();
      for (const line of lines) {
        const target =
          /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/.exec(
            line,
          );
        if (target) {
          const name = skillName(target[1]);
          if (name) names.add(name);
        }
      }
      return names.size === 1 ? [...names][0] : null;
    }
    default:
      return null;
  }
}

function inferredSkillTool(ctx, tool, args) {
  if (!ctx.includeInferred) return {};
  const edit = editedSkill(tool, args);
  const read = ctx.readTool?.(tool, args);
  return { edit, read: read && { ...read, kind: "inferred" } };
}

module.exports = { inferredSkillTool, readTool, editedSkill };
