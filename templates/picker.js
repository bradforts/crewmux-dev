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
  window.addEventListener("message", function (ev) {
    if (ev.source !== window.parent || !ev.data || ev.data.crewmux !== "pick") return;
    if (ev.data.on) start();
    else stop();
  });
})();
