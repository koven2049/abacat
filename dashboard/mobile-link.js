"use strict";

const crypto = require("node:crypto");
const { encode } = require("./vendor/uqr.cjs");

const LIFETIME_MS = 5 * 60_000;
const MAX_LINKS = 128;
const WIDGET_FILENAME = "Abacat.scriptable";

function createMobileLinks() {
  // Store only the exact paths and deadlines. Scanning never grants a session.
  const deadlines = new Map();

  function issue(origin, withWidget = false) {
    const target = typeof origin === "string" && URL.parse(origin);
    if (!target || target.protocol !== "https:" || target.origin !== origin) {
      throw new TypeError("Expected an HTTPS origin.");
    }

    const now = Date.now();
    const expiresAt = now + LIFETIME_MS;
    const suffixes = withWidget ? ["", "/" + WIDGET_FILENAME] : [""];
    const links = suffixes.map(suffix => {
      const path = "/m/" + crypto.randomBytes(16).toString("base64url") + suffix;
      const url = origin + path;
      const { data } = encode(url, { ecc: "M", border: 0 });
      const matrix = data.map(row => row.map(Number).join(""));
      return { path, qr: { url, expiresAt, matrix } };
    });

    for (const [name, deadline] of deadlines) {
      if (deadline <= now) deadlines.delete(name);
    }
    while (deadlines.size + links.length > MAX_LINKS) deadlines.delete(deadlines.keys().next().value);
    for (const { path } of links) deadlines.set(path, expiresAt);
    const [board, widget] = links;
    return widget ? { ...board.qr, widget: widget.qr } : board.qr;
  }

  function valid(pathname) {
    const deadline = deadlines.get(pathname);
    if (deadline === undefined) return false;
    if (deadline > Date.now()) return true;
    deadlines.delete(pathname);
    return false;
  }

  return { issue, issuePair: origin => issue(origin, true), valid };
}

module.exports = { createMobileLinks, WIDGET_FILENAME };
