"use strict";

/*
 * Ценник — контент-скрипт для Wildberries.
 * На странице товара показывает плавающую кнопку «Следить за ценой».
 * WB — SPA, поэтому следим за сменой URL по таймеру.
 */

(function () {
  console.log("[Ценник] контент-скрипт загружен");

  let currentNm = null;
  let root = null;

  function nmFromLocation() {
    const m = location.pathname.match(/\/catalog\/(\d+)/);
    return m ? m[1] : null;
  }

  function priceFromDom() {
    const el = document.querySelector(
      'ins.price-block__final-price, [class*="price-block__final-price"]'
    );
    if (!el) return null;
    const digits = el.textContent.replace(/[^\d]/g, "");
    return digits ? parseInt(digits, 10) : null;
  }

  function titleFromDom() {
    const h = document.querySelector("h1");
    return h ? h.textContent.trim() : document.title;
  }

  function removeWidget() {
    if (root) {
      root.remove();
      root = null;
    }
  }

  function mount(nmId) {
    removeWidget();
    root = document.createElement("div");
    root.id = "cennik-widget";
    root.innerHTML =
      '<svg viewBox="0 0 26 26" fill="none" aria-hidden="true">' +
      '<rect x="1" y="1" width="24" height="24" rx="7" fill="#2783DE"/>' +
      '<path d="M7 15.5 11 11l3 3 5-6" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>' +
      "</svg>" +
      '<button type="button">Следить за ценой</button>';
    document.documentElement.appendChild(root);

    const btn = root.querySelector("button");

    function setDone(text) {
      btn.disabled = true;
      btn.classList.add("cennik-done");
      btn.textContent = text || "✓ Отслеживается";
    }

    browser.runtime
      .sendMessage({ type: "isTracked", id: "wb:" + nmId })
      .then((tracked) => {
        if (tracked) setDone();
      })
      .catch(() => {});

    btn.addEventListener("click", () => {
      btn.disabled = true;
      btn.textContent = "Добавляю…";
      browser.runtime
        .sendMessage({
          type: "addItem",
          source: "wb",
          nmId: nmId,
          url: location.origin + location.pathname,
          titleHint: titleFromDom(),
          priceHint: priceFromDom()
        })
        .then((res) => {
          if (res && res.ok) {
            setDone("✓ Следим! Открой попап расширения");
          } else {
            btn.disabled = false;
            btn.textContent = "Ошибка — попробовать ещё раз";
          }
        })
        .catch(() => {
          btn.disabled = false;
          btn.textContent = "Ошибка — попробовать ещё раз";
        });
    });
  }

  function tick() {
    const nm = nmFromLocation();
    if (nm !== currentNm) {
      currentNm = nm;
      if (nm) {
        mount(nm);
      } else {
        removeWidget();
      }
    }
  }

  tick();
  setInterval(tick, 1500);
})();