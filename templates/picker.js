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
  // Numbered pins drawn over the page: one badge per listed selector that still matches a visible element.
  var pins = [];
  var badges = {}; // n -> badge node, reused between redraws
  var timer = 0;
  var listening = false;
  var flashing = new WeakMap(); // element -> { outline, offset, t }: the true original style, restored once
  function elFor(selector) {
    try {
      return typeof selector === "string" ? document.querySelector(selector) : null;
    } catch (e) {
      return null; // a selector the page no longer accepts
    }
  }
  function dropBadge(n) {
    var b = badges[n];
    if (b && b.parentNode) b.parentNode.removeChild(b);
    delete badges[n];
  }
  function drawPins() {
    var root = document.body || document.documentElement;
    var live = {};
    for (var i = 0; i < pins.length; i++) {
      var n = pins[i].n;
      var el = elFor(pins[i].selector);
      var r = el ? el.getBoundingClientRect() : null;
      if (!r || (r.width === 0 && r.height === 0)) continue; // not rendered (display:none): no stray badge
      live[n] = true;
      var b = badges[n];
      if (!b) {
        b = document.createElement("div");
        b.setAttribute("data-crewmux-pin", String(n));
        b.textContent = String(n);
        b.style.cssText =
          "position:absolute;z-index:2147483647;pointer-events:none;min-width:20px;height:20px;line-height:20px;padding:0 4px;box-sizing:border-box;" +
          "border-radius:10px;background:#e5484d;color:#fff;font:700 12px/20px sans-serif;text-align:center;box-shadow:0 1px 4px rgba(0,0,0,.4)";
        badges[n] = b;
      }
      if (b.parentNode !== root) root.appendChild(b);
      b.style.left = Math.max(0, r.left + window.scrollX - 8) + "px";
      b.style.top = Math.max(0, r.top + window.scrollY - 8) + "px";
    }
    for (var k in badges) if (!live[k]) dropBadge(k);
  }
  function listen(yes) {
    if (yes === listening) return;
    listening = yes;
    var f = yes ? "addEventListener" : "removeEventListener";
    window[f]("scroll", drawPins, true); // capture: scrolling containers count too
    window[f]("resize", drawPins);
    if (yes) timer = setInterval(drawPins, 1000); // slow fallback for layout changes
    else { clearInterval(timer); timer = 0; }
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
    listen(pins.length > 0);
  }
  function flash(n) {
    for (var i = 0; i < pins.length; i++) {
      if (pins[i].n !== n) continue;
      var el = elFor(pins[i].selector);
      if (!el) return;
      var st = flashing.get(el);
      if (st) clearTimeout(st.t);
      else st = { outline: el.style.outline, offset: el.style.outlineOffset, t: 0 };
      flashing.set(el, st);
      el.style.outline = "3px solid #e5484d";
      el.style.outlineOffset = "2px";
      if (el.scrollIntoView) el.scrollIntoView({ block: "nearest", inline: "nearest" });
      st.t = setTimeout(function () {
        el.style.outline = st.outline;
        el.style.outlineOffset = st.offset;
        flashing.delete(el);
      }, 1500);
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
