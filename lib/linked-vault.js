"use strict";

const { createCipheriv, createDecipheriv, randomBytes, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { privateDirectory, readPrivate, writePrivate } = require("./linked-storage.js");

const slotPattern = /^key-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const secretName = "push-secret.key";
const context = (id) => Buffer.from("abacat linked signing key v1 " + id);

function seal(kek, id, secret) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", kek, nonce);
  cipher.setAAD(context(id));
  const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()]);
  return ["enc", "v1", nonce.toString("base64url"), ciphertext.toString("base64url"),
    cipher.getAuthTag().toString("base64url")].join(":");
}

function unseal(kek, id, raw) {
  const match = /^enc:v1:([\w-]{16}):([\w-]+):([\w-]{22})$/.exec(raw.toString("utf8"));
  if (!match) return null;
  try {
    const [, nonce, ciphertext, tag] = match;
    const cipher = createDecipheriv("aes-256-gcm", kek, Buffer.from(nonce, "base64url"));
    cipher.setAAD(context(id));
    cipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([cipher.update(Buffer.from(ciphertext, "base64url")), cipher.final()]);
  } catch {
    return null;
  }
}

function createVault(dir, kekDir) {
  const kekFile = path.join(kekDir, secretName);

  function key(create) {
    if (!privateDirectory(kekDir, create, true)) return null;
    let kek = readPrivate(kekFile, 32);
    if (!kek && create) {
      kek = randomBytes(32);
      writePrivate(kekFile, kek);
    }
    if (kek && kek.length !== 32) throw Error("Invalid device sync key.");
    return kek;
  }

  function slot(id, create = false) {
    if (typeof id !== "string" || !slotPattern.test(id)) throw Error("Invalid device sync credential ID.");
    const folder = path.join(dir, id);
    if (!privateDirectory(folder, create)) return null;
    return { id, folder, file: path.join(folder, "linked.aiusage-signing.pem") };
  }

  function drop(id) {
    if (!id) return;
    const entry = slot(id);
    if (entry) fs.rmSync(entry.folder, { recursive: true });
  }

  function stage() {
    return slot("key-" + randomUUID(), true);
  }

  function storeSecret(entry, secret) {
    const kek = key(true);
    try {
      writePrivate(path.join(entry.folder, secretName), seal(kek, entry.id, secret));
    } finally {
      kek.fill(0);
    }
  }

  function unlock(id) {
    const entry = slot(id);
    if (!entry || !readPrivate(entry.file)) return null;
    const raw = readPrivate(path.join(entry.folder, secretName), 8192);
    const kek = raw ? key(false) : null;
    if (!kek) return null;
    try {
      const passphrase = unseal(kek, id, raw);
      return passphrase && { ...entry, passphrase };
    } finally {
      kek.fill(0);
    }
  }

  function clear() {
    for (const filename of fs.readdirSync(dir).filter((name) => slotPattern.test(name))) drop(filename);
    if (privateDirectory(kekDir)) fs.rmSync(kekFile, { force: true });
  }

  return { stage, storeSecret, unlock, drop, clear };
}

module.exports = { createVault };
