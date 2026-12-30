"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const MODEL_UI_SRC = fs.readFileSync(
  path.join(__dirname, "..", "model-ui.js"),
  "utf8",
);

function makeNode(id, extra = {}) {
  const node = {
    id,
    value: "",
    textContent: "",
    innerHTML: "",
    placeholder: "",
    checked: false,
    hidden: false,
    disabled: false,
    focusCalls: [],
    focus(opts) {
      this.focusCalls.push(opts || null);
    },
    closest() {
      return null;
    },
    querySelector() {
      return null;
    },
    insertAdjacentHTML(_pos, html) {
      this.innerHTML += html;
    },
    ...extra,
  };
  return node;
}

function createHarness(overrides = {}) {
  const nodes = {};
  const getNode = (id) => {
    if (!nodes[id]) nodes[id] = makeNode(id);
    return nodes[id];
  };
  const events = [];
  const state = {
    modal: "",
    page: "settings",
    switching: false,
    accessToken: "tok-1",
    renderCount: 0,
    closeCount: 0,
    draftHintsCount: 0,
    renderReviewCount: 0,
    toastHistory: [],
    bodyScrollTop: 180,
    modelsBtnFocusCalls: [],
  };

  const modelsBtn = {
    focus(opts) {
      state.modelsBtnFocusCalls.push(opts || null);
      events.push("focus:modelsBtn");
    },
  };
  nodes.body = makeNode("body", {
    get scrollTop() {
      return state.bodyScrollTop;
    },
    set scrollTop(v) {
      state.bodyScrollTop = v;
    },
    querySelector(sel) {
      return sel === '[data-a="models"]' ? modelsBtn : null;
    },
  });
  nodes.overlay = makeNode("overlay", {
    querySelector(sel) {
      if (sel === ".review" && state.modal === "batch") return {};
      return null;
    },
  });
  nodes.toast = makeNode("toast", { inert: false });

  const makePanel = () => {
    const clearBtn = makeNode("clearModelsBtn");
    const panel = {
      querySelector(sel) {
        return sel === '[data-a="clearModels"]' ? clearBtn : null;
      },
    };
    const modelState = makeNode("modelState", {
      closest(sel) {
        return sel === ".modelPanel" ? panel : null;
      },
    });
    nodes.modelState = modelState;
    nodes.clearModelsBtn = clearBtn;
    nodes.provider = makeNode("provider");
    nodes.modelFields = makeNode("modelFields");
    nodes.enableModel = makeNode("enableModel");
    nodes.testModel = makeNode("testModel");
    nodes.adapter = makeNode("adapter");
    nodes.program = makeNode("program");
    nodes.cliFile = makeNode("cliFile");
    nodes.cliArgs = makeNode("cliArgs");
    nodes.proxyMode = makeNode("proxyMode");
    nodes.proxyFields = makeNode("proxyFields");
    nodes.proxyUrl = makeNode("proxyUrl");
    nodes.endpoint = makeNode("endpoint");
    nodes.apiKey = makeNode("apiKey");
    nodes.clearKey = makeNode("clearKey");
    nodes.modelName = makeNode("modelName");
    nodes.foundModels = makeNode("foundModels");
    nodes.localModels = makeNode("localModels");
    return { modelState, clearBtn };
  };

  const calls = [];
  const desktop = {
    async models(cmd, arg, session) {
      calls.push({ cmd, arg, session });
      if (overrides.onModels) return overrides.onModels(cmd, arg, session);
      if (cmd === "detect") return { data: { codex: "/usr/local/bin/codex", node: "/usr/bin/node" } };
      if (cmd === "cancel") return { data: true };
      if (cmd === "test") return { data: { network: "直连" } };
      if (cmd === "clear") {
        return {
          data: {
            mode: "off",
            ollama: { url: "http://127.0.0.1:11434", model: "" },
            api: { url: "", model: "" },
            cli: { adapter: "codex", file: "", args: [], model: "" },
            credential: "未设置",
          },
        };
      }
      if (cmd === "save") {
        const { mode, config, key } = arg;
        return {
          data: {
            mode,
            ollama:
              mode === "ollama"
                ? { url: config.url || "", model: config.model || "" }
                : { url: "http://127.0.0.1:11434", model: "" },
            api:
              mode === "api"
                ? { url: config.url || "", model: config.model || "" }
                : { url: "", model: "" },
            cli:
              mode === "cli"
                ? {
                    adapter: config.adapter || "codex",
                    file: config.file || "",
                    args: config.args || [],
                    proxy: config.proxy,
                    model: config.model || "",
                  }
                : { adapter: "codex", file: "", args: [], model: "" },
            credential: key ? "已保存" : "未设置",
          },
        };
      }
      return { data: null };
    },
  };

  const ctx = {
    $: (id) => getNode(id),
    esc: (s) => String(s ?? ""),
    i: () => "",
    btn: (a, t) => `<button data-a="${a}">${t}</button>`,
    unwrap: (r) => {
      if (r?.error) throw new Error(r.error);
      return r?.data;
    },
    desktop,
    window: {
      confirm: overrides.confirm || (() => true),
    },
    extractionHints: new Map(),
    draft: [],
    plan: [],
    settings: { id: "lib-1", rev: 1 },
    working: 0,
    get modal() {
      return state.modal;
    },
    set modal(v) {
      state.modal = v;
    },
    get page() {
      return state.page;
    },
    set page(v) {
      state.page = v;
    },
    get switching() {
      return state.switching;
    },
    set switching(v) {
      state.switching = v;
    },
    get accessToken() {
      return state.accessToken;
    },
    set accessToken(v) {
      state.accessToken = v;
    },
    openDialog(kind, _title, html) {
      state.modal = kind;
      nodes.toast.inert = true;
      events.push("openDialog:" + kind);
      if (kind === "models") {
        makePanel();
        nodes.provider.value = ctx.getSettings().mode;
      } else {
        delete nodes.modelState;
      }
      nodes.overlay.innerHTML = html;
    },
    closeDialog() {
      state.closeCount++;
      events.push("closeDialog:" + state.modal);
      if (state.modal === "models") ctx.stopProbe();
      state.modal = "";
      nodes.toast.inert = false;
      nodes.overlay.innerHTML = "";
      delete nodes.modelState;
    },
    render() {
      state.renderCount++;
      events.push("render:" + ctx.providerLabel());
      // Preserve body scrollTop like real renderer.js render(false)
      const y = nodes.body.scrollTop;
      nodes.body.innerHTML = ctx.modelCard();
      nodes.body.scrollTop = y;
    },
    draftHints() {
      state.draftHintsCount++;
      events.push("draftHints:" + ctx.providerLabel());
    },
    renderReview() {
      state.renderReviewCount++;
      events.push("renderReview:" + ctx.providerLabel());
    },
    msg(text) {
      state.toastHistory.push({ text, toastInert: nodes.toast.inert, modal: state.modal });
      events.push("msg:" + text);
    },
  };

  vm.runInNewContext(
    MODEL_UI_SRC +
      "\n;this.getSettings = () => modelSettings; this.setSettings = (v) => { modelSettings = v; };",
    ctx,
  );
  ctx.setSettings({
    mode: "off",
    ollama: { url: "http://127.0.0.1:11434", model: "" },
    api: { url: "", model: "" },
    cli: { adapter: "codex", file: "", args: [], model: "" },
    credential: "未设置",
  });
  return { ctx, nodes, state, calls, events };
}

test("CLI 模式点击保存并启用成功后关闭弹窗、刷新设置页、弹出 toast 并恢复焦点，再次打开无残留", async () => {
  const { ctx, nodes, state, events } = createHarness();
  await ctx.modelAction("models");
  assert.equal(state.modal, "models");

  nodes.provider.value = "cli";
  ctx.fields("cli");
  nodes.adapter.value = "codex";
  ctx.programFields();
  nodes.cliFile.value = "/usr/local/bin/codex";
  nodes.proxyMode.value = "auto";
  nodes.modelName.value = "gpt-6.3-astra";

  await ctx.modelAction("saveModels");

  assert.equal(state.modal, "", "保存成功后应关闭模型接入弹窗");
  assert.equal(state.closeCount, 1);
  assert.equal(state.bodyScrollTop, 180, "不应破坏页面滚动位置");
  assert.match(nodes.body.innerHTML, /Codex · gpt-6\.3-astra/);
  assert.equal(state.toastHistory.length, 1);
  assert.equal(state.toastHistory[0].text, "已保存 · Codex · gpt-6.3-astra");
  assert.equal(state.toastHistory[0].toastInert, false, "应在关闭弹窗解除 inert 后再弹出 toast");
  assert.equal(state.toastHistory[0].modal, "");
  assert.equal(state.modelsBtnFocusCalls.length, 1);
  assert.equal(state.modelsBtnFocusCalls[0]?.preventScroll, true);
  assert(
    events.indexOf("closeDialog:models") < events.indexOf("msg:已保存 · Codex · gpt-6.3-astra"),
    "closeDialog 必须先于 msg",
  );

  // 再次打开弹窗：状态干净、按钮未卡死、可直接测试连接
  await ctx.modelAction("models");
  assert.equal(state.modal, "models");
  assert.equal(nodes.modelState.textContent, "");
  assert.equal(nodes.enableModel.disabled, false);
  assert.equal(nodes.testModel.hidden, false);
  assert.equal(nodes.testModel.disabled, false);
});

test("API 模式点击保存并启用成功后关闭弹窗、清空 DOM 密钥、刷新状态并弹出含密钥提示的 toast", async () => {
  const { ctx, nodes, state } = createHarness();
  await ctx.modelAction("models");

  nodes.provider.value = "api";
  ctx.fields("api");
  nodes.endpoint.value = "https://api.example.com/v1";
  nodes.modelName.value = "gpt-5";
  nodes.apiKey.value = "sk-synthetic-test-only";
  const keyInput = nodes.apiKey;

  await ctx.modelAction("saveModels");

  assert.equal(state.modal, "");
  assert.equal(state.closeCount, 1);
  assert.equal(keyInput.value, "", "保存成功后应清空密码框中的密钥");
  assert.match(nodes.body.innerHTML, /OpenAI 兼容 API · gpt-5/);
  assert.equal(state.toastHistory.length, 1);
  assert.equal(state.toastHistory[0].text, "已保存 · OpenAI 兼容 API · gpt-5 · 密钥已保存");
  assert.equal(state.toastHistory[0].toastInert, false);
});

test("Ollama 与关闭模型(off) 保存成功后同样关闭弹窗、刷新并给出清晰反馈", async () => {
  const { ctx, nodes, state } = createHarness();
  await ctx.modelAction("models");
  nodes.provider.value = "ollama";
  ctx.fields("ollama");
  nodes.endpoint.value = "http://127.0.0.1:11434";
  nodes.modelName.value = "qwen3:8b";

  await ctx.modelAction("saveModels");
  assert.equal(state.modal, "");
  assert.equal(state.toastHistory.at(-1).text, "已保存 · 本机 Ollama · qwen3:8b");

  await ctx.modelAction("models");
  nodes.provider.value = "off";
  ctx.fields("off");
  await ctx.modelAction("saveModels");
  assert.equal(state.modal, "");
  assert.equal(state.toastHistory.at(-1).text, "已保存 · 关闭 · 离线文本匹配");
  assert.match(nodes.body.innerHTML, /关闭 · 离线文本匹配/);
});

test("保存失败或校验错误时弹窗保持打开、展示错误、保留用户输入（含密钥）并恢复按钮可重试", async () => {
  let failMessage = "请通过文件选择器指定程序";
  const { ctx, nodes, state } = createHarness({
    onModels(cmd) {
      if (cmd === "detect") return { data: {} };
      if (cmd === "save") return { error: failMessage };
      return { data: true };
    },
  });

  // 1) CLI 失败路径
  await ctx.modelAction("models");
  nodes.provider.value = "cli";
  ctx.fields("cli");
  nodes.adapter.value = "codex";
  ctx.programFields();
  nodes.cliFile.value = "/tmp/fake-cli";
  nodes.modelName.value = "gpt-6.3-astra";

  await ctx.modelAction("saveModels");
  assert.equal(state.modal, "models", "保存失败必须保持弹窗打开");
  assert.equal(state.closeCount, 0);
  assert.equal(nodes.modelState.textContent, "请通过文件选择器指定程序");
  assert.equal(nodes.cliFile.value, "/tmp/fake-cli", "失败后应保留可执行文件输入");
  assert.equal(nodes.modelName.value, "gpt-6.3-astra", "失败后应保留模型名输入");
  assert.equal(nodes.enableModel.disabled, false, "失败后应恢复按钮可用");
  assert.equal(state.toastHistory.length, 0);

  // 2) API 失败路径（含用户已填密钥不得丢失）
  failMessage = "已取消启用";
  nodes.provider.value = "api";
  ctx.fields("api");
  nodes.endpoint.value = "https://api.example.com/v1";
  nodes.modelName.value = "gpt-5";
  nodes.apiKey.value = "sk-keep-on-failure";

  await ctx.modelAction("saveModels");
  assert.equal(state.modal, "models");
  assert.equal(state.closeCount, 0);
  assert.equal(nodes.modelState.textContent, "已取消启用");
  assert.equal(nodes.endpoint.value, "https://api.example.com/v1");
  assert.equal(nodes.modelName.value, "gpt-5");
  assert.equal(nodes.apiKey.value, "sk-keep-on-failure", "保存失败不得清空用户刚填的密钥");
  assert.equal(nodes.enableModel.disabled, false);
});

test("防重入：保存进行中重复触发仅发出一次 save 请求且禁用按钮，完成后可干净再打开", async () => {
  let resolveSave;
  let saveCalls = 0;
  const { ctx, nodes, state } = createHarness({
    onModels(cmd, arg) {
      if (cmd === "detect") return { data: { codex: "/usr/local/bin/codex" } };
      if (cmd === "save") {
        saveCalls++;
        return new Promise((resolve) => {
          resolveSave = () =>
            resolve({
              data: {
                mode: "cli",
                ollama: { url: "", model: "" },
                api: { url: "", model: "" },
                cli: { adapter: "codex", file: arg.config.file, args: [], model: arg.config.model },
                credential: "未设置",
              },
            });
        });
      }
      return { data: true };
    },
  });

  await ctx.modelAction("models");
  nodes.provider.value = "cli";
  ctx.fields("cli");
  nodes.cliFile.value = "/usr/local/bin/codex";
  nodes.modelName.value = "gpt-6.3-astra";

  const p1 = ctx.modelAction("saveModels");
  assert.equal(saveCalls, 1);
  assert.equal(nodes.enableModel.disabled, true);
  assert.equal(nodes.clearModelsBtn.disabled, true);
  assert.equal(nodes.modelState.textContent, "正在保存…");

  // 并发二次点击与测试点击均被拦截
  const p2 = ctx.modelAction("saveModels");
  const p3 = ctx.modelAction("modelTest");
  assert.equal(saveCalls, 1, "保存进行中不得重复提交");

  resolveSave();
  await Promise.all([p1, p2, p3]);
  assert.equal(state.modal, "");
  assert.equal(state.closeCount, 1);

  // 再次打开状态完全干净
  await ctx.modelAction("models");
  assert.equal(state.modal, "models");
  assert.equal(nodes.enableModel.disabled, false);
  assert.equal(nodes.modelState.textContent, "");
});

test("异步切换至快速收集或资料详情弹窗时，保存完成绝不误关下层弹窗且仍刷新调用方视图", async () => {
  for (const otherModal of ["capture", "detail"]) {
    let resolveSave;
    const { ctx, nodes, state } = createHarness({
      onModels(cmd, arg) {
        if (cmd === "detect") return { data: { codex: "/usr/local/bin/codex" } };
        if (cmd === "save") {
          return new Promise((resolve) => {
            resolveSave = () =>
              resolve({
                data: {
                  mode: "cli",
                  ollama: { url: "", model: "" },
                  api: { url: "", model: "" },
                  cli: { adapter: "codex", file: arg.config.file, args: [], model: arg.config.model },
                  credential: "未设置",
                },
              });
          });
        }
        return { data: true };
      },
    });

    await ctx.modelAction("models");
    nodes.provider.value = "cli";
    ctx.fields("cli");
    nodes.cliFile.value = "/usr/local/bin/codex";
    nodes.modelName.value = "gpt-6.3-astra";

    const pending = ctx.modelAction("saveModels");
    // 模拟异步保存期间已切入快速收集/资料详情弹窗
    ctx.openDialog(otherModal, otherModal === "capture" ? "快速收集" : "资料详情", '<div id="aiHint"></div>');
    const closeBefore = state.closeCount;

    resolveSave();
    await pending;

    assert.equal(state.modal, otherModal, `绝不能误关 ${otherModal} 弹窗`);
    assert.equal(state.closeCount, closeBefore, "不得对非模型接入弹窗调用 closeDialog");
    assert.equal(state.modelsBtnFocusCalls.length, 0, "不得从其他弹窗抢夺焦点");
    if (otherModal === "capture") {
      assert.equal(state.draftHintsCount, 1, "快速收集弹窗打开时应刷新其 AI 建议区");
    }
    assert.equal(state.toastHistory.at(-1).text, "已保存 · Codex · gpt-6.3-astra");
  }
});

test("保存关闭后再次打开执行测试连接保持弹窗打开，清除全部配置维持既有行为", async () => {
  const { ctx, nodes, state } = createHarness();
  await ctx.modelAction("models");
  nodes.provider.value = "cli";
  ctx.fields("cli");
  nodes.cliFile.value = "/usr/local/bin/codex";
  nodes.modelName.value = "gpt-6.3-astra";
  await ctx.modelAction("saveModels");
  assert.equal(state.modal, "");

  // 重新打开并测试连接 -> 保持弹窗打开以便查看结果
  await ctx.modelAction("models");
  const closeBefore = state.closeCount;
  await ctx.modelAction("modelTest");
  assert.equal(state.modal, "models", "测试连接必须保持弹窗打开");
  assert.equal(state.closeCount, closeBefore);
  assert.match(nodes.modelState.textContent, /连接成功 · 直连/);

  // 清除全部配置 -> 维持既有行为（弹窗内提示“已清除全部配置”并刷新底页）
  await ctx.modelAction("clearModels");
  assert.equal(state.modal, "models");
  assert.equal(state.closeCount, closeBefore);
  assert.equal(nodes.modelState.textContent, "已清除全部配置");
  assert.match(nodes.body.innerHTML, /关闭 · 离线文本匹配/);
});
