"use strict";

const { StringDecoder } = require("node:string_decoder");

async function readHiddenLine(prompt, maxBytes = 1024) {
  const input = process.stdin;
  if (!input.isTTY || typeof input.setRawMode !== "function") {
    throw Error("A terminal is required for hidden input.");
  }
  const wasRaw = input.isRaw;
  const decoder = new StringDecoder("utf8");
  try {
    input.setRawMode(true);
    return await new Promise((resolve, reject) => {
      let value = "";
      const ended = () => finish(Error("Input cancelled."));
      const failed = () => finish(Error("Could not read terminal input."));
      function finish(error) {
        input.removeListener("data", onData);
        input.removeListener("end", ended);
        input.removeListener("error", failed);
        if (error) reject(error);
        else resolve(value);
      }
      function onData(chunk) {
        for (const character of decoder.write(chunk)) {
          if (character === "\r" || character === "\n") return finish();
          if (character === "\u0003" || character === "\u0004" || character === "\u001a") return ended();
          if (character === "\b" || character === "\u007f") value = [...value].slice(0, -1).join("");
          else if (!/[\p{Cc}]/u.test(character)) value += character;
          if (Buffer.byteLength(value) > maxBytes) return finish(Error("Input is too long."));
        }
      }
      input.once("end", ended);
      input.once("error", failed);
      input.on("data", onData);
      process.stderr.write(prompt);
      input.resume();
    });
  } finally {
    input.pause();
    input.setRawMode(wasRaw);
    process.stderr.write("\n");
  }
}

async function readPipedLine(option, maxBytes = 1024) {
  if (process.stdin.isTTY) throw Error(`Use ${option} with redirected input.`);
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > maxBytes + 2) throw Error("Input is too long.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
}

module.exports = { readHiddenLine, readPipedLine };
