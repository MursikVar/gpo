(() => {
  const $ = (q) => document.querySelector(q);
  const THEME_KEY = "themeMode";
  const SALE_NOTIFY_ENABLED = "saleNotifyEnabled";
  const SALE_NOTIFY_POLL_MIN = "saleNotifyPollMinutes";
  const NOTIFY_HISTORY_KEY = "notifyHistory";
  const FOLLOWER_NOTIFY_ENABLED = "followerNotifyEnabled";
  const NOTIFY_WINDOWS_ENABLED = "notifyWindowsEnabled";
  const TABS = { dashboard: "dashboard", notifications: "notifications", settings: "settings" };
  let activeTab = TABS.dashboard;

  function formatNotifyTime(ts) {
    const d = new Date(Number(ts) || 0);
    if (!Number.isFinite(d.getTime())) return "";
    return d.toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  }

  function countUnread(items) {
    return (Array.isArray(items) ? items : []).filter((item) => !item?.read).length;
  }

  function setActiveTab(tab) {
    if (tab === TABS.notifications) activeTab = TABS.notifications;
    else if (tab === TABS.settings) activeTab = TABS.settings;
    else activeTab = TABS.dashboard;

    const panels = [
      { id: "tabDashboard", tab: TABS.dashboard, btn: "tabBtnDashboard" },
      { id: "tabNotifications", tab: TABS.notifications, btn: "tabBtnNotifications" },
      { id: "tabSettings", tab: TABS.settings, btn: "tabBtnSettings" }
    ];
    for (const p of panels) {
      const panel = $(`#${p.id}`);
      const btn = $(`#${p.btn}`);
      const isActive = activeTab === p.tab;
      if (panel) {
        panel.hidden = !isActive;
        panel.classList.toggle("active", isActive);
      }
      if (btn) {
        btn.classList.toggle("active", isActive);
        btn.setAttribute("aria-selected", isActive ? "true" : "false");
      }
    }
  }

  function updateNotifyBadges(items) {
    const unread = countUnread(items);
    const badge = $("#notifyTabBadge");
    if (badge) {
      badge.hidden = unread <= 0;
      badge.textContent = unread > 9 ? "9+" : String(unread);
    }
  }

  function renderSaleAlerts(items) {
    const wrap = $("#saleAlertWrap");
    const list = $("#saleAlertList");
    const title = $("#saleAlertTitle");
    if (!wrap || !list) return;
    const unread = (Array.isArray(items) ? items : []).filter((item) => !item?.read);
    if (!unread.length) {
      wrap.hidden = true;
      list.innerHTML = "";
      return;
    }
    wrap.hidden = false;
    if (title) title.textContent = unread.length > 1 ? `Новые события (${unread.length})` : String(unread[0]?.title || "Новое событие");
    list.innerHTML = unread.slice(0, 3).map((item) => {
      const msg = String(item?.message || "").replace(/</g, "&lt;");
      const when = formatNotifyTime(item?.at);
      return `<div class="sale-alert-item">${msg}${when ? `<div class="sale-alert-item-time">${when}</div>` : ""}</div>`;
    }).join("");
    updateNotifyBadges(items);
  }

  function renderNotifyHistory(items) {
    const wrap = $("#notifyHistoryList");
    if (!wrap) return;
    const rows = Array.isArray(items) ? items : [];
    updateNotifyBadges(rows);
    renderSaleAlerts(rows);
    if (!rows.length) {
      wrap.innerHTML = '<div class="notify-history-empty">За последние 24 часа уведомлений нет.</div>';
      return;
    }
    wrap.innerHTML = rows.map((item) => {
      const title = String(item?.title || "Событие").replace(/</g, "&lt;");
      const msg = String(item?.message || "").replace(/</g, "&lt;");
      const when = formatNotifyTime(item?.at);
      const type = String(item?.type || "info");
      const unreadClass = item?.read ? "" : " unread";
      return `<article class="notify-history-item type-${type}${unreadClass}">
        <div class="notify-history-head">
          <div class="notify-history-title">${title}</div>
          <div class="notify-history-time">${when}</div>
        </div>
        <div class="notify-history-message">${msg}</div>
      </article>`;
    }).join("");
  }

  async function loadNotifyHistory() {
    try {
      const resp = await chrome.runtime.sendMessage({ type: "GET_NOTIFY_HISTORY" });
      if (resp?.ok) renderNotifyHistory(resp.items || []);
    } catch {
      renderNotifyHistory([]);
    }
  }

  async function markNotifyRead() {
    try {
      await chrome.runtime.sendMessage({ type: "MARK_NOTIFY_READ" });
    } catch {}
    await loadNotifyHistory();
  }

  async function clearNotifyHistory() {
    try {
      await chrome.runtime.sendMessage({ type: "CLEAR_NOTIFY_HISTORY" });
    } catch {}
    renderNotifyHistory([]);
  }

  async function loadSubscriberStats() {
    const el = $("#subscriberStat");
    if (!el) return;
    try {
      const resp = await chrome.runtime.sendMessage({ type: "GET_SUBSCRIBER_STATS" });
      if (!resp?.ok) {
        el.textContent = "Подписчики: —";
        return;
      }
      const when = resp.updatedAt ? formatNotifyTime(resp.updatedAt) : "";
      el.textContent = when ? `Подписчики: ${resp.count} · база от ${when}` : `Подписчики: ${resp.count}`;
    } catch {
      el.textContent = "Подписчики: —";
    }
  }

  async function syncSubscribersBaseline() {
    const el = $("#subscriberStat");
    if (el) el.textContent = "Запоминаю подписчиков…";
    try {
      const resp = await chrome.runtime.sendMessage({ type: "SYNC_SUBSCRIBERS_BASELINE" });
      if (!resp?.ok) throw new Error(resp?.error || "Не удалось запомнить подписчиков");
      if (el) el.textContent = `Подписчики: ${resp.count} · база обновлена`;
    } catch (e) {
      if (el) el.textContent = e?.message || "Ошибка запоминания подписчиков";
    }
  }

  function formatMoney(v) {
    const n = Number(v) || 0;
    return n.toLocaleString("ru-RU", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  }

  function formatPeriodSales(total, sky) {
    const t = Number(total) || 0;
    const s = Number(sky) || 0;
    if (s > 0) return `${t} <span class="today-history-sky">(${s})</span>`;
    return String(t);
  }

  function renderEarlierRows(rows) {
    return (Array.isArray(rows) ? rows : [])
      .map((r) => {
        const amt = formatMoney(r.total ?? 0);
        const sales = formatPeriodSales(r.sales, r.skySales);
        const lab = String(r.label || "").replace(/</g, "&lt;");
        return `<div class="today-history-row">
          <div class="today-history-row-top"><span class="today-history-row-date">${lab}</span><span class="today-history-row-amt">${amt}</span></div>
          <div class="today-history-row-bottom">${sales}</div>
        </div>`;
      })
      .join("");
  }

  function normalizePeriodBundle(bundle) {
    if (!bundle || typeof bundle !== "object") return null;
    if (bundle.current) return bundle;
    if (bundle.today) return { current: bundle.today, earlier: bundle.earlier || [] };
    return null;
  }

  function renderPeriodHistory(bundle, ids, fallbackTotal) {
    const dateEl = $(ids.date);
    const sumEl = $(ids.sum);
    const salesEl = $(ids.sales);
    const earlierEl = $(ids.earlier);
    if (!dateEl || !sumEl || !salesEl || !earlierEl) return;
    const normalized = normalizePeriodBundle(bundle);
    const current = normalized?.current;
    if (!current) {
      dateEl.textContent = "—";
      sumEl.textContent = formatMoney(fallbackTotal ?? 0);
      salesEl.textContent = "—";
      earlierEl.innerHTML = "";
      return;
    }
    dateEl.textContent = current.label || "—";
    sumEl.textContent = formatMoney(current.total ?? 0);
    salesEl.innerHTML = formatPeriodSales(current.sales, current.skySales);
    earlierEl.innerHTML = renderEarlierRows(normalized.earlier);
  }

  async function getTheme() {
    const v = await chrome.storage.local.get([THEME_KEY]);
    return v?.[THEME_KEY] === "dark" ? "dark" : "light";
  }

  async function setTheme(mode) {
    await chrome.storage.local.set({ [THEME_KEY]: mode });
    applyTheme(mode);
  }

  function applyTheme(mode) {
    document.body.dataset.theme = mode === "dark" ? "ddd-dark" : "ddd-light";
    const btn = $("#themeBtn");
    if (btn) btn.textContent = mode === "dark" ? "Dark" : "Light";
  }

  function renderStatus(text) {
    const msg = String(text || "");
    const hint = $("#hint");
    if (hint) hint.textContent = msg;
  }

  function renderTodayHistory(d) {
    const bundle = d?.recentMskDays;
    const dateEl = $("#todayHistoryDate");
    const sumEl = $("#todayHistorySum");
    const salesEl = $("#todayHistorySales");
    const earlierEl = $("#todayHistoryEarlier");
    if (!dateEl || !sumEl || !salesEl || !earlierEl) return;
    if (!bundle?.today) {
      dateEl.textContent = "—";
      sumEl.textContent = formatMoney(d?.totals?.today ?? 0);
      salesEl.textContent = "—";
      earlierEl.innerHTML = "";
      return;
    }
    dateEl.textContent = bundle.today.label || "—";
    sumEl.textContent = formatMoney(bundle.today.total ?? 0);
    salesEl.innerHTML = formatPeriodSales(bundle.today.sales, bundle.today.skySales);
    earlierEl.innerHTML = renderEarlierRows(bundle.earlier);
  }

  function renderCards(d) {
    const set = (id, v) => {
      const el = $(`#${id}`);
      if (el) el.textContent = formatMoney(v);
    };
    set("metricYtd", d?.totals?.yearToDate || 0);
    set("metricAllTime", d?.totals?.allTime || 0);
    renderTodayHistory(d);
    renderPeriodHistory(d?.recentMskWeeks, {
      date: "#weekHistoryDate",
      sum: "#weekHistorySum",
      sales: "#weekHistorySales",
      earlier: "#weekHistoryEarlier"
    }, d?.totals?.week);
    renderPeriodHistory(d?.recentMskMonths, {
      date: "#monthHistoryDate",
      sum: "#monthHistorySum",
      sales: "#monthHistorySales",
      earlier: "#monthHistoryEarlier"
    }, d?.totals?.month);
  }

  async function loadCached() {
    try {
      const resp = await chrome.runtime.sendMessage({ type: "GET_CACHED" });
      if (!resp?.ok) return null;
      return resp.dashboard || null;
    } catch (e) {
      renderStatus(`Ошибка связи с background: ${e?.message || String(e)}`);
      return null;
    }
  }

  async function fullSync() {
    renderStatus("Синхронизация базы…");
    try {
      const resp = await chrome.runtime.sendMessage({ type: "FULL_SYNC", mode: "auto" });
      if (!resp?.ok) {
        renderStatus(resp?.error || "Ошибка синхронизации");
        return;
      }
      const dash = resp.dashboard || null;
      if (dash) {
        renderStatus("База синхронизирована");
        renderCards(dash);
        if (Array.isArray(dash?.warnings) && dash.warnings.length) {
          const progressText = $("#progressText");
          if (progressText) progressText.textContent = dash.warnings.join(" | ");
        } else {
          const progressText = $("#progressText");
          if (progressText) progressText.textContent = "";
        }
      } else {
        renderStatus("Нет данных");
      }
    } catch (e) {
      renderStatus(`Ошибка связи с background: ${e?.message || String(e)}`);
    }
  }

  async function refresh() {
    renderStatus("Обновляю…");
    try {
      const resp = await chrome.runtime.sendMessage({ type: "REFRESH_NOW", mode: "auto" });
      if (!resp?.ok) {
        renderStatus(resp?.error || "Ошибка обновления");
        return;
      }
      const dash = resp.dashboard || null;
      if (dash) {
        const ins = Number(dash?.meta?.newSalesCount) || 0;
        renderStatus(ins > 0 ? `Готово · +${ins} новых` : "Готово · без новых продаж");
        renderCards(dash);
        if (Array.isArray(dash?.warnings) && dash.warnings.length) {
          const progressText = $("#progressText");
          if (progressText) progressText.textContent = dash.warnings.join(" | ");
        } else {
          const progressText = $("#progressText");
          if (progressText) progressText.textContent = "";
        }
      } else {
        renderStatus("Нет данных");
      }
    } catch (e) {
      renderStatus(`Ошибка связи с background: ${e?.message || String(e)}`);
    }
  }

  async function boot() {
    const theme = await getTheme();
    applyTheme(theme);

    const themeBtn = $("#themeBtn");
    if (themeBtn) {
      themeBtn.addEventListener("click", async () => {
        const cur = await getTheme();
        await setTheme(cur === "dark" ? "light" : "dark");
      });
    }

    const refreshBtn = $("#refresh");
    if (refreshBtn) refreshBtn.addEventListener("click", () => void refresh());

    const fullSyncBtn = $("#fullSync");
    if (fullSyncBtn) fullSyncBtn.addEventListener("click", () => void fullSync());

    const tabBtnDashboard = $("#tabBtnDashboard");
    const tabBtnNotifications = $("#tabBtnNotifications");
    const tabBtnSettings = $("#tabBtnSettings");
    if (tabBtnDashboard) tabBtnDashboard.addEventListener("click", () => setActiveTab(TABS.dashboard));
    if (tabBtnNotifications) tabBtnNotifications.addEventListener("click", () => setActiveTab(TABS.notifications));
    if (tabBtnSettings) tabBtnSettings.addEventListener("click", () => setActiveTab(TABS.settings));

    const saleAlertOpen = $("#saleAlertOpen");
    if (saleAlertOpen) saleAlertOpen.addEventListener("click", () => setActiveTab(TABS.notifications));

    const markNotifyReadBtn = $("#markNotifyRead");
    if (markNotifyReadBtn) markNotifyReadBtn.addEventListener("click", () => void markNotifyRead());
    const clearNotifyHistoryBtn = $("#clearNotifyHistory");
    if (clearNotifyHistoryBtn) clearNotifyHistoryBtn.addEventListener("click", () => void clearNotifyHistory());
    const syncSubscribersBtn = $("#syncSubscribers");
    if (syncSubscribersBtn) syncSubscribersBtn.addEventListener("click", () => void syncSubscribersBaseline());
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (changes[NOTIFY_HISTORY_KEY]) {
        const next = changes[NOTIFY_HISTORY_KEY].newValue;
        renderNotifyHistory(Array.isArray(next) ? next : []);
      }
      if (changes[FOLLOWER_NOTIFY_ENABLED] || changes["cachedSubscribersAt"]) {
        void loadSubscriberStats();
      }
    });

    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.type === "NOTIFY_HISTORY_UPDATED") {
        renderNotifyHistory(msg.items || []);
      }
    });

    void loadNotifyHistory();
    void loadSubscriberStats();

    const notifyToggle = $("#saleNotifyToggle");
    const followerNotifyToggle = $("#followerNotifyToggle");
    const notifyWindowsToggle = $("#notifyWindowsToggle");
    const notifyPoll = $("#saleNotifyPoll");
    try {
      const nv = await chrome.storage.local.get([
        SALE_NOTIFY_ENABLED,
        SALE_NOTIFY_POLL_MIN,
        FOLLOWER_NOTIFY_ENABLED,
        NOTIFY_WINDOWS_ENABLED
      ]);
      if (notifyToggle) notifyToggle.checked = nv?.[SALE_NOTIFY_ENABLED] !== false;
      if (followerNotifyToggle) followerNotifyToggle.checked = nv?.[FOLLOWER_NOTIFY_ENABLED] !== false;
      if (notifyWindowsToggle) notifyWindowsToggle.checked = nv?.[NOTIFY_WINDOWS_ENABLED] !== false;
      if (notifyPoll) {
        const m = Number(nv?.[SALE_NOTIFY_POLL_MIN]) || 0;
        const allowed = [0, 5, 10, 15, 30, 60];
        notifyPoll.value = String(allowed.includes(m) ? m : 30);
      }
    } catch {
      if (notifyToggle) notifyToggle.checked = true;
      if (followerNotifyToggle) followerNotifyToggle.checked = true;
      if (notifyWindowsToggle) notifyWindowsToggle.checked = true;
    }
    if (notifyToggle) {
      notifyToggle.addEventListener("change", async () => {
        try {
          await chrome.storage.local.set({ [SALE_NOTIFY_ENABLED]: !!notifyToggle.checked });
        } catch {}
      });
    }
    if (followerNotifyToggle) {
      followerNotifyToggle.addEventListener("change", async () => {
        try {
          await chrome.storage.local.set({ [FOLLOWER_NOTIFY_ENABLED]: !!followerNotifyToggle.checked });
        } catch {}
      });
    }
    if (notifyWindowsToggle) {
      notifyWindowsToggle.addEventListener("change", async () => {
        try {
          await chrome.storage.local.set({ [NOTIFY_WINDOWS_ENABLED]: !!notifyWindowsToggle.checked });
        } catch {}
      });
    }
    if (notifyPoll) {
      notifyPoll.addEventListener("change", async () => {
        try {
          const n = Number(notifyPoll.value) || 0;
          await chrome.storage.local.set({ [SALE_NOTIFY_POLL_MIN]: n });
        } catch {}
      });
    }

    const cached = await loadCached();
    if (cached) {
      renderStatus("Открыто из кэша");
      renderCards(cached);
      if (Array.isArray(cached?.warnings) && cached.warnings.length) {
        const warn = cached.warnings.join(" | ");
        const progressText = $("#progressText");
        if (progressText) progressText.textContent = warn;
      }
    } else {
      renderStatus("Сначала «Синхронизировать базу», затем «Обновить» для актуальных продаж.");
    }
  }

  void boot();
})();

