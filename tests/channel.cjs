"use strict";

const vm = require("node:vm");
const fsSync = require("node:fs");
const fs = require("node:fs/promises");
const path = require("node:path");
const { join, dirname, sep } = path;
const { randomUUID, createHash } = require("node:crypto");

module.exports = function channel(t, answer = async () => true, seed = true) {
  const { i, lib } = t;
  if (seed) lib.secret = "synthetic";
  if (seed) lib.db.items = [{ id: 1, files: [{ key: "k", name: "doc.txt" }] }];
  const code = fsSync.readFileSync(join(__dirname, "..", "main.js"), "utf8");
  const sender = {
    mainFrame: {
      processId: 51,
      frameToken: "frame-a",
      url: "file:///app/index.html",
      isDestroyed: () => false,
      detached: false,
    },
    send() {},
    isCrashed: () => false,
    isDestroyed: () => false,
  };
  const event = { sender, senderFrame: sender.mainFrame, processId: 51, type: "frame" };
  const handlers = {};
  const listeners = {};
  const libraryMod = require("../library");
  const ctx = {
    __dirname: "/app",
    path,
    join,
    dirname,
    sep,
    fsSync,
    fs,
    randomUUID,
    createHash,
    hash: require("../chunks").hash,
    ...libraryMod,
    organizeTemplates: require("../organize-templates"),
    organizeEngine: require("../organize-engine"),
    organizeAi: require("../organize-ai"),
    organizeAiTokens: new (require("../organize-ai").OrganizeAiTokenStore)(),
    abortOrganizePlan() {},
    prepareAttachments: require("../ai-content").prepareAttachments,
    detect: async () => ({}),
    validate: () => ({}),
    ModelError: require("../providers").ModelError,
    require(id) {
      if (id === "node:url") return require(id);
      return require(id.startsWith("./") ? join("..", id) : id);
    },
    app: { getPath: () => join(i.profile, "tmp"), quit() { ctx._appQuitCalls = (ctx._appQuitCalls || 0) + 1; } },
    dialog: {
      showOpenDialog: async () => ({ filePaths: [] }),
      showSaveDialog: async () => ({}),
      showMessageBox: async () => ({ response: (await answer()) ? 1 : 0 }),
    },
    shell: { showItemInFolder() {}, openPath: async () => "" },
    win: {
      webContents: sender,
      isDestroyed: () => false,
      close() { ctx._winCloseCalls = (ctx._winCloseCalls || 0) + 1; },
    },
    lib,
    content: i,
    config: i.profile,
    models: { config: { mode: "off", cli: {} }, view: () => ({}), cancel() {}, run: async () => true, save: async () => ({}) },
    selectedCLI: null,
    accessToken: "t",
    dirty: false,
    draftGeneration: 0,
    busy: false,
    organizePlanBusy: false,
    cancelled: false,
    closing: false,
    allowClose: false,
    quitDecision: null,
    quitGeneration: 0,
    pendingQuitIntent: false,
    switchingLibrary: false,
    chosen: null,
    defaultPath: join(i.profile, "default-lib"),
    tickets: new Map(),
    rebuildTokens: new Map(),
    confirm: answer,
    ipcMain: {
      handle: (k, f) => (handlers[k] = f),
      on: (k, f) => (listeners[k] = f),
    },
    Buffer,
    process,
    console,
    setTimeout,
    clearTimeout,
    Promise,
    Error,
    Map,
    Set,
    Symbol,
    URL,
    Object,
    Array,
    Number,
    String,
    Boolean,
    JSON,
    BigInt,
    Date,
    Math,
    RegExp,
    Uint8Array,
    AbortController,
  };

  const startIdx = code.indexOf('const sessionError =');
  const endIdx = code.indexOf("app.commandLine.appendSwitch");
  vm.runInNewContext(code.slice(startIdx, endIdx), ctx);

  return {
    ctx,
    async rebuild(session = ctx.accessToken, intent = "rebuild") {
      const entry = "settingsRebuild";
      const request = await handlers["local-rebuild-prepare"](event, entry, session, intent);
      if (!request) return { error: "重建准备失败" };
      return handlers["local-rebuild-activate"](event, entry, session, request, "338/e5175", intent);
    },
    raw: (name, cmd, arg, session) => handlers[name](event, cmd, arg, session),
    signal: (name, ...args) => listeners[name](event, ...args),
    call: (cmd, arg) => handlers.library(event, cmd, arg, ctx.accessToken),
    model: (cmd, arg) => handlers.models(event, cmd, arg, ctx.accessToken),
    suggest: () => handlers.models(event, "suggest", { includeText: true }, ctx.accessToken),
  };
};
