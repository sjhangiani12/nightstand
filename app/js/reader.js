/* Nightstand reader: renders an unpacked EPUB as pages. ES5 only.
   Taps: right 30% = next page, left 30% = previous, middle = menu. */
var Reader = (function () {
  var GAP = 40, PADX = 40;
  var r = { tocPg: 0, id: null, base: "", spine: [], toc: [], chapter: 0, parts: [], part: -1, busy: false, page: 0, pages: 1, size: 21, pageW: 538, pageH: 700, turns: 0, title: "", meta: null };
  var onExit = null, onProgress = null;

  function $(id) { return document.getElementById(id); }
  function file(path, cb) {
    Device.helper("/lib/file?p=" + encodeURIComponent(path).replace(/%2F/g, "/"), cb, 15000);
  }
  function dirOf(p) { var i = p.lastIndexOf("/"); return i < 0 ? "" : p.slice(0, i + 1); }
  function join(dir, href) {
    var parts = (dir + href).split("/"), out = [];
    for (var i = 0; i < parts.length; i++) {
      if (parts[i] === "..") out.pop(); else if (parts[i] !== "." && parts[i] !== "") out.push(parts[i]);
    }
    return out.join("/");
  }
  function attr(tag, name) { var m = new RegExp(name + '\\s*=\\s*"([^"]*)"').exec(tag); return m ? m[1] : ""; }

  /* ---- load the package: container.xml -> OPF -> spine + toc ---- */
  function open(id, meta, startLoc, done) {
    r.id = id; r.meta = meta || {}; r.title = (meta && meta.title) || "";
    file(id + "/META-INF/container.xml", function (err, xml) {
      if (err) return done && done("Could not open the book.");
      var rf = /<rootfile\s[^>]*>/.exec(xml || ""), opfPath = rf ? attr(rf[0], "full-path") : "";
      if (!opfPath) return done && done("This book has no package file.");
      file(id + "/" + opfPath, function (err2, opf) {
        if (err2 || !opf) return done && done("Could not read the book.");
        var base = dirOf(opfPath), items = {}, m, re = /<item\s[^>]*>/g;
        while ((m = re.exec(opf))) items[attr(m[0], "id")] = { href: attr(m[0], "href"), type: attr(m[0], "media-type"), props: attr(m[0], "properties") };
        r.spine = [];
        re = /<itemref\s[^>]*>/g;
        while ((m = re.exec(opf))) { var it = items[attr(m[0], "idref")]; if (it && attr(m[0], "linear") !== "no") r.spine.push(join(base, it.href)); }
        if (!r.title) { var t = /<dc:title[^>]*>([^<]*)</.exec(opf); if (t) r.title = t[1]; }
        r.toc = [];
        var navId = null, ncxId = null;
        for (var k in items) if (items.hasOwnProperty(k)) {
          if (/(^|\s)nav(\s|$)/.test(items[k].props || "")) navId = k;
          if (items[k].type === "application/x-dtbncx+xml") ncxId = k;
        }
        var navPath = navId ? join(base, items[navId].href) : null;
        var ncxPath = ncxId ? join(base, items[ncxId].href) : null;
        if (!r.spine.length) return done && done("This book has no readable pages.");
        var finish = function () {
          // Keep only entries we can open (some point at skipped cover pages).
          var kept = [];
          for (var q = 0; q < r.toc.length; q++) if (spineIndex(r.toc[q].path) >= 0 && r.toc[q].text) kept.push(r.toc[q]);
          r.toc = kept;
          var loc = parseLoc(startLoc);
          r.chapter = Math.min(loc.c, r.spine.length - 1);
          loadChapter(r.chapter, function () { goFraction(loc.f); done && done(null); });
        };
        var fromNcx = function () {
          if (!ncxPath) return finish();
          file(id + "/" + ncxPath, function (e4, ncx) {
            var a, re3 = /<navLabel>\s*<text>([\s\S]*?)<\/text>\s*<\/navLabel>\s*<content\b[^>]*src="([^"]*)"/g, ndir = dirOf(ncxPath);
            while (!e4 && ncx && (a = re3.exec(ncx))) {
              var parts = a[2].split("#");
              r.toc.push({ path: join(ndir, decodeURIComponent(parts[0])), anchor: parts[1] || "", text: a[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").replace(/^\s+|\s+$/g, "") });
            }
            finish();
          });
        };
        if (!navPath) return fromNcx();
        file(id + "/" + navPath, function (e3, nav) {
          var a, ndir = dirOf(navPath);
          // Only the toc nav (books also have page-list and landmarks navs).
          var tocNav = nav ? (/<nav\b[^>]*epub:type="toc"[^>]*>([\s\S]*?)<\/nav>/.exec(nav) || [0, nav])[1] : "";
          var re2 = /<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g;
          while (!e3 && tocNav && (a = re2.exec(tocNav))) {
            var parts = a[1].split("#");
            r.toc.push({ path: join(ndir, decodeURIComponent(parts[0])), anchor: parts[1] || "", text: a[2].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").replace(/^\s+|\s+$/g, "") });
          }
          if (!r.toc.length) return fromNcx();
          finish();
        });
      });
    });
  }
  function spineIndex(path) { for (var k = 0; k < r.spine.length; k++) if (r.spine[k] === path) return k; return -1; }
  function parseLoc(s) { var m = /^(\d+):([\d.]+)$/.exec(s || ""); return m ? { c: parseInt(m[1], 10), f: parseFloat(m[2]) } : { c: 0, f: 0 }; }

  /* ---- one chapter, split into parts the old engine can lay out ---- */
  // A 250 KB chapter (Middlemarch) laid out as columns hangs or crashes the
  // Kindle's 2010 WebKit. We cut big chapters into ~40 KB parts at block edges.
  var PART = 40000;
  function helperUrl(dir, src) {
    if (/^(https?:|data:)/.test(src)) return src;
    return "http://127.0.0.1:8765/lib/file?p=" + r.id + "/" + join(dir, src);
  }
  function textHtml(t) { return String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;"); }
  function blocks(node, out) {
    for (var c = node.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 1) {
        var h = c.outerHTML || "";
        if (h.length > PART && c.childNodes.length > 1 && !/^(P|TABLE|PRE|UL|OL|DL)$/.test(c.tagName)) blocks(c, out);
        else out.push(h);
      } else if (c.nodeType === 3 && /\S/.test(c.nodeValue)) out.push(textHtml(c.nodeValue));
    }
  }
  function split(body) {
    if (body.length <= PART * 1.5) return [body];
    var div = document.createElement("div");
    div.innerHTML = body; // detached: parsed, not laid out (img src is parked in data-nsrc)
    var list = [], parts = [], cur = "";
    blocks(div, list);
    div = null;
    for (var i = 0; i < list.length; i++) {
      if (cur && cur.length + list[i].length > PART) { parts.push(cur); cur = ""; }
      cur += list[i];
    }
    if (cur || !parts.length) parts.push(cur);
    return parts;
  }
  function loadChapter(ch, cb) {
    var path = r.spine[ch];
    if (!path) { if (cb) cb(); return; }
    r.busy = true;
    file(r.id + "/" + path, function (err, x) {
      var body = (/<body[^>]*>([\s\S]*)<\/body>/i.exec(x || "") || [0, "<p>This part could not be loaded.</p>"])[1];
      var dir = dirOf(path);
      body = body.replace(/<image\b[^>]*xlink:href="([^"]+)"[^>]*\/?>(<\/image>)?/gi, function (all, src) { return '<img src="' + src + '"/>'; });
      // Park image sources so parsing a detached copy does not start downloads.
      body = body.replace(/(<img\b[^>]*?\s)src=/gi, "$1data-nsrc=");
      var parts = split(body);
      for (var i = 0; i < parts.length; i++) {
        parts[i] = parts[i].replace(/data-nsrc="([^"]*)"/gi, function (all, src) { return 'src="' + helperUrl(dir, src) + '"'; });
      }
      r.chapter = ch; r.parts = parts; r.part = -1; r.busy = false;
      if (cb) cb();
    });
  }
  function showPart(i) {
    r.part = Math.max(0, Math.min(i, r.parts.length - 1));
    $("r-flow").innerHTML = r.parts[r.part] || "";
    layout();
  }
  // Where we are inside the chapter, 0..1, across its parts.
  function chapterFraction() {
    var n = Math.max(1, r.parts.length);
    return Math.min(1, (Math.max(0, r.part) + (r.pages > 1 ? r.page / (r.pages - 1) : 0)) / n);
  }

  function layout() {
    var view = $("reader");
    var H = view.offsetHeight || 777;
    r.pageW = 618 - 2 * PADX;
    r.pageH = H - 56 - 44;
    var page = $("r-page"), flow = $("r-flow");
    page.style.width = r.pageW + "px";
    page.style.height = r.pageH + "px";
    flow.style.height = r.pageH + "px";
    flow.style.width = r.pageW + "px";
    flow.style.fontSize = r.size + "px";
    flow.style.webkitColumnWidth = r.pageW + "px";
    flow.style.webkitColumnGap = GAP + "px";
    flow.style.columnWidth = r.pageW + "px";
    flow.style.columnGap = GAP + "px";
    r.pages = Math.max(1, Math.ceil((flow.scrollWidth + GAP) / (r.pageW + GAP)));
  }

  function draw() {
    if (r.page >= r.pages) r.page = r.pages - 1;
    if (r.page < 0) r.page = 0;
    $("r-flow").style.left = -(r.page * (r.pageW + GAP)) + "px";
    // Share of the book before this page (0 on the first page).
    // Our article EPUBs start with a title page: leave it out of the count.
    var skip = r.spine.length > 1 && /title\.xhtml$/.test(r.spine[0]) ? 1 : 0;
    var cf = chapterFraction();
    var overall = Math.max(0, r.chapter - skip + cf) / Math.max(1, r.spine.length - skip);
    var pct = Math.round(overall * 100);
    $("r-pos").innerHTML = r.parts.length > 1
      ? pct + "%" + (r.spine.length > 1 ? " · part " + (r.chapter + 1) + " of " + r.spine.length : "")
      : "Page " + (r.page + 1) + " of " + r.pages + (r.spine.length > 1 ? " · part " + (r.chapter + 1) + " of " + r.spine.length : "");
    var mins = r.meta && r.meta.minutes ? Math.max(0, Math.round(r.meta.minutes * (1 - overall))) : null;
    $("r-left").innerHTML = mins !== null ? (mins > 0 ? mins + " min left" : "Finished") : pct + "%";
    $("r-menupos").innerHTML = pct + "% read";
    $("r-title").innerHTML = esc(r.title);
    if (onProgress) onProgress(r.id, Math.min(1, overall), r.chapter + ":" + cf.toFixed(4));
  }
  function goFraction(f) {
    var n = Math.max(1, r.parts.length), x = Math.max(0, Math.min(1, f || 0)) * n;
    var i = Math.min(n - 1, Math.floor(x));
    if (i !== r.part) showPart(i);
    r.page = Math.round((x - i) * (r.pages - 1));
    draw();
  }

  function next() {
    if (r.busy) return;
    if (r.page < r.pages - 1) { r.page++; turned(); return; }
    if (r.part < r.parts.length - 1) { showPart(r.part + 1); r.page = 0; turned(); return; }
    if (r.chapter < r.spine.length - 1) { loadChapter(r.chapter + 1, function () { showPart(0); r.page = 0; turned(); }); }
  }
  function prev() {
    if (r.busy) return;
    if (r.page > 0) { r.page--; turned(); return; }
    if (r.part > 0) { showPart(r.part - 1); r.page = r.pages - 1; turned(); return; }
    if (r.chapter > 0) { loadChapter(r.chapter - 1, function () { showPart(r.parts.length - 1); r.page = r.pages - 1; turned(); }); }
  }
  // Full e-ink refresh every 6 turns clears ghosting.
  function turned() { draw(); r.turns++; if (r.turns % 6 === 0) Device.helper("/flash"); }

  function esc(s) { return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;"); }

  function menu(show) { $("r-menu").className = "r-menu" + (show ? "" : " hidden"); }
  var TOC_PER = 9;
  // The entry for where we are now: the last one at or before this chapter.
  function tocNow() {
    var now = -1;
    for (var i = 0; i < r.toc.length; i++) {
      var t = r.toc[i], si = spineIndex(t.path);
      if (si < r.chapter || (si === r.chapter && !t.anchor)) { now = i; continue; }
      if (si > r.chapter) break;
      // Same file: is this chapter's start at or before the page we are on?
      var q = -1;
      for (var k = 0; k < r.parts.length; k++) if (r.parts[k].indexOf('id="' + t.anchor + '"') >= 0) { q = k; break; }
      if (q < 0 || q < r.part) { now = i; continue; }
      if (q > r.part) break;
      var el = document.getElementById(t.anchor);
      if (!el || Math.floor(el.offsetLeft / (r.pageW + GAP)) <= r.page) now = i; else break;
    }
    return now;
  }
  function here() { return r.chapter + ":" + r.part + ":" + r.page; }
  function tocPage(pg) {
    var pages = Math.max(1, Math.ceil(r.toc.length / TOC_PER)), now = tocNow(), html = "";
    r.tocPg = Math.max(0, Math.min(pg, pages - 1));
    for (var i = r.tocPg * TOC_PER; i < Math.min(r.toc.length, (r.tocPg + 1) * TOC_PER); i++) {
      html += '<button type="button" class="' + (i === now ? "now" : "") + '" data-toc="' + i + '">' + esc(r.toc[i].text) + "</button>";
    }
    if (!r.toc.length) html = '<div class="small">This book has no table of contents. Use ‹ Chapter and Chapter › in the menu.</div>';
    $("r-toc-list").innerHTML = html;
    $("r-toc-page").innerHTML = pages > 1 ? (r.tocPg + 1) + " of " + pages : "";
    $("r-toc-prev").style.visibility = r.tocPg > 0 ? "" : "hidden";
    $("r-toc-next").style.visibility = r.tocPg < pages - 1 ? "" : "hidden";
  }
  function toc(show) {
    if (show) tocPage(Math.max(0, Math.floor(Math.max(0, tocNow()) / TOC_PER)));
    $("r-toc").className = "r-toc" + (show ? "" : " hidden");
  }
  // Next / previous chapter: by the table of contents when it has entries
  // in other files, otherwise by file.
  function chapterStep(d) {
    if (r.busy) return;
    var target = -1;
    if (r.toc.length > 1) {
      var now = tocNow(), i = now + d;
      // Back from the middle of a chapter goes to its start first.
      if (d < 0 && now >= 0 && r.jumped !== now + "@" + here()) i = now;
      if (i >= 0 && i < r.toc.length) return jump(i);
      if (i < 0) target = 0;
    } else target = r.chapter + d;
    if (target < 0 || target >= r.spine.length) return;
    loadChapter(target, function () { showPart(0); r.page = 0; menu(false); turned(); });
  }
  function jump(i) {
    var t = r.toc[i], ch = Math.max(0, spineIndex(t.path));
    loadChapter(ch, function () {
      var p = 0;
      if (t.anchor) for (var q = 0; q < r.parts.length; q++) if (r.parts[q].indexOf('id="' + t.anchor + '"') >= 0) { p = q; break; }
      showPart(p);
      r.page = 0;
      if (t.anchor) {
        var el = document.getElementById(t.anchor);
        if (el) r.page = Math.floor(el.offsetLeft / (r.pageW + GAP));
      }
      r.jumped = i + "@" + here();
      toc(false); menu(false); turned();
    });
  }
  function resize(d) {
    var f = chapterFraction();
    r.size = Math.max(15, Math.min(34, r.size + d));
    try { localStorage.setItem("ns-font", String(r.size)); } catch (e) {}
    r.part = -1; goFraction(f); // re-renders the part at the new size
  }

  // Every control in the menu stops its tap here, so it never also turns the
  // page (or reopens the menu) through the page's tap handler underneath.
  function own(id, fn) {
    $(id).addEventListener("click", function (e) { e.stopPropagation(); fn(e); }, false);
  }

  function wire() {
    try { var s = parseInt(localStorage.getItem("ns-font"), 10); if (s) r.size = s; } catch (e) {}
    $("r-page").parentNode.addEventListener("click", function (e) {
      if ($("reader").className.indexOf("hidden") >= 0) return;
      if ($("r-menu").className.indexOf("hidden") < 0 || $("r-toc").className.indexOf("hidden") < 0) return;
      var x = e.clientX / (window.innerWidth || 1072);
      if (x > 0.7) next(); else if (x < 0.3) prev(); else menu(true);
    }, false);
    $("r-menu").addEventListener("click", function (e) {
      e.stopPropagation();
      if (e.target === $("r-menu")) menu(false); // a tap on the page area closes the menu
    }, false);
    own("r-home", function () { menu(false); toc(false); if (onExit) onExit(); });
    // The persistent way out. It works even while a chapter is still loading.
    own("r-exit", function () { r.busy = false; menu(false); toc(false); if (onExit) onExit(); });
    own("r-smaller", function () { resize(-2); });
    own("r-bigger", function () { resize(2); });
    own("r-contents", function () { toc(true); });
    own("r-toc-close", function () { toc(false); menu(false); });
    own("r-toc-prev", function () { tocPage(r.tocPg - 1); });
    own("r-toc-next", function () { tocPage(r.tocPg + 1); });
    own("r-chprev", function () { chapterStep(-1); });
    own("r-chnext", function () { chapterStep(1); });
    $("r-toc").addEventListener("click", function (e) { e.stopPropagation(); }, false);
    $("r-toc-list").addEventListener("click", function (e) {
      var t = e.target;
      while (t && t !== this && t.getAttribute && t.getAttribute("data-toc") === null) t = t.parentNode;
      if (t && t.getAttribute && t.getAttribute("data-toc") !== null) jump(parseInt(t.getAttribute("data-toc"), 10));
    }, false);
  }

  return {
    init: function (exitCb, progressCb) { onExit = exitCb; onProgress = progressCb; wire(); },
    open: function (id, meta, loc, done) { menu(false); toc(false); r.parts = []; r.part = -1; r.busy = false; open(id, meta, loc, done); },
    relayout: function () { if (r.id && r.parts.length) { var f = chapterFraction(); r.part = -1; goFraction(f); } },
    current: function () { return r.id; },
    next: function () { next(); },
    prev: function () { prev(); },
    menu: function (v) { menu(v); },
    toc: function (v) { toc(v); }
  };
})();
