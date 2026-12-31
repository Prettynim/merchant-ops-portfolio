/**
 * Classic ↔ NEXT, in ONE tab, without losing either view's progress (2026-12-18, ops: "I still want switch between
 * classic and NEXT without losing any progress or data").
 *
 * Loaded by BOTH pages (tools/public/app/index.html and tools/public/hub.html) — one rule, two surfaces.
 * The first switch opens the other view in a full-screen frame over this page, loaded once (`?embed=1`). Every later switch
 * only shows / hides it. Neither page is reloaded, so each keeps what it holds only in the page: the run log, filters,
 * scroll, typed adID lists, tool results on screen, a send sheet. The server's data (the loaded run, sends, the day's
 * history) was never at risk. A switch pressed INSIDE the frame asks the page around it to show itself again (postMessage,
 * same origin only), so frames never nest. Same server, so nothing is re-pulled and nothing is sent.
 *
 * Plain script (not a module) so the classic page's inline onclick can call it.
 */
(function () {
  var EMBEDDED = false;
  try { EMBEDDED = new URLSearchParams(location.search).has("embed") && window.parent !== window; } catch (e) { EMBEDDED = false; }
  var isClassic = location.pathname.indexOf("/classic") === 0;
  var frame = null;

  function show(on) {
    if (!frame) return;
    frame.style.display = on ? "block" : "none";
    document.documentElement.style.overflow = on ? "hidden" : "";
    frame.setAttribute("aria-hidden", on ? "false" : "true");
    if (on) { try { frame.focus(); } catch (e) { /* not focusable yet */ } }
  }

  /** The switch. Returns false so an inline onclick also stops the link. */
  window.hubSwitchView = function (e) {
    if (e && e.preventDefault) e.preventDefault();
    if (EMBEDDED) { window.parent.postMessage({ hubView: "back" }, location.origin); return false; }
    if (!frame) {
      frame = document.createElement("iframe");
      frame.id = "hub-other-view";
      frame.src = isClassic ? "/?embed=1" : "/classic?embed=1";
      frame.title = isClassic ? "New view (kept open — switching back keeps both views as they were)" : "Classic view (kept open — switching back keeps both views as they were)";
      var s = frame.style;
      s.position = "fixed"; s.left = "0"; s.top = "0"; s.width = "100%"; s.height = "100%"; s.border = "0"; s.zIndex = "2147483646"; s.background = "#fff";
      document.body.appendChild(frame);
    }
    show(true);
    return false;
  };

  window.addEventListener("message", function (ev) {
    if (ev.origin !== location.origin || !ev.data || ev.data.hubView !== "back") return;
    if (frame && ev.source === frame.contentWindow) show(false);
  });

  window.hubViewEmbedded = EMBEDDED;
})();
