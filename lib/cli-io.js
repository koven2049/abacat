"use strict";

function handleCliOutput() {
  process.stdout.on("error", (error) => {
    if (error.code === "EPIPE") process.exit(0);
    throw error;
  });
}

const identifierLimit = 256;
const unsafeText = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;

function isDisplayIdentifier(value) {
  return typeof value === "string" && value.length > 0 && value.length <= identifierLimit &&
    value.search(unsafeText) === -1;
}

function terminalText(value) {
  const text = String(value);
  if (text.length <= identifierLimit) return text.replace(unsafeText, "");
  return text.slice(0, identifierLimit).toWellFormed().replace(unsafeText, "") + "…";
}

function terminalJson(value, space) {
  // JSON.stringify handles C0. Escape the remaining terminal controls without changing the decoded values.
  return JSON.stringify(value, null, space).replace(/[\x7f-\x9f\p{Cf}\u2028\u2029]/gu, (char) =>
    char.split("").map((unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")).join(""));
}

module.exports = { handleCliOutput, isDisplayIdentifier, terminalJson, terminalText };
