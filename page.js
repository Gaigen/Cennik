"use strict";

/*
 * Ценник — полноценная страница управления товарами.
 * Папки, поиск, сортировка, фильтр по магазину.
 * Перерисовывается в реальном времени через storage.onChanged.
 */

const $ = function (s) { return document.querySelector(s); };

const DEFAULTS = {
  intervalMin: 180,
  browserNotif: true,
  notifyOnDrop: true,
  tgToken: "",
  tgChatId: "",
  tgName: "",
  theme: "auto",
  folders: []
};

let items = [];
let settings = Object.assign({}, DEFAULTS);
let currentId = null;
let currentFolder = "__all__";
let refreshTimer = null;

// ---------- утилиты ----------

function fmt(p, cur) {
  const c = cur || "RUB";
  try {
    return new Intl.NumberFormat("ru-RU", {
      style: "currency",
      currency: c,
      minimumFractionDigits: 0,
      maximumFractionDigits: 2
    }).format(p);
  } catch (e) {
    return new Intl.NumberFormat("ru-RU").format(p) + " " + c;
  }
}

function storeName(item) {
  if (item.source === "wb") return "Wildberries";
  if (item.source === "ozon") return "Ozon";
  try {
    return new URL(item.url).hostname.replace(/^www\./, "");
  } catch (e) {
    return "магазин";
  }
}

function relTime(t) {
  if (!t) return "ещё не проверялся";
  const s = Math.floor((Date.now() - t) / 1000);
  if (s < 90) return "только что";
  const m = Math.floor(s / 60);
  if (m < 60) return m + " мин назад";
  const h = Math.floor(m / 60);
  if (h < 24) return h + " ч назад";
  return new Date(t).toLocaleDateString("ru-RU", { day: "numeric", month: "short" });
}

function changePct(item) {
  const h = item.history || [];
  if (h.length < 2) return null;
  const first = h[0].p;
  const last = h[h.length - 1].p;
  if (!first) return null;
  return ((last - first) / first) * 100;
}

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

// ---------- данные ----------

async function loadData() {
  const raw = await browser.storage.local.get({ items: [], settings: {} });
  items = raw.items;
  settings = Object.assign({}, DEFAULTS, raw.settings);
  if (!Array.isArray(settings.folders)) settings.folders = [];
}

function saveSettings() {
  return browser.storage.local.set({ settings: settings });
}

// Мутируем всегда свежие items из хранилища, чтобы не затереть
// параллельные изменения фонового скрипта или попапа.
async function withFreshItems(mutate) {
  const raw = await browser.storage.local.get({ items: [] });
  const fresh = raw.items;
  if (mutate(fresh) === false) return;
  await browser.storage.local.set({ items: fresh });
}

// ---------- тема ----------

function applyTheme() {
  let t = settings.theme || "auto";
  if (t === "auto") {
    t = window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  document.documentElement.setAttribute("data-theme", t);
}

// ---------- сайдбар: папки ----------

function folderCount(id) {
  if (id === "__all__") return items.length;
  if (id === "__none__") {
    return items.filter(function (i) { return !i.folder; }).length;
  }
  return items.filter(function (i) { return i.folder === id; }).length;
}

function renderSidebar() {
  const nav = $("#folders");
  nav.textContent = "";
  const mk = function (id, label, removable) {
    const row = document.createElement("div");
    row.className = "folder" + (currentFolder === id ? " active" : "");
    const btn = document.createElement("button");
    btn.className = "folder-btn";
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = label;
    const cnt = document.createElement("span");
    cnt.className = "count";
    cnt.textContent = String(folderCount(id));
    btn.appendChild(name);
    btn.appendChild(cnt);
    btn.addEventListener("click", function () {
      currentFolder = id;
      renderSidebar();
      renderList();
    });
    row.appendChild(btn);
    if (removable) {
      const del = document.createElement("button");
      del.className = "folder-del";
      del.title = "Удалить папку (товары останутся)";
      del.textContent = "×";
      del.addEventListener("click", async function (e) {
        e.stopPropagation();
        settings.folders = settings.folders.filter(function (f) { return f !== id; });
        if (currentFolder === id) currentFolder = "__all__";
        await saveSettings();
        await withFreshItems(function (fresh) {
          let touched = false;
          for (const it of fresh) {
            if (it.folder === id) {
              it.folder = null;
              touched = true;
            }
          }
          return touched;
        });
        await refresh();
      });
      row.appendChild(del);
    }
    nav.appendChild(row);
  };
  mk("__all__", "Все товары", false);
  for (const f of settings.folders) mk(f, f, true);
  if (settings.folders.length && items.some(function (i) { return !i.folder; })) {
    mk("__none__", "Без папки", false);
  }
}

async function addFolder() {
  const inp = $("#new-folder");
  const name = inp.value.trim();
  if (!name || name === "__all__" || name === "__none__") return;
  if (settings.folders.indexOf(name) === -1) {
    settings.folders.push(name);
    settings.folders.sort(function (a, b) { return a.localeCompare(b, "ru"); });
    await saveSettings();
  }
  inp.value = "";
  currentFolder = name;
  await refresh();
}

// ---------- список ----------

function renderStoreFilter() {
  const sel = $("#store");
  const prev = sel.value;
  sel.textContent = "";
  const names = [];
  for (const it of items) {
    const n = storeName(it);
    if (names.indexOf(n) === -1) names.push(n);
  }
  names.sort(function (a, b) { return a.localeCompare(b, "ru"); });
  const addOpt = function (v, label) {
    const o = document.createElement("option");
    o.value = v;
    o.textContent = label;
    sel.appendChild(o);
  };
  addOpt("all", "Все магазины");
  for (const n of names) addOpt(n, n);
  sel.value = prev && (prev === "all" || names.indexOf(prev) !== -1) ? prev : "all";
}

function visibleItems() {
  let list = items.slice();
  if (currentFolder === "__none__") {
    list = list.filter(function (i) { return !i.folder; });
  } else if (currentFolder !== "__all__") {
    list = list.filter(function (i) { return i.folder === currentFolder; });
  }
  const store = $("#store").value || "all";
  if (store !== "all") {
    list = list.filter(function (i) { return storeName(i) === store; });
  }
  const q = ($("#search").value || "").trim().toLowerCase();
  if (q) {
    list = list.filter(function (i) {
      return (
        (i.title || "").toLowerCase().indexOf(q) !== -1 ||
        storeName(i).toLowerCase().indexOf(q) !== -1
      );
    });
  }
  const sort = $("#sort").value;
  const by = function (fn, dir) {
    list.sort(function (a, b) {
      const x = fn(a);
      const y = fn(b);
      if (x == null && y == null) return 0;
      if (x == null) return 1;
      if (y == null) return -1;
      if (x < y) return -dir;
      if (x > y) return dir;
      return 0;
    });
  };
  if (sort === "added-asc") by(function (i) { return i.added || 0; }, 1);
  else if (sort === "title") by(function (i) { return (i.title || "").toLowerCase(); }, 1);
  else if (sort === "price-asc") by(function (i) { return i.lastPrice; }, 1);
  else if (sort === "price-desc") by(function (i) { return i.lastPrice; }, -1);
  else if (sort === "change-asc") by(changePct, 1);
  else if (sort === "change-desc") by(changePct, -1);
  else by(function (i) { return i.added || 0; }, -1);
  return list;
}

function renderList() {
  const box = $("#list");
  const scroll = box.scrollTop;
  box.textContent = "";
  $("#empty").hidden = items.length > 0;
  const list = visibleItems();
  for (const it of list) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "item" + (it.id === currentId ? " active" : "");

    const main = document.createElement("div");
    main.className = "i-main";
    const t = document.createElement("div");
    t.className = "i-title";
    t.textContent = it.title || "Без названия";
    const sub = document.createElement("div");
    sub.className = "i-sub muted";
    sub.textContent =
      storeName(it) +
      (it.folder ? " · " + it.folder : "") +
      " · " + relTime(it.lastChecked);
    main.appendChild(t);
    main.appendChild(sub);

    const right = document.createElement("div");
    right.className = "i-right";
    const pr = document.createElement("div");
    pr.className = "i-price";
    pr.textContent = it.lastPrice != null ? fmt(it.lastPrice, it.currency) : "—";
    right.appendChild(pr);
    const pct = changePct(it);
    if (pct != null) {
      const ch = document.createElement("div");
      ch.className = "badge " + (pct < -0.05 ? "down" : pct > 0.05 ? "up" : "flat");
      ch.textContent = (pct > 0 ? "+" : "") + pct.toFixed(1) + "%";
      right.appendChild(ch);
    }
    if (it.target != null) {
      const tg = document.createElement("div");
      tg.className = "i-target muted";
      tg.textContent = "цель " + fmt(it.target, it.currency);
      right.appendChild(tg);
    }

    row.appendChild(main);
    row.appendChild(right);
    row.addEventListener("click", function () {
      currentId = it.id;
      renderList();
      renderDetail();
    });
    box.appendChild(row);
  }
  if (!list.length && items.length) {
    const d = document.createElement("div");
    d.className = "muted pad";
    d.textContent = "Ничего не найдено по текущим фильтрам.";
    box.appendChild(d);
  }
  box.scrollTop = scroll;
}

// ---------- карточка товара ----------

function renderFolderSelect(it) {
  const sel = $("#d-folder");
  if (document.activeElement === sel) return;
  sel.textContent = "";
  const addOpt = function (v, label) {
    const o = document.createElement("option");
    o.value = v;
    o.textContent = label;
    sel.appendChild(o);
  };
  addOpt("", "Без папки");
  for (const f of settings.folders) addOpt(f, f);
  sel.value = it.folder && settings.folders.indexOf(it.folder) !== -1 ? it.folder : "";
}

function renderStats(it) {
  const box = $("#d-stats");
  box.textContent = "";
  const h = it.history || [];
  if (!h.length) return;
  let min = Infinity;
  let max = -Infinity;
  for (const pt of h) {
    if (pt.p < min) min = pt.p;
    if (pt.p > max) max = pt.p;
  }
  const mk = function (label, value) {
    const d = document.createElement("div");
    d.className = "stat";
    const l = document.createElement("div");
    l.className = "muted";
    l.textContent = label;
    const v = document.createElement("div");
    v.textContent = value;
    d.appendChild(l);
    d.appendChild(v);
    box.appendChild(d);
  };
  mk("Минимум", fmt(min, it.currency));
  mk("Максимум", fmt(max, it.currency));
  mk("Замеров", String(h.length));
}

function drawChart(it) {
  const c = $("#d-chart");
  const dpr = window.devicePixelRatio || 1;
  const W = c.clientWidth || 380;
  const H = c.clientHeight || 230;
  c.width = Math.round(W * dpr);
  c.height = Math.round(H * dpr);
  const ctx = c.getContext("2d");
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, W, H);
  const h = it.history || [];
  const note = $("#d-note");
  if (h.length < 2) {
    note.textContent = h.length
      ? "Пока одна точка — график появится, когда цена изменится."
      : "Истории пока нет.";
    return;
  }
  note.textContent =
    new Date(h[0].t).toLocaleDateString("ru-RU") +
    " — " +
    new Date(h[h.length - 1].t).toLocaleDateString("ru-RU") +
    " · " + h.length + " замеров";
  let min = Infinity;
  let max = -Infinity;
  for (const pt of h) {
    if (pt.p < min) min = pt.p;
    if (pt.p > max) max = pt.p;
  }
  if (it.target != null) {
    if (it.target < min) min = it.target;
    if (it.target > max) max = it.target;
  }
  if (min === max) {
    min -= 1;
    max += 1;
  }
  const padL = 10;
  const padR = 10;
  const padT = 18;
  const padB = 10;
  const t0 = h[0].t;
  const t1 = h[h.length - 1].t;
  const x = function (t) {
    return padL + ((t - t0) / Math.max(1, t1 - t0)) * (W - padL - padR);
  };
  const y = function (p) {
    return padT + (1 - (p - min) / (max - min)) * (H - padT - padB);
  };
  const line = cssVar("--accent") || "#2783DE";
  // ступенчатая линия: цена держится до следующего изменения
  ctx.beginPath();
  ctx.moveTo(x(h[0].t), y(h[0].p));
  for (let i = 1; i < h.length; i++) {
    ctx.lineTo(x(h[i].t), y(h[i - 1].p));
    ctx.lineTo(x(h[i].t), y(h[i].p));
  }
  ctx.lineTo(W - padR, y(h[h.length - 1].p));
  ctx.strokeStyle = line;
  ctx.lineWidth = 2;
  ctx.lineJoin = "round";
  ctx.stroke();
  // заливка под линией
  ctx.lineTo(W - padR, H - padB);
  ctx.lineTo(padL, H - padB);
  ctx.closePath();
  ctx.fillStyle = line + "22";
  ctx.fill();
  // пунктир целевой цены
  if (it.target != null) {
    ctx.beginPath();
    ctx.setLineDash([5, 4]);
    ctx.moveTo(padL, y(it.target));
    ctx.lineTo(W - padR, y(it.target));
    ctx.strokeStyle = cssVar("--ok") || "#2e9e5b";
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.setLineDash([]);
  }
  // подписи min/max
  ctx.fillStyle = cssVar("--muted") || "#888";
  ctx.font = "11px sans-serif";
  ctx.fillText(fmt(max, it.currency), padL + 2, padT - 5);
  ctx.fillText(fmt(min, it.currency), padL + 2, H - padB - 4);
}

function renderDetail() {
  const panel = $("#detail");
  const it = items.find(function (x) { return x.id === currentId; });
  if (!it) {
    currentId = null;
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  const a = $("#d-title");
  a.textContent = it.title || "Без названия";
  a.href = it.url;
  $("#d-store").textContent =
    storeName(it) +
    " · добавлен " + new Date(it.added).toLocaleDateString("ru-RU") +
    " · проверка: " + relTime(it.lastChecked);
  $("#d-price").textContent = it.lastPrice != null ? fmt(it.lastPrice, it.currency) : "нет данных";
  const pct = changePct(it);
  const ch = $("#d-change");
  if (pct != null) {
    ch.hidden = false;
    ch.className = "badge " + (pct < -0.05 ? "down" : pct > 0.05 ? "up" : "flat");
    ch.textContent = (pct > 0 ? "+" : "") + pct.toFixed(1) + "% с начала слежения";
  } else {
    ch.hidden = true;
  }
  if (document.activeElement !== $("#d-target")) {
    $("#d-target").value = it.target != null ? String(it.target) : "";
  }
  renderFolderSelect(it);
  renderStats(it);
  drawChart(it);
}

// ---------- общий рендер и рилтайм ----------

function renderAll() {
  applyTheme();
  renderSidebar();
  renderStoreFilter();
  renderList();
  renderDetail();
  $("#version").textContent = "Ценник v" + browser.runtime.getManifest().version + " · всё локально";
}

async function refresh() {
  await loadData();
  renderAll();
}

// Любое изменение хранилища (фон обновил цену, попап добавил товар,
// сменилась тема) — перерисовываем страницу без перезагрузки.
browser.storage.onChanged.addListener(function (changes, area) {
  if (area !== "local") return;
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(function () {
    refreshTimer = null;
    refresh();
  }, 150);
});

window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyTheme);
window.addEventListener("resize", function () {
  if (currentId) renderDetail();
});

// ---------- события ----------

$("#search").addEventListener("input", renderList);
$("#sort").addEventListener("change", renderList);
$("#store").addEventListener("change", renderList);

$("#btn-add-folder").addEventListener("click", addFolder);
$("#new-folder").addEventListener("keydown", function (e) {
  if (e.key === "Enter") addFolder();
});

$("#btn-check").addEventListener("click", async function () {
  const b = $("#btn-check");
  if (b.disabled) return;
  b.disabled = true;
  b.textContent = "Проверяю…";
  try {
    await browser.runtime.sendMessage({ type: "checkNow" }).catch(function () { return null; });
    await refresh();
  } finally {
    b.disabled = false;
    b.textContent = "Проверить все";
  }
});

$("#d-close").addEventListener("click", function () {
  currentId = null;
  $("#detail").hidden = true;
  renderList();
});

$("#d-refresh").addEventListener("click", async function () {
  const b = $("#d-refresh");
  if (!currentId || b.classList.contains("spin")) return;
  b.classList.add("spin");
  let res = null;
  try {
    res = await browser.runtime
      .sendMessage({ type: "checkOne", id: currentId })
      .catch(function () { return null; });
    await refresh();
  } finally {
    b.classList.remove("spin");
  }
  if (!res || !res.ok) {
    $("#d-note").textContent = (res && res.error) || "не удалось обновить";
  }
});

$("#d-save").addEventListener("click", async function () {
  if (!currentId) return;
  const raw = $("#d-target").value.trim().replace(",", ".");
  let target = null;
  if (raw) {
    const n = parseFloat(raw);
    if (!isFinite(n) || n <= 0) {
      $("#d-note").textContent = "Некорректная целевая цена";
      return;
    }
    target = Math.round(n * 100) / 100;
  }
  const folder = $("#d-folder").value || null;
  await withFreshItems(function (fresh) {
    const it = fresh.find(function (x) { return x.id === currentId; });
    if (!it) return false;
    it.target = target;
    it.folder = folder;
    return true;
  });
  const b = $("#d-save");
  b.textContent = "✓";
  setTimeout(function () {
    b.textContent = "Сохранить";
  }, 900);
  await refresh();
});

let armDelete = 0;
$("#d-delete").addEventListener("click", async function () {
  const b = $("#d-delete");
  if (Date.now() - armDelete > 3000) {
    armDelete = Date.now();
    b.textContent = "Точно удалить?";
    setTimeout(function () {
      if (armDelete) b.textContent = "Удалить";
      armDelete = 0;
    }, 3000);
    return;
  }
  const id = currentId;
  currentId = null;
  armDelete = 0;
  b.textContent = "Удалить";
  $("#detail").hidden = true;
  await withFreshItems(function (fresh) {
    const i = fresh.findIndex(function (x) { return x.id === id; });
    if (i === -1) return false;
    fresh.splice(i, 1);
    return true;
  });
  await refresh();
});

refresh();