// crewmux picker: injected into the user's preview pages by the picker proxy. No imports.
(function () {
  if (window.__crewmuxPicker) return; // a second copy (framed twice, or injected into a fetched fragment) would double every pin
  window.__crewmuxPicker = true;
  var BOARD = __CREWMUX_BOARD_ORIGIN__;
  var on = false;
  var last = null;
  var prevOutline = "";
  var prevOffset = "";

  function unmark() {
    if (last) {
      last.style.outline = prevOutline;
      last.style.outlineOffset = prevOffset;
      last = null;
    }
  }
  function mark(el) {
    if (el === last) return;
    unmark();
    last = el;
    prevOutline = el.style.outline;
    prevOffset = el.style.outlineOffset;
    el.style.outline = "2px solid #e5484d";
    el.style.outlineOffset = "2px";
  }
  function selectorOf(el) {
    if (el.id) {
      var same = document.querySelectorAll("[id=" + JSON.stringify(el.id) + "]");
      if (same.length === 1) return "#" + (window.CSS && CSS.escape ? CSS.escape(el.id) : el.id);
    }
    var parts = [];
    var cur = el;
    while (cur && cur.nodeType === 1 && parts.length < 4) {
      var tag = cur.tagName.toLowerCase();
      var n = 1;
      for (var s = cur.previousElementSibling; s; s = s.previousElementSibling) if (s.tagName === cur.tagName) n++;
      parts.unshift(tag + ":nth-of-type(" + n + ")");
      if (tag === "html") break;
      cur = cur.parentElement;
    }
    return parts.join(" > ");
  }
  function onMove(ev) {
    if (ev.target && ev.target.nodeType === 1) mark(ev.target);
  }
  function onClick(ev) {
    ev.preventDefault();
    ev.stopPropagation();
    var el = ev.target;
    if (!el || el.nodeType !== 1) return;
    var text = (el.innerText || "").trim().slice(0, 200);
    window.parent.postMessage(
      { crewmux: "picked", path: location.pathname, selector: selectorOf(el), text: text, tag: el.tagName.toLowerCase() },
      BOARD
    );
  }
  function onKey(ev) {
    if (ev.key === "Escape") {
      stop();
      window.parent.postMessage({ crewmux: "pick-stopped" }, BOARD);
    }
  }
  function start() {
    if (on) return;
    on = true;
    document.addEventListener("mousemove", onMove, true);
    document.addEventListener("click", onClick, true);
    document.addEventListener("keydown", onKey, true);
  }
  function stop() {
    if (!on) return;
    on = false;
    unmark();
    document.removeEventListener("mousemove", onMove, true);
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("keydown", onKey, true);
  }
  // Numbered pins drawn over the page: one badge per listed selector that still matches an element.
  var pins = [];
  var badges = [];
  var timer = 0;
  function clearBadges() {
    for (var i = 0; i < badges.length; i++) if (badges[i].parentNode) badges[i].parentNode.removeChild(badges[i]);
    badges = [];
  }
  function elFor(selector) {
    try {
      return typeof selector === "string" ? document.querySelector(selector) : null;
    } catch (e) {
      return null; // a selector the page no longer accepts
    }
  }
  function drawPins() {
    clearBadges();
    var root = document.body || document.documentElement;
    for (var i = 0; i < pins.length; i++) {
      var el = elFor(pins[i].selector);
      if (!el) continue;
      var r = el.getBoundingClientRect();
      var b = document.createElement("div");
      b.setAttribute("data-crewmux-pin", String(pins[i].n));
      b.textContent = String(pins[i].n);
      b.style.cssText =
        "position:absolute;z-index:2147483647;pointer-events:none;min-width:20px;height:20px;line-height:20px;padding:0 4px;box-sizing:border-box;" +
        "border-radius:10px;background:#e5484d;color:#fff;font:700 12px/20px sans-serif;text-align:center;box-shadow:0 1px 4px rgba(0,0,0,.4);" +
        "left:" + Math.max(0, r.left + window.scrollX - 8) + "px;top:" + Math.max(0, r.top + window.scrollY - 8) + "px";
      root.appendChild(b);
      badges.push(b);
    }
  }
  function setPins(list) {
    pins = [];
    if (Array.isArray(list)) {
      for (var i = 0; i < list.length && pins.length < 50; i++) {
        var p = list[i];
        if (p && typeof p.n === "number" && typeof p.selector === "string") pins.push({ n: p.n, selector: p.selector });
      }
    }
    drawPins();
    if (pins.length && !timer) timer = setInterval(drawPins, 600); // the page moves under the badges: follow it
    else if (!pins.length && timer) { clearInterval(timer); timer = 0; }
  }
  function flash(n) {
    for (var i = 0; i < pins.length; i++) {
      if (pins[i].n !== n) continue;
      var el = elFor(pins[i].selector);
      if (!el) return;
      var o = el.style.outline;
      var off = el.style.outlineOffset;
      el.style.outline = "3px solid #e5484d";
      el.style.outlineOffset = "2px";
      if (el.scrollIntoView) el.scrollIntoView({ block: "nearest", inline: "nearest" });
      setTimeout(function () {
        el.style.outline = o;
        el.style.outlineOffset = off;
      }, 900);
      return;
    }
  }
  window.addEventListener("message", function (ev) {
    if (ev.source !== window.parent || !ev.data) return;
    var d = ev.data;
    if (d.crewmux === "pick") {
      if (d.on) start();
      else stop();
    } else if (d.crewmux === "pins") setPins(d.pins);
    else if (d.crewmux === "flash" && typeof d.n === "number") flash(d.n);
  });
})();
