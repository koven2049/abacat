"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../dashboard/public/management.js"), "utf8");
const now = Date.parse("2026-01-01T00:00:00Z");
const enrollment = "/devices/enrollment";
const code = "A".repeat(43);
const result = {
  origin: "https://dashboard.example.test", code, command: `old command ${code}`,
  expiresAt: new Date(now + 10_000).toISOString(), requestId: "request-id",
};
const flush = () => new Promise((resolve) => setImmediate(resolve));

function screen(api, protocol = "https:", clipboard = { writeText: () => assert.fail("Unexpected clipboard write") }) {
  let focused;
  class Element extends EventTarget {
    constructor(tag, className, value) {
      super();
      this.tag = tag;
      this.className = className;
      this.valueText = value ?? "";
      this.children = [];
      this.attrs = new Map();
      this.classList = { add: () => {} };
    }
    get textContent() { return this.valueText + this.children.map((child) => child.textContent ?? child).join(""); }
    set textContent(text) { this.replaceChildren(); this.valueText = text; }
    get childElementCount() { return this.children.filter((child) => child instanceof Element).length; }
    get isConnected() { return this === body || this.parent?.isConnected; }
    setAttribute(key, value) { this.attrs.set(key, value); }
    getAttribute(key) { return this.attrs.get(key); }
    append(...items) { this.insert(false, items); }
    prepend(...items) { this.insert(true, items); }
    insert(first, items) {
      for (const item of items) if (item instanceof Element) item.parent = this;
      if (first) this.children.unshift(...items);
      else this.children.push(...items);
    }
    replaceChildren() {
      for (const child of this.children) if (child instanceof Element) child.parent = undefined;
      this.children = [];
      this.valueText = "";
    }
    remove() {
      if (!this.parent) return;
      this.parent.children = this.parent.children.filter((item) => item !== this);
      this.parent = undefined;
    }
    focus() { focused = this; }
    closest() { return null; }
    contains(other) { return this === other || this.children.some((child) => child.contains?.(other)); }
    showModal() { this.open = true; }
    close() { this.open = false; this.dispatchEvent(new Event("close")); }
    requestSubmit() { this.dispatchEvent(new Event("submit", { cancelable: true })); }
    querySelector() { return find(this, (item) => item.tag === "button" && item.type === "submit"); }
  }
  function find(root, predicate) {
    if (root instanceof Element) {
      if (predicate(root)) return root;
      for (const child of root.children) {
        const result = find(child, predicate);
        if (result) return result;
      }
    }
  }
  const node = (tag, css, value) => new Element(tag, css, value);
  const body = node("body");
  const anchor = node("button");
  body.append(anchor);
  const document = { body, get activeElement() { return focused ?? body; } };
  class FormData {
    constructor(form) { this.form = form; }
    get(key) {
      const field = find(this.form, (item) => item.name === key);
      if (field?.type === "checkbox") return field.checked ? "on" : null;
      return field?.value ?? find(field, (item) => item.tag === "option")?.value ?? null;
    }
    has(key) { return this.get(key) !== null; }
  }
  const createManagement = vm.runInNewContext(source.replace("export function", "function") + "\ncreateManagement", {
    document, FormData, location: { protocol }, navigator: { clipboard },
    AbortController, URL, Date, setTimeout, clearTimeout,
  });
  const button = (label, callback) => {
    const control = node("button", null, label);
    control.click = () => callback(control);
    return control;
  };
  const manager = createManagement({
    api, node, button, t: (_, en) => en, timeText: (value) => node("time", null, value),
    setBusy: (form, busy) => form.setAttribute("aria-busy", String(busy)),
    appendCopy: (parent, value, label) => parent.append(node("code", null, value), button(label)),
    setFieldError: (form, message) => { find(form, (item) => item.className === "field-error").textContent = message; },
  });
  return {
    open(options) { manager.enroll(anchor, options); return find(body, (item) => item.tag === "dialog"); },
    form: (dialog) => find(dialog, (item) => item.tag === "form"),
    field: (dialog, name) => find(dialog, (item) => item.name === name),
    control: (dialog, label) => find(dialog, (item) => item.tag === "button" && item.textContent === label),
  };
}

test("Add device preflights HTTPS before requesting a code", () => {
  const view = screen(() => assert.fail("HTTP must not request a code"), "http:");
  const dialog = view.open();
  assert.equal(view.form(dialog), undefined);
  assert.match(dialog.textContent, /HTTPS address/);
  view.control(dialog, "Close").click();
  assert.equal(dialog.open, false);
});

test("Closing an enrollment aborts an in-flight status check and erases its code", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now });
  const started = Promise.withResolvers();
  let polls = 0;
  const view = screen(async (url, options) => {
    if (url === enrollment) return result;
    polls++;
    const pending = Promise.withResolvers();
    options.signal.addEventListener("abort", () => pending.reject(Error("Aborted")), { once: true });
    started.resolve(options.signal);
    return pending.promise;
  });
  const dialog = view.open({ onChange: () => assert.fail("An unclaimed request cannot add a device") });
  view.form(dialog).requestSubmit();
  const signal = await started.promise;
  assert.ok(dialog.textContent.includes(code));
  view.control(dialog, "Close").click();
  t.mock.timers.tick(20_000);
  await flush();
  assert.ok(signal.aborted);
  assert.ok(!dialog.textContent.includes(code));
  assert.equal(polls, 1);
});

test("Add device waits for authorization and receipt independently and removes the code on claim", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now });
  const requests = [];
  const statuses = [{ status: "pending" }, { status: "linked" }, { status: "synced", name: "Test device",
    agents: [{ id: "codex", status: "ok" }, { id: "/some/path", status: "blocked" }] }];
  let updates = 0;
  const view = screen(async (url, options) => {
    requests.push([url, options]);
    return url === enrollment ? result : statuses.shift();
  });
  const dialog = view.open({ onChange: () => updates++ });
  assert.equal(view.field(dialog, "enroll-name").required, undefined);
  view.form(dialog).requestSubmit();
  await flush();
  assert.equal(JSON.stringify(requests[0][1].body), '{"history":"all","autoSync":true}');
  assert.equal(requests[1][0], `${enrollment}/request-id`);
  assert.match(dialog.textContent, /Waiting for authorization/);
  assert.equal(dialog.textContent.split(code).length - 1, 1);
  assert.match(dialog.textContent, /node bin\/abacat\.js enroll "https:\/\/dashboard\.example\.test"/);
  assert.doesNotMatch(dialog.textContent, /old command/);

  t.mock.timers.tick(2000);
  await flush();
  assert.match(dialog.textContent, /Authorized\. Waiting for first sync/);
  assert.ok(!dialog.textContent.includes(code));
  assert.doesNotMatch(dialog.textContent, /First sync received/);

  t.mock.timers.tick(2000);
  await flush();
  assert.match(dialog.textContent, /First sync received.*Test device.*Codex · Readable/);
  assert.doesNotMatch(dialog.textContent, /some\/path/);
  view.control(dialog, "Done").click();
  t.mock.timers.tick(20_000);
  assert.equal(requests.length, 4);
  assert.equal(updates, 1);
  assert.equal(requests[0][1].signal.aborted, true);
});

test("Reauthorization confirms the selected device and can retry status and expired codes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now });
  const replaceId = "00000000-0000-4000-8000-000000000000";
  const requests = [];
  let polls = 0;
  const view = screen(async (url, options) => {
    if (url !== enrollment) {
      if (++polls === 1) throw Error("offline");
      return { status: polls === 2 ? "expired" : polls === 3 ? "pending" : "empty" };
    }
    requests.push(options.body);
    return { ...result, history: "today", autoSync: false };
  });
  const dialog = view.open({ replacement: { id: replaceId, name: "Test device" } });
  assert.match(dialog.textContent, /ReauthorizeTest device.*previous authorization/);
  assert.equal(view.field(dialog, "enroll-history"), undefined);
  assert.equal(requests.length, 0);
  view.form(dialog).requestSubmit();
  await flush();
  assert.match(dialog.textContent, /existing device/);
  assert.doesNotMatch(dialog.textContent, /--today|--manual/);
  assert.match(dialog.textContent, /Connection status is temporarily unavailable/);
  view.control(dialog, "Retry").click();
  await flush();
  assert.match(dialog.textContent, /The code expired/);
  assert.ok(!dialog.textContent.includes(code));
  view.control(dialog, "Generate new code").click();
  await flush();
  assert.equal(JSON.stringify(requests), JSON.stringify([{ replaceId }, { replaceId }]));
  assert.match(dialog.textContent, /Waiting for authorization/);
  t.mock.timers.tick(2000);
  await flush();
  assert.match(dialog.textContent, /Connected\. No usage to sync yet/);
  assert.doesNotMatch(dialog.textContent, /First sync received/);
  view.control(dialog, "Done").click();
});

test("Connection details copy in two lines and the advanced command carries only the chosen options", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now });
  const copied = [];
  const view = screen(async (url, options) => {
    if (url !== enrollment) throw Error("offline");
    assert.equal(JSON.stringify(options.body), '{"name":"Fixture","history":"today","autoSync":false}');
    return { ...result, history: "today", autoSync: false };
  }, "https:", { writeText: async (value) => copied.push(value) });
  const dialog = view.open();
  view.field(dialog, "enroll-name").value = "  Fixture  ";
  view.field(dialog, "enroll-history").value = "today";
  view.field(dialog, "enroll-auto-sync").checked = false;
  view.form(dialog).requestSubmit();
  await flush();
  assert.match(dialog.textContent, /node bin\/abacat\.js enroll "https:\/\/dashboard\.example\.test" --today --manual/);
  await view.control(dialog, "Copy connection details").click();
  assert.deepEqual(copied, [`${result.origin}\n${code}`]);
  assert.equal(dialog.textContent.split(code).length - 1, 1);
  t.mock.timers.tick(10_000);
  assert.ok(!dialog.textContent.includes(code), "The code must disappear with an unavailable status endpoint");
  view.control(dialog, "Close").click();
});
