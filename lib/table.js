"use strict";

const { terminalText } = require("./cli-io.js");

function fmtTok(n) {
  n = Math.round(n ?? 0);
  const sgn = n < 0 ? "-" : "";
  n = Math.abs(n);
  const scaled = (x, u) => sgn + (x >= 100 ? x.toFixed(0) : x.toFixed(1)).replace(/\.0$/, "") + u;
  if (n >= 1e9) return scaled(n / 1e9, "B");
  if (n >= 1e6) return scaled(n / 1e6, "M");
  if (n >= 1e4) return scaled(n / 1e3, "K");
  return sgn + n.toLocaleString("en-US");
}

function dispWidth(s) {
  let w = 0;
  for (const ch of String(s)) {
    const c = ch.codePointAt(0);
    w += ((c >= 0x1100 && (c <= 0x115F || c === 0x2329 || c === 0x232A))
      || (c >= 0x2E80 && c <= 0xA4CF && c !== 0x303F)
      || (c >= 0xAC00 && c <= 0xD7A3)
      || (c >= 0xF900 && c <= 0xFAFF)
      || (c >= 0xFE10 && c <= 0xFE19)
      || (c >= 0xFE30 && c <= 0xFE6F)
      || (c >= 0xFF00 && c <= 0xFF60)
      || (c >= 0xFFE0 && c <= 0xFFE6)
      || c >= 0x20000) ? 2 : 1;
  }
  return w;
}

function truncateDisp(s, w) {
  s = terminalText(s);
  if (dispWidth(s) <= w) return s;
  let out = "", used = 0;
  for (const ch of s) {
    const cw = dispWidth(ch);
    if (used + cw > w - 1) break;
    out += ch;
    used += cw;
  }
  return out + "…";
}

function supportsColor(stream = process.stdout) {
  if (Object.hasOwn(process.env, "NO_COLOR") && process.env.NO_COLOR !== "") return false;
  if (process.env.FORCE_COLOR && process.env.FORCE_COLOR !== "0") return true;
  return Boolean(stream?.isTTY) && process.env.TERM !== "dumb";
}

// boxTable：groups 的每组之间画横向分隔线（如天与天之间）；
// 单行组（如会话表）表现为每行之间都有线。
function boxTable(groups, headers, footer, rightAlign, style = {}) {
  const useColor = style.color ?? supportsColor();
  const colColors = style.columns ?? {};
  const paint = (code, text) => (useColor && code && text) ? `\x1b[${code}m${text}\x1b[0m` : text;
  const footerRows = footer ? expandRow(footer) : [];
  const widths = headers.map((cell) => dispWidth(terminalText(cell)));
  for (const group of [...groups, footerRows]) {
    for (const row of group) {
      for (let col = 0; col < widths.length; col++) {
        widths[col] = Math.max(widths[col], dispWidth(terminalText(row[col])));
      }
    }
  }
  const bar = paint("2", "│");
  const sep = (l, m, r) => paint("2", l + widths.map((w) => "─".repeat(w + 2)).join(m) + r);
  const fmtRow = (cells, kind = "body") =>
    `${bar} ` + cells.map((c, i) => {
      const s = terminalText(c);
      const pad = " ".repeat(Math.max(0, widths[i] - dispWidth(s)));
      const code = kind === "header" ? "2"
        : kind === "footer" ? (colColors[i] ? `1;${colColors[i]}` : "1")
        : colColors[i];
      const styled = s.trim() ? paint(code, s) : s;
      return rightAlign.has(i) ? pad + styled : styled + pad;
    }).join(` ${bar} `) + ` ${bar}`;
  const out = [sep("┌", "┬", "┐"), fmtRow(headers, "header"), sep("├", "┼", "┤")];
  groups.forEach((group, gi) => {
    for (const r of group) out.push(fmtRow(r));
    if (gi < groups.length - 1) out.push(sep("├", "┼", "┤"));
  });
  if (footerRows.length) out.push(sep("├", "┼", "┤"), ...footerRows.map((r) => fmtRow(r, "footer")));
  out.push(sep("└", "┴", "┘"));
  return out.join("\n");
}

// 逻辑行 → 物理行：数组 cell 竖排（每行一项），标量 cell 只落在首行、其余行留空
function expandRow(cells) {
  const height = Math.max(1, ...cells.map((c) => (Array.isArray(c) ? c.length : 1)));
  return Array.from({ length: height }, (_, i) =>
    cells.map((c) => (Array.isArray(c) ? (c[i] ?? "") : i === 0 ? String(c) : "")));
}

module.exports = { boxTable, dispWidth, expandRow, fmtTok, supportsColor, truncateDisp };
