import {
  $,
  $$,
  apiFetch,
  appState,
  confirmAction,
  copyText,
  escapeHtml,
  formatDateTime,
  formatTime,
  providerInitial,
  showBanner,
  sleep,
  statusPill,
} from "./utils.js";

const selectedProviders = new Set();
const runningProviderIds = new Set();
const runningAccountIds = new Set();
let selectionInitialized = false;
let selectionMode = false;
let overviewSeq = 0;
let drawerCloseTimer = null;
let runSessionSeq = 0;
let historyProviderOptionsKey = "";
let callbacks = {
  onRunComplete: () => {},
  onOpenToolConfig: () => {},
  onAuthComplete: () => {},
};

const ACTION_NEEDED_STATUSES = new Set([
  "auth_expired",
  "needs_manual",
  "schema_changed",
  "unavailable",
  "failed",
]);

const RUN_TRIGGER_LABELS = {
  scheduled: "计划任务",
  missed_catchup: "登录补跑任务",
  manual_cli: "命令行签到任务",
  manual_web: "其他页面发起的签到",
};

function renderAlertStrip(providers) {
  const strip = $("#overview-alert-strip");
  if (!strip) return;

  const issues = [];
  providers.forEach((p) => {
    const accounts = p.accounts || [];
    if (accounts.length > 0) {
      accounts.forEach((acc) => {
        const todayRec = acc.today_record;
        if (!todayRec || todayRec.ok) return;
        const status = todayRec.last_status || todayRec.status;
        if (!status || !ACTION_NEEDED_STATUSES.has(status)) return;
        issues.push({
          provider: p,
          account: acc,
          status,
          message: todayRec.message || "需要处理",
        });
      });
      return;
    }
    const todayRec = p.today_record;
    if (!todayRec || todayRec.ok) return;
    const status = todayRec.last_status || todayRec.status;
    if (!status || !ACTION_NEEDED_STATUSES.has(status)) return;
    issues.push({
      provider: p,
      account: null,
      status,
      message: todayRec.message || "需要处理",
    });
  });

  if (!issues.length) {
    strip.innerHTML = "";
    strip.hidden = true;
    return;
  }

  strip.hidden = false;
  strip.innerHTML = issues
    .map(({ provider: p, account: acc, status, message }) => {
      const pid = escapeHtml(p.provider_id);
      const aidAttr = acc ? ` data-account-id="${escapeHtml(acc.account_id)}"` : "";
      const titleText = acc ? `${p.display_name} · ${acc.name}` : p.display_name;
      const isErr = status === "auth_expired" || status === "schema_changed" || status === "failed";
      let actionHtml = `<button type="button" class="btn btn-secondary btn-sm" data-alert-config="${pid}">前往检查</button>`;
      if (["auth_expired", "needs_manual"].includes(status) && p.supports_browser_auth) {
        actionHtml = `<button type="button" class="btn btn-primary btn-sm" data-auth-browser="${pid}"${aidAttr}>去浏览器授权</button>`;
      } else if (acc && status === "unavailable" && p.supports_browser_auth) {
        actionHtml = `<button type="button" class="btn btn-primary btn-sm" data-auth-browser="${pid}"${aidAttr}>去浏览器授权</button>`;
      } else if (["auth_expired", "needs_manual"].includes(status)) {
        actionHtml = `<button type="button" class="btn btn-primary btn-sm" data-alert-config="${pid}">去配置凭据</button>`;
      } else if (status === "failed") {
        actionHtml = `<button type="button" class="btn btn-secondary btn-sm" data-run-provider="${pid}"${aidAttr}>重试</button>`;
      }
      return `
        <div class="alert-item${isErr ? " is-error" : ""}">
          <div class="alert-item-copy">
            <span class="alert-item-title">${escapeHtml(titleText)}</span>
            <span class="alert-item-msg" title="${escapeHtml(message)}">${escapeHtml(message)}</span>
          </div>
          <div class="inline-actions">${actionHtml}</div>
        </div>
      `;
    })
    .join("");
}

function updateSelectionUi() {
  const providers = appState.providers;
  const toggleBtn = $("#btn-toggle-select-mode");
  const batchBar = $("#provider-batch-bar");
  const grid = $("#providers-grid");
  const multiTool = providers.length > 1;

  if (toggleBtn) {
    toggleBtn.hidden = !multiTool;
    toggleBtn.setAttribute("aria-pressed", selectionMode ? "true" : "false");
  }
  if (!multiTool) selectionMode = false;
  if (batchBar) batchBar.hidden = !selectionMode;
  if (grid) grid.classList.toggle("is-selecting", selectionMode);

  const count = selectedProviders.size;
  const total = providers.length;
  const countLabel = $("#selected-provider-count");
  if (countLabel) countLabel.textContent = `已选 ${count} / ${total}`;

  const selectAll = $("#select-all-providers");
  if (selectAll) {
    const enabled = providers.filter((p) => p.enabled);
    const baseline = enabled.length ? enabled : providers;
    const baselineSelected = baseline.filter((p) => selectedProviders.has(p.provider_id)).length;
    selectAll.checked = baseline.length > 0 && baselineSelected === baseline.length;
    selectAll.indeterminate = baselineSelected > 0 && baselineSelected < baseline.length;
  }

  const runSelBtn = $("#btn-run-selected");
  const drySelBtn = $("#btn-dry-run-selected");
  if (runSelBtn && !appState.activeRun) {
    runSelBtn.textContent = count > 0 ? `运行已选 (${count})` : "运行已选";
  }
  if (drySelBtn && !appState.activeRun) {
    drySelBtn.textContent = count > 0 ? `预检已选 (${count})` : "预检已选";
  }

  $$("[data-provider-select]").forEach((checkbox) => {
    const checked = selectedProviders.has(checkbox.dataset.providerSelect);
    checkbox.checked = checked;
    checkbox
      .closest(".provider-card")
      ?.classList.toggle("selected", selectionMode && checked);
  });
}

function getSelectedProviderIds() {
  return appState.providers
    .filter((provider) => selectedProviders.has(provider.provider_id))
    .map((provider) => provider.provider_id);
}

function setRunButtonsBusy(busy) {
  [
    "#btn-run-all",
    "#btn-dry-run-all",
    "#btn-run-selected",
    "#btn-dry-run-selected",
    "#btn-refresh-overview",
    "#select-all-providers",
  ].forEach((selector) => {
    const button = $(selector);
    if (button) button.disabled = busy;
  });
  $$("[data-run-provider], [data-dry-provider], [data-provider-select]").forEach(
    (button) => {
      button.disabled = busy;
    }
  );
}

function updateRunningCardPills() {
  appState.providers.forEach((p) => {
    const card = document.querySelector(
      `[data-provider-card="${CSS.escape(p.provider_id)}"]`
    );
    const pillHost = card?.querySelector(".provider-head > .pill");
    if (pillHost) {
      const status = runningProviderIds.has(p.provider_id)
        ? "running"
        : p.today_record?.status;
      pillHost.outerHTML = statusPill(status);
    }
    (p.accounts || []).forEach((acc) => {
      const row = card?.querySelector(
        `[data-account-row="${CSS.escape(acc.account_id)}"]`
      );
      const accPill = row?.querySelector(".provider-account-actions > .pill");
      if (!accPill) return;
      const accStatus = runningAccountIds.has(acc.account_id)
        ? "running"
        : acc.today_record?.status;
      accPill.outerHTML = statusPill(accStatus);
    });
  });
}

function finishRun(triggerButton, originalHtml) {
  appState.activeRun = false;
  appState.historyDirty = true;
  runningProviderIds.clear();
  runningAccountIds.clear();
  updateRunningCardPills();
  setRunButtonsBusy(false);
  if (triggerButton && triggerButton.isConnected && originalHtml !== undefined) {
    triggerButton.innerHTML = originalHtml;
  }
  updateSelectionUi();
}

let scheduleMetricRequest = null;

function applyScheduleMetrics(sch) {
  const failed = Boolean(sch?.query_failed);
  const state = String(sch?.state || "Ready");
  const healthy = ["ready", "running", "queued"].includes(state.toLowerCase());
  const schVal = $("#metric-schedule");
  if (schVal) {
    if (failed) schVal.textContent = "查询失败";
    else schVal.textContent = sch?.installed
      ? `已启用 (${state})`
      : "未安装";
  }
  const schChip = $("#metric-schedule-chip");
  if (schChip) {
    if (failed) schChip.textContent = "待检查";
    else schChip.textContent = sch?.installed
      ? healthy
        ? "运行中"
        : "需关注"
      : "待配置";
  }
  const schSub = $("#metric-schedule-sub");
  if (schSub) {
    if (failed) {
      schSub.textContent = "计划任务状态查询失败，请到设置页重试";
    } else {
      schSub.textContent =
        sch?.installed && sch.next_run_time
          ? `下次运行：${formatDateTime(sch.next_run_time)}`
          : "点击前往设置计划任务";
    }
  }
}

function loadScheduleMetric() {
  if (scheduleMetricRequest) return;
  scheduleMetricRequest = apiFetch("/api/schedule")
    .then((sch) => applyScheduleMetrics(sch))
    .catch(() => {
      const schVal = $("#metric-schedule");
      if (schVal) schVal.textContent = "读取失败";
      const schChip = $("#metric-schedule-chip");
      if (schChip) schChip.textContent = "待配置";
    })
    .finally(() => {
      scheduleMetricRequest = null;
    });
}

export async function loadOverview(silent = false) {
  const seq = ++overviewSeq;
  try {
    const data = await apiFetch("/api/overview");
    if (seq !== overviewSeq) return;
    if (
      silent &&
      document.body.dataset.tab === "overview" &&
      (document.querySelector(".more-menu[open]") || selectionMode)
    ) {
      return;
    }

    const providers = data.providers || [];
    appState.providers = providers;
    appState.bizDate = data.biz_date || null;

    renderAlertStrip(providers);

    const enabledProviders = providers.filter((p) => p.enabled);
    let totalUnits = 0;
    let doneUnits = 0;
    enabledProviders.forEach((p) => {
      if (p.accounts && p.accounts.length > 0) {
        totalUnits += Number(p.enabled_account_count) || 0;
        doneUnits += Number(p.done_account_count) || 0;
      } else {
        totalUnits += 1;
        if (["success", "already_done"].includes(p.today_record?.status)) {
          doneUnits += 1;
        }
      }
    });
    const progressEl = $("#metric-today-progress");
    if (progressEl) {
      progressEl.textContent = `${doneUnits} / ${totalUnits}`;
    }
    const progressBar = $("#metric-progress-bar");
    if (progressBar) {
      const pct = totalUnits ? Math.round((doneUnits / totalUnits) * 100) : 0;
      progressBar.style.width = `${pct}%`;
      progressBar.classList.toggle("is-complete", totalUnits > 0 && pct === 100);
    }
    const compChip = $("#metric-completion-chip");
    if (compChip) {
      compChip.textContent = !enabledProviders.length
        ? "暂无启用工具"
        : !totalUnits
          ? "暂无启用账号"
          : doneUnits === totalUnits
            ? "全部就绪"
            : `待签 ${totalUnits - doneUnits} 项`;
    }

    if (data.schedule) {
      applyScheduleMetrics(data.schedule);
      if (data.schedule_stale) loadScheduleMetric();
    } else {
      const schVal = $("#metric-schedule");
      if (schVal) schVal.textContent = "查询中...";
      const schChip = $("#metric-schedule-chip");
      if (schChip) schChip.textContent = "同步中";
      loadScheduleMetric();
    }

    const updatedLabel = $("#overview-updated-at");
    if (updatedLabel) {
      updatedLabel.textContent = `同步于 ${new Date().toLocaleTimeString("zh-CN", { hour12: false })}`;
    }

    const availableIds = new Set(providers.map((p) => p.provider_id));
    for (const providerId of Array.from(selectedProviders)) {
      if (!availableIds.has(providerId)) selectedProviders.delete(providerId);
    }
    if (!selectionInitialized && providers.length) {
      providers.forEach((provider) => {
        if (provider.enabled) selectedProviders.add(provider.provider_id);
      });
      selectionInitialized = true;
    }

    const grid = $("#providers-grid");
    if (grid) {
      grid.innerHTML = providers
        .map((p) => {
          const accounts = p.accounts || [];
          const hasAccounts = accounts.length > 0;
          const todayRec = p.today_record;
          const rec = p.latest_record;
          const msg =
            todayRec?.message ||
            (hasAccounts
              ? `已配置 ${accounts.length} 个账号（启用 ${p.enabled_account_count ?? 0} 个）`
              : rec
                ? `最近记录 (${rec.biz_date})：${rec.message}`
                : "今日尚未执行签到");
          const lastStatus = todayRec?.last_status || todayRec?.status;
          const isDone = ["success", "already_done"].includes(todayRec?.status);
          const needsAuth =
            !hasAccounts &&
            !isDone &&
            ["auth_expired", "needs_manual"].includes(lastStatus);
          const needsClient =
            !isDone &&
            ["auth_expired", "needs_manual", "schema_changed", "unavailable"].includes(
              lastStatus
            );

          const displayStatus = runningProviderIds.has(p.provider_id)
            ? "running"
            : todayRec?.status;
          const disabledTag = p.enabled
            ? ""
            : `<span class="provider-disabled-note">自动调度已停用</span>`;
          const pid = escapeHtml(p.provider_id);
          const authPrimary = needsAuth && p.supports_browser_auth;
          const configPrimary = needsAuth && !p.supports_browser_auth;
          const runPrimary = !isDone && !authPrimary && !configPrimary;

          const accountsHtml = hasAccounts
            ? `<div class="provider-accounts-list">${accounts
                .map((acc) => {
                  const aid = escapeHtml(acc.account_id);
                  const accToday = acc.today_record;
                  const accLast = accToday?.last_status || accToday?.status;
                  const accRunning = runningAccountIds.has(acc.account_id);
                  const accPill = statusPill(
                    accRunning ? "running" : accToday?.status
                  );
                  const needAccAuth =
                    !acc.has_session ||
                    ["auth_expired", "needs_manual"].includes(accLast);
                  return `
                    <div class="provider-account-row" data-account-row="${aid}">
                      <div class="provider-account-info">
                        <span class="provider-account-name" title="${escapeHtml(acc.name)}">${escapeHtml(acc.name)}</span>
                        ${acc.account_label ? `<span class="provider-account-uid">${escapeHtml(acc.account_label)}</span>` : ""}
                        ${acc.enabled ? "" : `<span class="provider-disabled-note">已停用</span>`}
                      </div>
                      <div class="provider-account-actions">
                        ${accPill}
                        ${
                          needAccAuth && p.supports_browser_auth
                            ? `<button type="button" class="btn btn-secondary btn-xs" data-auth-browser="${pid}" data-account-id="${aid}">授权</button>`
                            : ""
                        }
                        <button type="button" class="btn btn-ghost btn-xs" data-run-provider="${pid}" data-account-id="${aid}">签到</button>
                      </div>
                    </div>
                  `;
                })
                .join("")}</div>`
            : "";

          return `
            <article class="provider-card ${p.enabled ? "" : "disabled-card"}" data-provider-card="${pid}">
              <div class="provider-head">
                <label class="provider-select" title="选择此工具">
                  <input
                    type="checkbox"
                    data-provider-select="${pid}"
                    aria-label="选择 ${escapeHtml(p.display_name)}"
                    ${selectedProviders.has(p.provider_id) ? "checked" : ""}
                  />
                </label>
                <span class="provider-monogram" aria-hidden="true">${escapeHtml(providerInitial(p.display_name))}</span>
                <div class="provider-head-copy">
                  <h3 class="provider-title">${escapeHtml(p.display_name)}</h3>
                  ${disabledTag}
                </div>
                ${statusPill(displayStatus)}
              </div>

              <p class="provider-msg">${escapeHtml(msg)}</p>
              ${accountsHtml}

              <div class="provider-actions">
                ${
                  authPrimary
                    ? `<button type="button" class="btn btn-primary btn-sm" data-auth-browser="${pid}">浏览器授权</button>`
                    : ""
                }
                ${
                  configPrimary
                    ? `<button type="button" class="btn btn-primary btn-sm" data-open-config="${pid}">去配置凭据</button>`
                    : ""
                }
                <button type="button" class="btn ${runPrimary ? "btn-primary" : "btn-secondary"} btn-sm" data-run-provider="${pid}">${hasAccounts ? "全部签到" : "立即签到"}</button>
                <details class="more-menu">
                  <summary class="btn btn-ghost btn-sm more-trigger" aria-label="更多操作" title="更多操作">⋯</summary>
                  <div class="more-menu-list">
                    <button type="button" class="more-menu-item" data-dry-provider="${pid}">预检（不提交签到）</button>
                    ${
                      p.supports_browser_auth && !authPrimary && !hasAccounts
                        ? `<button type="button" class="more-menu-item" data-auth-browser="${pid}">浏览器授权</button>`
                        : ""
                    }
                    ${
                      needsClient || p.client_installed
                        ? `<button type="button" class="more-menu-item" data-launch-provider="${pid}">打开客户端</button>`
                        : ""
                    }
                    <button type="button" class="more-menu-item" data-open-config="${pid}">${hasAccounts ? "管理账号与配置" : "工具配置与体检"}</button>
                  </div>
                </details>
              </div>
            </article>
          `;
        })
        .join("");
    }

    updateSelectionUi();
    if (appState.activeRun) setRunButtonsBusy(true);

    const providerSelect = $("#history-provider");
    if (providerSelect) {
      const nextKey = providers
        .map((p) => `${p.provider_id}\u0000${p.display_name}`)
        .join("\u0001");
      if (nextKey !== historyProviderOptionsKey) {
        historyProviderOptionsKey = nextKey;
        const current = providerSelect.value;
        providerSelect.innerHTML =
          `<option value="">全部工具</option>` +
          providers
            .map(
              (p) =>
                `<option value="${escapeHtml(p.provider_id)}">${escapeHtml(p.display_name)}</option>`
            )
            .join("");
        providerSelect.value = current;
      }
    }
  } catch (err) {
    if (!silent) {
      showBanner(err.message, true);
    }
  }
}

/* ---- Live Execution Drawer & SSE ---- */

function openLiveDrawer(title) {
  const drawer = $("#live-drawer");
  const logBox = $("#live-drawer-log");
  const dot = $("#live-drawer-dot");
  const heading = $("#live-drawer-heading");
  if (!drawer || !logBox) return;

  if (drawerCloseTimer !== null) {
    clearTimeout(drawerCloseTimer);
    drawerCloseTimer = null;
  }
  logBox.textContent = "";
  if (heading) heading.textContent = title;
  if (dot) dot.className = "status-dot running";
  drawer.classList.remove("collapsed");
  const toggleBtn = $("#btn-drawer-toggle");
  if (toggleBtn) toggleBtn.textContent = "–";
  drawer.hidden = false;
  requestAnimationFrame(() => drawer.classList.add("open"));
}

function finalizeLiveDrawer(success, title) {
  const dot = $("#live-drawer-dot");
  const heading = $("#live-drawer-heading");
  if (dot) dot.className = `status-dot ${success ? "ok" : "err"}`;
  if (heading) heading.textContent = title;
}

function closeLiveDrawer() {
  const drawer = $("#live-drawer");
  if (!drawer) return;
  drawer.classList.remove("open");
  if (drawerCloseTimer !== null) {
    clearTimeout(drawerCloseTimer);
  }
  drawerCloseTimer = setTimeout(() => {
    drawerCloseTimer = null;
    if (!drawer.classList.contains("open")) drawer.hidden = true;
  }, 240);
}

function appendLogLine(level, text) {
  const container = $("#live-drawer-log");
  if (!container) return;
  const span = document.createElement("span");
  span.className = `log-line log-${level}`;
  span.textContent = `${text}\n`;
  container.appendChild(span);
  container.scrollTop = container.scrollHeight;
}

async function showRunBusyHint(sessionId) {
  let hint =
    "另一个签到任务正在执行中（可能是计划任务或另一页面），为防重复签到已取消本次操作，请等待其完成后再试。";
  try {
    const data = await apiFetch("/api/runs?limit=5");
    if (sessionId !== runSessionSeq) return;
    const running = (data.runs || []).find((item) => item.status === "running");
    if (running) {
      const label = RUN_TRIGGER_LABELS[running.trigger_type] || "签到任务";
      const started = new Date(running.started_at);
      if (Number.isFinite(started.getTime())) {
        const minutes = Math.max(
          1,
          Math.round((Date.now() - started.getTime()) / 60000)
        );
        hint = `${label}正在执行（已运行约 ${minutes} 分钟），为防重复签到已取消本次操作，请等待其完成后再试。`;
      } else {
        hint = `${label}正在执行，为防重复签到已取消本次操作，请等待其完成后再试。`;
      }
    }
  } catch {
    // 接口不可用时保留兜底提示
  }
  if (sessionId !== runSessionSeq) return;
  appendLogLine("warning", `[提示] ${hint}`);
  showBanner(hint, true);
}

async function triggerRun(
  providerIds = null,
  dryRun = false,
  triggerButton = null,
  accountIds = null
) {
  const ids =
    providerIds == null
      ? null
      : Array.isArray(providerIds)
        ? providerIds
        : [providerIds];
  if (ids && ids.length === 0) {
    showBanner("请先选择至少一个工具。", true);
    return;
  }
  if (appState.activeRun) {
    showBanner("已有签到任务正在执行，请稍候。", true);
    return;
  }

  const sessionId = ++runSessionSeq;
  appState.activeRun = true;
  const originalHtml = triggerButton?.innerHTML;
  if (triggerButton) {
    triggerButton.textContent = dryRun ? "预检中..." : "签到中...";
  }
  const activeTargets = ids
    ? ids
    : appState.providers.filter((p) => p.enabled).map((p) => p.provider_id);
  activeTargets.forEach((id) => runningProviderIds.add(id));
  if (accountIds?.length) {
    accountIds.forEach((aid) => runningAccountIds.add(aid));
  } else {
    activeTargets.forEach((pid) => {
      const p = appState.providers.find((item) => item.provider_id === pid);
      (p?.accounts || []).forEach((acc) => {
        if (acc.enabled) runningAccountIds.add(acc.account_id);
      });
    });
  }
  updateRunningCardPills();
  setRunButtonsBusy(true);

  const targetLabel = accountIds?.length
    ? `${accountIds.length} 个账号`
    : ids
      ? `${ids.length} 个工具`
      : "全部已启用工具";
  openLiveDrawer(dryRun ? `正在预检（${targetLabel}）` : `正在执行签到（${targetLabel}）`);

  let es = null;
  try {
    appendLogLine(
      "info",
      `[${new Date().toLocaleTimeString("zh-CN", { hour12: false })}] 开始任务（${targetLabel}）${dryRun ? " [Dry-Run]" : ""}...`
    );
    const runPayload = { provider_ids: ids, dry_run: dryRun };
    if (accountIds?.length) {
      runPayload.account_ids = accountIds;
    }
    const { run_id } = await apiFetch("/api/runs", {
      method: "POST",
      body: JSON.stringify(runPayload),
    });

    es = new EventSource(`/api/runs/${encodeURIComponent(run_id)}/stream`, {
      withCredentials: true,
    });
    es.addEventListener("log", (ev) => {
      try {
        const payload = JSON.parse(ev.data);
        const time = formatTime(payload.timestamp);
        const prefix = payload.provider_id ? `[${payload.provider_id}] ` : "";
        appendLogLine(payload.level || "info", `[${time}] ${prefix}${payload.message}`);
      } catch {
        appendLogLine("error", "[日志解析失败] 收到无法解析的实时日志。");
      }
    });
    es.addEventListener("done", () => {
      es.close();
      const doneMsg = dryRun ? "预检完成" : "签到流程执行完毕";
      showBanner(doneMsg);
      finalizeLiveDrawer(true, doneMsg);
      finishRun(triggerButton, originalHtml);
      loadOverview();
      callbacks.onRunComplete();
    });
    es.addEventListener("error", (ev) => {
      let payload = null;
      if (ev.data) {
        try {
          payload = JSON.parse(ev.data);
        } catch {
          payload = null;
        }
      }
      const serverMessage = payload?.message || null;
      const runBusy =
        payload?.code === "run_busy" ||
        Boolean(
          serverMessage && serverMessage.includes("另一个签到任务正在执行中")
        );
      if (serverMessage) {
        appendLogLine("error", `[错误] ${serverMessage}`);
        if (runBusy) {
          void showRunBusyHint(sessionId);
        } else {
          showBanner(serverMessage, true);
        }
        finalizeLiveDrawer(false, runBusy ? "已有任务在执行" : "执行出错");
      } else {
        appendLogLine("error", "[连接中断] 实时日志连接已断开，请刷新页面或检查本地 Web 服务。");
        showBanner("实时日志连接中断", true);
        finalizeLiveDrawer(false, "连接中断");
      }
      es.close();
      finishRun(triggerButton, originalHtml);
      loadOverview();
    });
  } catch (err) {
    showBanner(err.message, true);
    finalizeLiveDrawer(false, "任务启动失败");
    finishRun(triggerButton, originalHtml);
  }
}

export async function launchClient(providerId) {
  try {
    const res = await apiFetch(`/api/providers/${encodeURIComponent(providerId)}/launch-client`, {
      method: "POST",
    });
    showBanner(res.message);
  } catch (err) {
    showBanner(err.message, true);
  }
}

export async function authBrowser(
  providerId,
  triggerButton = null,
  accountId = null
) {
  if (appState.authBusy) {
    showBanner("浏览器授权正在进行中，请先完成当前登录。", true);
    return;
  }

  appState.authBusy = true;
  const setAuthButtonsDisabled = (disabled) => {
    $$("[data-auth-browser]").forEach((button) => {
      button.disabled = disabled;
    });
  };
  setAuthButtonsDisabled(true);
  const originalText = triggerButton?.textContent;
  if (triggerButton) {
    triggerButton.textContent = "等待登录...";
  }
  showBanner("已打开 Microsoft Edge，请完成登录，最长等待约 3 分钟...");
  try {
    const start = await apiFetch(
      `/api/providers/${encodeURIComponent(providerId)}/auth-browser`,
      {
        method: "POST",
        body: JSON.stringify(accountId ? { account_id: accountId } : {}),
      }
    );
    if (start.status === "success") {
      showBanner(start.message);
      loadOverview();
      callbacks.onAuthComplete(providerId);
      return;
    }

    const deadline = Date.now() + 200000;
    let consecutiveErrors = 0;
    while (Date.now() < deadline) {
      await sleep(2000);
      let status;
      try {
        status = await apiFetch(
          `/api/providers/${encodeURIComponent(providerId)}/auth-browser/status`
        );
        consecutiveErrors = 0;
      } catch (pollErr) {
        consecutiveErrors += 1;
        if (consecutiveErrors >= 3) throw pollErr;
        continue;
      }
      if (status.status === "success") {
        showBanner(status.message);
        loadOverview();
        callbacks.onAuthComplete(providerId);
        return;
      }
      if (status.status === "error" || status.status === "idle") {
        throw new Error(status.message || "浏览器授权失败，请重试。");
      }
    }
    throw new Error("浏览器授权等待超时，请重试。");
  } catch (err) {
    showBanner(err.message, true);
  } finally {
    appState.authBusy = false;
    setAuthButtonsDisabled(false);
    if (triggerButton && triggerButton.isConnected) {
      triggerButton.textContent = originalText;
    }
  }
}

export function initOverview(userCallbacks = {}) {
  callbacks = { ...callbacks, ...userCallbacks };

  // 使用事件委托处理卡片与待办条点击，避免每次轮询重复绑定监听器。
  $("#tab-overview")?.addEventListener("click", (ev) => {
    const runBtn = ev.target.closest("[data-run-provider]");
    if (runBtn) {
      const accountId = runBtn.dataset.accountId || null;
      triggerRun(
        runBtn.dataset.runProvider,
        false,
        runBtn,
        accountId ? [accountId] : null
      );
      return;
    }
    const dryBtn = ev.target.closest("[data-dry-provider]");
    if (dryBtn) {
      triggerRun(dryBtn.dataset.dryProvider, true, dryBtn);
      return;
    }
    const authBtn = ev.target.closest("[data-auth-browser]");
    if (authBtn) {
      authBrowser(
        authBtn.dataset.authBrowser,
        authBtn,
        authBtn.dataset.accountId || null
      );
      return;
    }
    const launchBtn = ev.target.closest("[data-launch-provider]");
    if (launchBtn) {
      launchClient(launchBtn.dataset.launchProvider);
      return;
    }
    const cfgBtn = ev.target.closest("[data-open-config], [data-alert-config]");
    if (cfgBtn) {
      const pid = cfgBtn.dataset.openConfig || cfgBtn.dataset.alertConfig;
      callbacks.onOpenToolConfig(pid);
    }
  });

  $("#providers-grid")?.addEventListener("change", (ev) => {
    const checkbox = ev.target.closest("[data-provider-select]");
    if (!checkbox) return;
    if (checkbox.checked) {
      selectedProviders.add(checkbox.dataset.providerSelect);
    } else {
      selectedProviders.delete(checkbox.dataset.providerSelect);
    }
    updateSelectionUi();
  });

  $("#btn-run-all")?.addEventListener("click", (ev) =>
    triggerRun(null, false, ev.currentTarget)
  );
  $("#btn-dry-run-all")?.addEventListener("click", (ev) =>
    triggerRun(null, true, ev.currentTarget)
  );
  $("#btn-refresh-overview")?.addEventListener("click", () => loadOverview());

  $("#btn-toggle-select-mode")?.addEventListener("click", () => {
    selectionMode = !selectionMode;
    updateSelectionUi();
  });
  $("#btn-exit-select-mode")?.addEventListener("click", () => {
    selectionMode = false;
    updateSelectionUi();
  });
  $("#select-all-providers")?.addEventListener("change", (ev) => {
    selectedProviders.clear();
    if (ev.currentTarget.checked) {
      const enabled = appState.providers.filter((p) => p.enabled);
      const pool = enabled.length ? enabled : appState.providers;
      pool.forEach((p) => selectedProviders.add(p.provider_id));
    }
    updateSelectionUi();
  });
  const runSelected = (dryRun, triggerButton) => {
    const ids = getSelectedProviderIds();
    if (!ids.length) {
      showBanner("请先选择至少一个工具。", true);
      return;
    }
    triggerRun(ids, dryRun, triggerButton);
  };
  $("#btn-run-selected")?.addEventListener("click", (ev) => runSelected(false, ev.currentTarget));
  $("#btn-dry-run-selected")?.addEventListener("click", (ev) => runSelected(true, ev.currentTarget));

  // Live drawer controls
  $("#btn-drawer-toggle")?.addEventListener("click", () => {
    const drawer = $("#live-drawer");
    const btn = $("#btn-drawer-toggle");
    if (!drawer) return;
    const collapsed = drawer.classList.toggle("collapsed");
    if (btn) btn.textContent = collapsed ? "+" : "–";
  });
  $("#btn-drawer-close")?.addEventListener("click", closeLiveDrawer);
  $("#btn-drawer-expand")?.addEventListener("click", () => {
    const drawer = $("#live-drawer");
    const btn = $("#btn-drawer-expand");
    if (!drawer || !btn) return;
    drawer.classList.remove("collapsed");
    const toggle = $("#btn-drawer-toggle");
    if (toggle) toggle.textContent = "–";
    const expanded = drawer.classList.toggle("expanded");
    btn.textContent = expanded ? "收起" : "展开";
    btn.setAttribute("aria-expanded", expanded ? "true" : "false");
    const logBox = $("#live-drawer-log");
    if (logBox) logBox.scrollTop = logBox.scrollHeight;
  });
  $("#btn-drawer-copy")?.addEventListener("click", () => {
    copyText($("#live-drawer-log")?.textContent || "", "已复制执行日志");
  });

  $("#btn-shutdown-web")?.addEventListener("click", async (ev) => {
    const button = ev.currentTarget;
    const confirmed = await confirmAction({
      title: "关闭本地 Web 服务",
      message: "确定关闭当前本地控制台进程吗？",
      impacts: [
        "本网页与本地 API 将立即停止响应，如需使用可再次运行 `geteggs ui`",
        "已安装的 Windows 计划任务不受影响，仍会定时静默执行",
      ],
      confirmText: "确认关闭",
      danger: true,
    });
    if (!confirmed) return;

    if (button.disabled) return;
    const originalText = button.textContent;
    button.disabled = true;
    button.textContent = "关闭中...";
    try {
      const res = await apiFetch("/api/system/shutdown", { method: "POST" });
      appState.stopped = true;
      const chip = $("#metric-web-status-chip");
      if (chip) {
        chip.textContent = "已停止";
        chip.classList.remove("metric-chip-ok");
      }
      const statusText = $("#metric-web-status");
      if (statusText) statusText.textContent = "服务已关闭";
      button.textContent = "已关闭";
      showBanner(res.message);
    } catch (err) {
      showBanner(err.message, true);
      button.disabled = false;
      button.textContent = originalText;
    }
  });
}
