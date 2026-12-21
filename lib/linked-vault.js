"use strict";

const { createCipheriv, createDecipheriv, randomBytes, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { privateDirectory, readPrivate, writePrivate } = require("./linked-storage.js");

const slotPattern = /^key-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const secretName = "push-secret.key";
const context = (id) => Buffer.from("abacat linked signing key v1 " + id);

function seal(kek, aad, secret) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", kek, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()]);
  return ["enc", "v1", nonce.toString("base64url"), ciphertext.toString("base64url"),
    cipher.getAuthTag().toString("base64url")].join(":");
}

function unseal(kek, aad, raw) {
  const match = /^enc:v1:([\w-]{16}):([\w-]+):([\w-]{22})$/.exec(raw.toString("utf8"));
  if (!match) return null;
  try {
    const [, nonce, ciphertext, tag] = match;
    const cipher = createDecipheriv("aes-256-gcm", kek, Buffer.from(nonce, "base64url"));
    cipher.setAAD(aad);
    cipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([cipher.update(Buffer.from(ciphertext, "base64url")), cipher.final()]);
  } catch {
    return null;
  }
}

function createSecretBox(kekDir) {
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

  return {
    encrypt(aad, secret) {
      const kek = key(true);
      try { return seal(kek, aad, secret); }
      finally { kek.fill(0); }
    },
    decrypt(aad, raw) {
      const kek = key(false);
      if (!kek) return null;
      try { return unseal(kek, aad, raw); }
      finally { kek.fill(0); }
    },
  };
}

function createVault(dir, kekDir) {
  const box = createSecretBox(kekDir);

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
    writePrivate(path.join(entry.folder, secretName), box.encrypt(context(entry.id), secret));
  }

  function unlock(id) {
    const entry = slot(id);
    if (!entry || !readPrivate(entry.file)) return null;
    const raw = readPrivate(path.join(entry.folder, secretName), 8192);
    const passphrase = raw && box.decrypt(context(id), raw);
    return passphrase && { ...entry, passphrase };
  }

  function clear() {
    for (const filename of fs.readdirSync(dir).filter((name) => slotPattern.test(name))) drop(filename);
    if (privateDirectory(kekDir)) fs.rmSync(path.join(kekDir, secretName), { force: true });
  }

  return { stage, storeSecret, unlock, drop, clear };
}

module.exports = { createVault, createSecretBox };
