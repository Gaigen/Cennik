"use strict";

(function () {
  let currentPid = null;
  let root = null;
  let updateWidget = null;
  const priceWidgets = '[data-widget^="webPrice"], [data-widget="webSale"], [data-widget="webCurrentPrice"]';

  function pidFromLocation() {
    const m = location.pathname.match(/\/product\/(?:[^\/?#]*-)?(\d{5,})/);
    return m ? m[1] : null;
  }

  function fromJsonLd() {
    const out = { price: null, title: null };
    const nodes = document.querySelectorAll('script[type="application/ld+json"]');
    for (const node of nodes) {
      let data;
      try {
        data = JSON.parse(node.textContent);
      } catch (e) {
        continue;
      }
      const list = Array.isArray(data) ? data : [data];
      for (const d of list) {
        if (!d || d["@type"] !== "Product") continue;
        const offers = Array.isArray(d.offers) ? d.offers[0] : d.offers;
        if (offers && offers.price != null) {
          const p = Math.round(parseFloat(String(offers.price)));
          if (p > 0) out.price = p;
        }
        if (d.name) out.title = String(d.name);
        return out;
      }
    }
    return out;
  }

  function parseNum(raw) {
    if (raw == null) return null;
    const s = String(raw).replace(/\u00a0/g, " ").replace(/\s/g, "").replace(",", ".");
    const n = parseFloat(s);
    return isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
  }

  function priceFromText(txt) {
    const s = String(txt || "").replace(/\u00a0/g, " ").trim();
    if (!s) return null;
    const m = s.match(/([\d\s]+(?:[.,]\d{1,2})?)\s*(?:₽|руб)/i);
    if (m) return parseNum(m[1]);
    const bare = s.match(/^[\d\s.,]+$/);
    if (bare) return parseNum(s);
    return null;
  }

  function priceFromElement(el) {
    if (!el) return null;
    const content = el.getAttribute && el.getAttribute("content");
    if (content != null && String(content).trim() !== "") {
      const p = parseNum(content);
      if (p != null) return { price: p, currency: "RUB" };
    }
    const p = priceFromText(el.textContent);
    if (p != null) return { price: p, currency: "RUB" };
    return null;
  }

  function microdataPrice() {
    const scopes = document.querySelectorAll('[itemtype*="schema.org/Product"]');
    for (const scope of scopes) {
      const priceEl = scope.querySelector('[itemprop="price"]');
      const found = priceFromElement(priceEl);
      if (found) return found;
    }
    const lone = document.querySelector('[itemprop="price"]');
    return priceFromElement(lone);
  }

  function domPrice() {
    const sels = [
      '[data-widget="webPrice"]',
      '[data-widget="webSale"]',
      '[data-widget="webCurrentPrice"]',
      'span[class*="price"]'
    ];
    for (const sel of sels) {
      const nodes = document.querySelectorAll(sel);
      for (const el of nodes) {
        const found = priceFromElement(el);
        if (found) return found;
        const p = priceFromText(el.textContent);
        if (p != null) return { price: p, currency: "RUB" };
      }
    }
    return null;
  }

  function priceLabel(text) {
    const label = text.replace(/[\d\s]+(?:[.,]\d{1,2})?\s*(?:₽|руб\.?)/gi, " ")
      .trim().replace(/\s+/g, " ").toLowerCase();
    if (/^(с банками(?:[-‑– ]партн[её]рами)?|с картой ozon|с ozon картой|с ozon банком)$/.test(label)) return "bank";
    if (/^(с другими банками|без карты ozon|без ozon карты)$/.test(label)) return "regular";
    return null;
  }

  function labeledPrices(scope) {
    if (!scope || !/банками|ozon/i.test(scope.textContent)) return { regular: null, bank: null };
    const labels = [];
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const mode = priceLabel(node.textContent);
      if (mode && node.parentElement.getClientRects().length) labels.push({ node, mode });
    }

    const amounts = { regular: new Set(), bank: new Set() };
    for (const { node, mode } of labels) {
      for (let block = node.parentElement, depth = 0; block && depth < 6; block = block.parentElement, depth++) {
        if (labels.some(other => other.mode !== mode && block.contains(other.node))) break;
        const text = block.textContent;
        if (text.length > 240) break;
        const amount = /₽|руб/i.test(text) ? priceFromText(text) : null;
        if (amount != null) {
          amounts[mode].add(amount);
          break;
        }
        if (block === scope) break;
      }
    }
    return {
      regular: amounts.regular.size === 1 ? amounts.regular.values().next().value : null,
      bank: amounts.bank.size === 1 ? amounts.bank.values().next().value : null
    };
  }

  function priceOptions() {
    let partial = null;
    for (const widget of document.querySelectorAll(priceWidgets)) {
      const found = labeledPrices(widget);
      if (found.bank != null && found.regular != null) return found;
      if (!partial && (found.bank != null || found.regular != null)) partial = found;
    }
    const body = document.body;
    if (!body || !/с\s+другими\s+банками|без\s+(?:карты\s+ozon|ozon\s+карты)/i.test(body.textContent)) {
      return partial || { regular: null, bank: null };
    }
    const found = labeledPrices(body);
    return found.regular != null && found.bank != null ? found : partial || { regular: null, bank: null };
  }

  function findPrice(mode) {
    const options = priceOptions();
    if (options[mode] != null) return { price: options[mode], currency: "RUB" };
    if (mode === "bank" || options.bank != null) return null;
    const ld = fromJsonLd();
    if (ld.price != null) return { price: ld.price, currency: "RUB" };
    return microdataPrice() || domPrice() || null;
  }

  function titleFromDom() {
    const ld = fromJsonLd();
    if (ld.title) return ld.title;
    const h = document.querySelector("h1");
    return h ? h.textContent.trim() : document.title;
  }

  function removeWidget() {
    if (root) {
      root.remove();
      root = null;
    }
    updateWidget = null;
  }

  function mount(pid) {
    removeWidget();
    const widget = cennikCreateWidget(t("trackPriceBtn"));
    root = widget.root;
    root.classList.add("cennik-ozon");
    root.setAttribute("role", "group");
    root.setAttribute("aria-label", t("ozonPriceChoice"));
    const bankButton = document.createElement("button");
    bankButton.type = "button";
    bankButton.className = "cennik-bank";
    root.appendChild(bankButton);
    document.documentElement.appendChild(root);

    const fmt = new Intl.NumberFormat(fmtLocale(), {
      style: "currency", currency: "RUB", minimumFractionDigits: 0
    });
    let trackedMode = null;
    let pending = true;
    let failed = null;
    const buttons = { regular: widget.btn, bank: bankButton };

    function render() {
      if (root !== widget.root || pid !== pidFromLocation()) return;
      const prices = priceOptions();
      const showBank = prices.bank != null || trackedMode === "bank";
      bankButton.hidden = !showBank;
      for (const [mode, button] of Object.entries(buttons)) {
        const active = trackedMode === mode;
        const label = t(mode === "bank" ? "ozonBankPrice" : "ozonRegularPrice");
        button.disabled = pending || active || (mode === "bank" && prices.bank == null);
        button.classList.toggle("cennik-done", active);
        const labelWithAmount = prices[mode] == null ? label : label + " · " + fmt.format(prices[mode]);
        const action = showBank ? labelWithAmount : t("trackPriceBtn");
        const done = showBank ? t("tracking") + " · " + label : t("tracking");
        button.textContent = pending === mode ? t("adding") : active ? done : failed === mode ? t("trackError") : action;
        button.title = active ? done : t("trackPriceBtn") + " · " + label;
      }
    }

    async function track(mode) {
      if (pending || mode === trackedMode || pid !== pidFromLocation()) return;
      const price = priceOptions()[mode];
      if (mode === "bank" && price == null) return render();
      pending = mode;
      failed = null;
      render();
      try {
        const result = await browser.runtime.sendMessage({
          type: "addItem",
          source: "ozon",
          pid: pid,
          url: location.origin + location.pathname,
          titleHint: titleFromDom(),
          priceHint: price,
          ozonPriceMode: mode
        });
        if (!result || !result.ok) throw new Error("addItem");
        trackedMode = result.item?.ozonPriceMode || "regular";
      } catch (e) {
        failed = mode;
      } finally {
        pending = false;
        render();
      }
    }

    widget.btn.addEventListener("click", () => track("regular"));
    bankButton.addEventListener("click", () => track("bank"));
    updateWidget = render;
    render();
    browser.runtime.sendMessage({ type: "getItem", id: "ozon:" + pid })
      .then(item => {
        if (item) trackedMode = item.ozonPriceMode || "regular";
      })
      .catch(() => {})
      .finally(() => {
        pending = false;
        render();
      });
  }

  browser.runtime.onMessage.addListener(function (msg) {
    if (msg && msg.type === "readPrice") {
      if (msg.ozonPid && String(msg.ozonPid) !== pidFromLocation()) return Promise.resolve(null);
      return Promise.resolve(findPrice(msg.ozonPriceMode === "bank" ? "bank" : "regular"));
    }
    return undefined;
  });

  function tick() {
    const pid = pidFromLocation();
    if (pid !== currentPid) {
      currentPid = pid;
      if (pid) {
        mount(pid);
      } else {
        removeWidget();
      }
    } else if (updateWidget) updateWidget();
  }

  tick();
  setInterval(tick, 1500);
})();
