let modelSettings = { mode: "off" },
  detected = {},
  analysisJob,
  draftResult,
  probe,
  savingModelJob;
const labels = {
  off: "关闭 · 离线文本匹配",
  ollama: "本机 Ollama",
  api: "OpenAI 兼容 API",
  cli: "命令行 CLI",
  codex: "Codex",
  gemini: "Gemini CLI",
  custom: "自定义 CLI",
  auto: "自动检测",
  direct: "直连",
  manual: "手动配置",
};
const modelCall = async (cmd, arg) => {
  const session = accessToken;
  if (switching) {
    if (cmd === "cancel") return;
    throw Error("正在切换资料库");
  }
  const reply = await desktop.models(cmd, arg, session);
  if (cmd === "cancel") return;
  if (session !== accessToken) throw Error("资料库会话已变化");
  return unwrap(reply);
};
function providerLabel() {
  const { mode } = modelSettings;
  if (mode === "off") return labels.off;
  const c = modelSettings[mode];
  return (labels[c.adapter] || labels[mode]) + " · " + (c.model || "默认模型");
}
function modelCard() {
  return (
    '<section class="setcard"><div class="row"><span class="symbol">' +
    i("spark") +
    '</span><div class="grow"><h3>模型接入</h3><small>' +
    esc(modelSettings.warning || providerLabel()) +
    "<br>仅在主动请求时分析当前条目，失败时保留离线建议。</small></div>" +
    btn("models", "配置模型") +
    "</div></section>"
  );
}
function selectModel(id, modes, value) {
  return (
    '<select id="' +
    id +
    '">' +
    modes
      .map(
        (m) =>
          '<option value="' +
          m +
          '" ' +
          (value === m ? "selected" : "") +
          ">" +
          labels[m] +
          "</option>",
      )
      .join("") +
    "</select>"
  );
}
function stopProbe() {
  if (probe) {
    probe = null;
    modelCall("cancel");
  }
}
function fields(mode) {
  stopProbe();
  const c = modelSettings[mode];
  $("modelState").textContent = "";
  $("modelFields").innerHTML =
    mode === "off"
      ? '<p class="small">不调用模型。继续使用本机目录与历史资料进行文本匹配。</p>'
      : (mode === "cli"
          ? "<label>程序</label>" +
            selectModel(
              "adapter",
              ["codex", "gemini", "custom"],
              c.file ? c.adapter : "codex",
            ) +
            '<div id="program"></div>'
          : '<label for="endpoint">' +
            (mode === "api" ? "Base URL · 远程需 HTTPS" : "本机服务地址") +
            '</label><input id="endpoint" value="' +
            esc(c.url) +
            '">' +
            (mode === "api"
              ? '<label for="apiKey">密钥（可选） · ' +
                esc(modelSettings.credential) +
                '</label><input id="apiKey" type="password" autocomplete="new-password" placeholder="留空沿用，更换地址会移除旧密钥"><label><input type="checkbox" id="clearKey"> 删除已有密钥</label>'
              : btn("modelList", "查询本机模型") +
                '<div id="foundModels"></div>')) +
        '<label for="modelName">模型名</label><input id="modelName" value="' +
        esc(c.model) +
        '">' +
        '<p class="small">主动分析时发送当前标题、正文节选、备注、附件名及最多 24 个候选目录。每次勾选后另发当前资料的附件正文和 OCR 摘录，不发送原件或历史资料。请先移除敏感内容。' +
        (mode === "ollama"
          ? "请确认本机服务使用离线模型。"
          : "服务或程序可能联网、保留输入并产生费用。") +
        "</p>";
  if (mode === "cli") {
    $("adapter").onchange = programFields;
    programFields();
  }
  $("enableModel").textContent = mode === "off" ? "关闭模型" : "保存并启用";
  $("testModel").hidden = mode === "off" || mode !== modelSettings.mode;
  if (mode !== "off" && $("testModel").hidden)
    $("modelState").textContent = "保存并启用后可用合成文本测试连接";
}
function programFields() {
  const a = $("adapter").value,
    c = modelSettings.cli;
  const file = c.adapter === a && c.file ? c.file : detected[a] || "";
  $("program").innerHTML =
    '<label>可执行文件</label><div class="row"><input class="grow" readonly id="cliFile" value="' +
    esc(file) +
    '" placeholder="未检测到，请手动选择">' +
    btn("pickCLI", "选择…") +
    "</div>" +
    (a === "custom"
      ? '<label for="cliArgs">参数列表 · 每行一个，禁止填写密钥</label><textarea id="cliArgs" rows="3">' +
        esc((c.adapter === a ? c.args : ["run", "{model}"]).join("\n")) +
        "</textarea><small>例如选择 ollama，参数为 run 和 {model}。只使用已安装的模型，避免自动下载。程序须从 stdin 读取，stdout 仅返回 JSON。</small>"
      : "<small>" +
        esc(detected[a] ? "已检测到 " + detected[a] : "未自动检测到该程序") +
        "<br>" +
        esc(
          detected.node
            ? "Node · " + detected.node
            : "未找到 Node，脚本版 CLI 可能无法运行",
        ) +
        "<br>使用程序现有登录状态，无需在这里填写密钥。请先在终端登录。</small>");
  if (a !== "custom") {
    const proxy = c.adapter === a ? c.proxy : null;
    $("program").insertAdjacentHTML(
      "beforeend",
      '<label for="proxyMode">网络代理</label>' +
        selectModel(
          "proxyMode",
          ["auto", "direct", "manual"],
          proxy?.mode || "auto",
        ) +
        '<div id="proxyFields"></div>',
    );
    function showProxy() {
      const mode = $("proxyMode").value;
      $("proxyFields").innerHTML =
        mode === "manual"
          ? '<label for="proxyUrl">HTTP 或 HTTPS 代理地址</label><input id="proxyUrl" autocomplete="off" spellcheck="false" placeholder="http://127.0.0.1:7897" value="' +
            esc(proxy?.url || "") +
            '"><small>须包含端口，不支持账号、密码或路径。仅使用你信任的代理。</small>'
          : "<small>" +
            (mode === "direct"
              ? "不向此程序传入代理环境变量。"
              : "每次调用优先使用环境代理，未设置时检测系统代理，遵循旁路规则。") +
            "</small>";
    }
    $("proxyMode").onchange = showProxy;
    showProxy();
  }
  $("modelName").value = c.adapter === a ? c.model : "";
  $("modelName").placeholder =
    a === "custom" ? "例如 qwen3:8b" : "可留空，沿用 CLI 默认模型";
}
function modelDialog(state = "") {
  openDialog(
    "models",
    "模型接入",
    '<div class="modelPanel"><label for="provider">接入方式</label>' +
      selectModel(
        "provider",
        ["off", "ollama", "api", "cli"],
        modelSettings.mode,
      ) +
      '<div id="modelFields"></div><div class="small" role="status" id="modelState"></div><div class="row modelBtns">' +
      btn("clearModels", "清除全部配置", "outline danger") +
      '<span class="grow"></span><button class="outline" id="testModel" data-a="modelTest">测试连接</button><button class="primary" id="enableModel" data-a="saveModels"></button></div></div>',
  );
  fields(modelSettings.mode);
  $("modelState").textContent = state;
  $("provider").onchange = () => fields($("provider").value);
  $("modelFields").oninput = () => {
    stopProbe();
    $("testModel").hidden = true;
    $("modelState").textContent = "保存并启用后可测试连接";
  };
}
async function modelAction(cmd, x, pointer) {
  if (cmd === "models") {
    detected = await modelCall("detect");
    if (!modal && page === "settings") modelDialog();
    return;
  }
  if (cmd === "analyze") return analyze(x);
  if (cmd === "cancelModel") {
    await modelCall("cancel");
    return;
  }
  if (cmd === "adopt") {
    if (draftResult?.result) {
      $("tags").value = draftResult.result.tags.join("、");
      $("summary").value = draftResult.result.summary;
      $("metadata").open = true;
      $("metadata").scrollIntoView({ block: "nearest" });
    }
    return;
  }
  const status = $("modelState"),
    mode = $("provider").value;
  try {
    if (cmd === "pickCLI") {
      if (savingModelJob) return;
      const file = await modelCall("pick");
      if (file && status === $("modelState")) {
        $("cliFile").value = file;
        $("testModel").hidden = true;
      }
      return;
    }
    if (cmd === "modelTest" || cmd === "modelList") {
      if (savingModelJob) return;
      const list = cmd === "modelList";
      const probeBtn =
        pointer?.target?.closest?.("[data-a]") ||
        (list
          ? $("modelFields")?.querySelector?.('[data-a="modelList"]')
          : $("testModel"));
      const runProbe = async () => {
        status.innerHTML =
          (list ? "正在查询本机服务…" : "正在用合成示例测试，不读取资料库…") +
          btn("cancelModel", "取消");
        const job = (probe = {});
        let data;
        try {
          data = await modelCall(
            list ? "list" : "test",
            list ? { url: $("endpoint").value } : undefined,
          );
        } catch (e) {
          if (probe !== job) return false;
          probe = null;
          throw e;
        }
        if (probe !== job || status !== $("modelState")) return false;
        probe = null;
        if (list) {
          $("foundModels").innerHTML = data.length
            ? '<select id="localModels"><option value="">选择已安装模型</option>' +
              data.map((n) => "<option>" + esc(n) + "</option>").join("") +
              "</select>"
            : "";
          if (data.length)
            $("localModels").onchange = () => {
              $("modelName").value = $("localModels").value;
            };
        }
        status.textContent = list
          ? "找到 " + data.length + " 个模型"
          : "连接成功 · " +
            (data?.network ? data.network + " · " : "") +
            "合成示例返回有效建议";
        return true;
      };
      if (typeof withButtonBusy === "function" && probeBtn) {
        await withButtonBusy(
          probeBtn,
          list ? "正在拉取…" : "正在测试…",
          runProbe,
          {
            minMs: 220,
            doneText: list ? "✓ 已更新列表" : "✓ 连接正常",
            shouldShowDone: (ok) => ok === true,
          },
        );
      } else {
        await runProbe();
      }
      return;
    }
    stopProbe();
    if (savingModelJob) return;
    if (cmd === "clearModels") {
      if (!window.confirm("关闭模型并清除所有接入设置与已存密钥？")) return;
    }
    const job = (savingModelJob = { status });
    const enableBtn = $("enableModel"),
      testBtn = $("testModel"),
      clearBtn = status?.closest?.(".modelPanel")?.querySelector?.('[data-a="clearModels"]');
    const setBusy = (busy) => {
      if (status !== $("modelState")) return;
      if (enableBtn) enableBtn.disabled = busy;
      if (testBtn) testBtn.disabled = busy;
      if (clearBtn) clearBtn.disabled = busy;
    };
    setBusy(true);
    status.textContent = cmd === "clearModels" ? "正在清除配置…" : "正在保存…";
    let saved;
    try {
      if (cmd === "clearModels") {
        saved = await modelCall("clear");
      } else {
        let config = { model: $("modelName")?.value };
        if (mode === "cli")
          Object.assign(config, {
            adapter: $("adapter").value,
            proxy: $("proxyMode")
              ? { mode: $("proxyMode").value, url: $("proxyUrl")?.value }
              : undefined,
            file: $("cliFile").value,
            args: $("cliArgs")?.value.split("\n").filter(Boolean) || [],
          });
        else
          Object.assign(config, {
            url: $("endpoint")?.value,
            clearKey: $("clearKey")?.checked,
          });
        const key = $("apiKey")?.value;
        saved = await modelCall("save", { mode, config, key });
        if (status === $("modelState") && $("apiKey")) $("apiKey").value = "";
      }
    } finally {
      if (savingModelJob === job) savingModelJob = null;
      setBusy(false);
    }
    modelSettings = saved;
    const sameModal = modal === "models" && status === $("modelState");
    if (cmd === "clearModels") {
      render();
      if (sameModal) modelDialog("已清除全部配置");
      return;
    }
    const savedNotice =
      "已保存 · " +
      providerLabel() +
      (mode === "api" ? " · 密钥" + saved.credential : "");
    // 仅关闭本次「模型接入」弹窗本身，绝不误关异步期间切换出的其他弹窗。
    if (sameModal) closeDialog();
    render();
    if (modal === "capture" && typeof draftHints === "function" && $("aiHint"))
      draftHints();
    else if (
      modal === "batch" &&
      typeof renderReview === "function" &&
      $("overlay")?.querySelector?.(".review")
    )
      renderReview();
    msg(savedNotice);
    if (sameModal && !modal && page === "settings")
      $("body")
        ?.querySelector?.('[data-a="models"]')
        ?.focus?.({ preventScroll: true });
  } catch (e) {
    if (status === $("modelState")) status.textContent = e.message;
  }
}
function stopAnalysis() {
  if (analysisJob) {
    analysisJob = null;
    modelCall("cancel");
  }
}
// 两种本地回执的分隔符不同。仅解释整条失败原因，不改发送内容、模型输出或其他错误。
function attachmentNotice(text, usage = false) {
  const prefix = usage
    ? /^已使用附件(?:正文(?:及OCR)?|OCR) · [1-8]\/\d+ · (?:已截断 · )?/
    : /^未能读取附件文字，本次未发送。/;
  const header = typeof text === "string" && text.match(prefix)?.[0];
  if (!header) return text;
  const sep = usage ? " · " : "；";
  return header + text.slice(header.length).split(sep).map((note) => {
    const reason = /^附件 [1-8] 失败：(.+)$/.exec(note)?.[1];
    return note + (extractionHints.get(reason) || "");
  }).join(sep);
}
function modelButtons(v, x = "") {
  if (modelSettings.mode === "off") return "";
  const pending = analysisJob?.target === v && !!analysisJob;
  const count = (v?.r?.files || draft).length;
  const consent = count
    ? '<label class="check shareText"><input id="share' +
      x +
      '" type="checkbox">本次包含附件正文和 OCR 摘录</label><small>将发送给所选模型，可能联网。最多 8 份、共 6000 字，请先核对敏感内容。</small><br>'
    : "";

  return (
    '<div class="modelResult small">' +
    (pending
      ? (analysisJob.includeText ? "正在提取附件文字并分析… " : "正在分析… ") +
        btn("cancelModel", "取消")
      : consent +
        btn(
          "analyze" + (x === "" ? "" : ":" + x),
          "用 " + providerLabel() + " 分析",
        ) +
        (v?.error ? "<p>" + esc(attachmentNotice(v.error)) + " · 已回退到离线匹配</p>" : "") +
        (v?.result
          ? "<p>" +
            esc(
              [attachmentNotice(v.result.usage, true), v.result.network].filter(Boolean).join(" · "),
            ) +
            '</p><p class="modelTags">' +
            esc(v.result.tags.map((t) => "#" + t).join(" ")) +
            '</p><p class="modelSummary">' +
            esc(v.result.summary) +
            "</p>" +
            (x === "" ? btn("adopt", "填入标签和摘要（覆盖原值）") : "")
          : "")) +
    "</div>"
  );
}
const clipKeys = new WeakMap();
let nextClip = 0;
function currentInput() {
  return {
    title: $("title").value,
    text: $("text").value,
    note: $("note").value,
    names: draft.map((f) => f.name),
    identities: draft.map((f) => {
      if (f.key || f.ticket) return f.key || f.ticket;
      if (!clipKeys.has(f)) clipKeys.set(f, ++nextClip);
      return clipKeys.get(f);
    }),
  };
}
function semantic(result) {
  const [p, h] = (result.id || "-1|0").split("|").map(Number);
  return {
    p,
    h,
    val: result.id,
    level: result.id ? "good" : "none",
    why:
      providerLabel() + (result.id ? " · 语义匹配" : " · 匹配不足，保留原位置"),
  };
}
async function analyze(x) {
  stopAnalysis();
  const editing = x === undefined;
  const target = editing ? { input: currentInput() } : plan[x];
  if (editing) draftResult = target;
  const includeText = $("share" + (x ?? ""))?.checked === true;
  const job = (analysisJob = { target, includeText });
  const refresh = () => (editing ? draftHints() : renderReview());
  refresh();
  try {
    const r = target.r;
    const files = editing ? draft : r.files;
    let byteBudget = 64000000;
    const { title, text, note, names } = editing
      ? target.input
      : { ...r, names: files.map((f) => f.name) };
    const result = await modelCall("suggest", {
      title,
      text,
      note,
      names,
      includeText,
      ...(includeText
        ? {
            itemId: editing ? working : r.id,
            library: settings.id,
            rev: settings.rev,
            files: files.map(({ key, ticket, name, bytes }, i) => {
              const send = i < 8 && bytes && bytes.length <= byteBudget;
              if (send) byteBudget -= bytes.length;
              return { key, ticket, name, bytes: send ? bytes : undefined };
            }),
          }
        : {}),
    });
    if (job !== analysisJob) return;
    target.result = result;
    target.error = "";
    target.rec = semantic(result);
  } catch (e) {
    if (job !== analysisJob) return;
    target.error = e.message;
    target.result = null;
    target.rec = target.offline;
  }
  if (job !== analysisJob) return;
  analysisJob = null;
  if (!editing && !target.pinned)
    target.to = target.rec.level === "good" ? target.rec.val : target.before;
  refresh();
}
