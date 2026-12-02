// Interface audit for the DitCopy page, in the spirit of Proxymity's S13 (every control clickable) and S19 (names, contrast, size,
// clipping, overlap). It runs INSIDE the page: paste it into the console, or let tools/ui-audit-run.js load the page in a browser.
// It evaluates to a report { checked, violations: [{rule, what, detail}] }. Zero violations is a pass.
//   A1 name      every control has an accessible name (a person using a screen reader, or tooltips, can tell what it does)
//   A2 size      every visible control is at least 22 x 22 px (small targets are hard to hit)
//   A3 contrast  text has at least 4.5:1 contrast with its background (3:1 for large text)
//   A4 clipping  text is never silently cut off (it must wrap, scroll, or end in an ellipsis)
//   A5 overlap   no two controls overlap each other
//   A6 click     the centre of every visible control really belongs to that control (nothing covers it)
//   A7 fit       the page itself does not scroll, and no panel is wider than the window
(function auditPage() {
  const violations = [];
  const add = (rule, el, detail) => violations.push({ rule, what: describe(el), detail });
  const describe = (el) => {
    const id = el.id ? "#" + el.id : "";
    const text = (el.getAttribute("aria-label") || el.textContent || el.getAttribute("placeholder") || "").trim().replace(/\s+/g, " ").slice(0, 40);
    return `${el.tagName.toLowerCase()}${id}${text ? ` "${text}"` : ""}`;
  };

  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
      const s = getComputedStyle(n);
      if (s.display === "none" || s.visibility === "hidden" || Number(s.opacity) === 0) return false;
      if (n.tagName === "DETAILS" && !n.open && n !== el && !(el.tagName === "SUMMARY" && el.parentElement === n)) return false;
    }
    return true;
  };

  // A control scrolled out of its panel is not on screen, so it cannot overlap anything or be clicked until it is scrolled in.
  const clipped = (el) => {
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    for (let n = el.parentElement; n && n !== document.documentElement; n = n.parentElement) {
      const s = getComputedStyle(n);
      if (s.overflowX === "visible" && s.overflowY === "visible") continue;
      const b = n.getBoundingClientRect();
      if (cx < b.left || cx > b.right || cy < b.top || cy > b.bottom) return true;
    }
    return false;
  };
  const controls = [...document.querySelectorAll("button, a[href], input, select, textarea, summary")].filter(visible);

  // A1 name
  for (const el of controls) {
    const labelled = el.labels && el.labels.length;
    const name = (el.getAttribute("aria-label") || el.getAttribute("aria-labelledby") || el.getAttribute("title") || (labelled ? "x" : "") ||
      (el.tagName === "INPUT" && ["checkbox", "radio"].includes(el.type) && el.closest("label") ? "x" : "") ||
      (["BUTTON", "A", "SUMMARY"].includes(el.tagName) ? el.textContent.trim() : "") || el.getAttribute("placeholder") || "").trim();
    if (!name) add("A1 name", el, "no accessible name");
  }

  // A2 size
  for (const el of controls) {
    if (el.type === "checkbox" || el.type === "radio") continue; // the label around it is the target
    const r = el.getBoundingClientRect();
    if (r.height < 22 || r.width < 22) add("A2 size", el, `${Math.round(r.width)} x ${Math.round(r.height)} px`);
  }

  // A3 contrast
  const parse = (c) => {
    const m = c.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const p = m[1].split(",").map((x) => parseFloat(x));
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  };
  const lum = ({ r, g, b }) => {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const backdrop = (el) => {
    let layers = [];
    for (let n = el; n; n = n.parentElement) {
      const c = parse(getComputedStyle(n).backgroundColor);
      if (c && c.a > 0) { layers.push(c); if (c.a >= 1) break; }
    }
    let base = { r: 18, g: 20, b: 26 };
    for (const c of layers.reverse()) base = { r: c.r * c.a + base.r * (1 - c.a), g: c.g * c.a + base.g * (1 - c.a), b: c.b * c.a + base.b * (1 - c.a) };
    return base;
  };
  const seenText = new Set();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!n.textContent.trim()) continue;
    const el = n.parentElement;
    if (!el || seenText.has(el) || !visible(el) || /^(SCRIPT|STYLE)$/.test(el.tagName)) continue;
    seenText.add(el);
    const s = getComputedStyle(el);
    const fg = parse(s.color);
    if (!fg) continue;
    const bg = backdrop(el);
    const l1 = lum(fg), l2 = lum(bg);
    const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    const px = parseFloat(s.fontSize), bold = parseInt(s.fontWeight, 10) >= 700;
    const need = px >= 24 || (px >= 18.66 && bold) ? 3 : 4.5;
    const disabled = el.closest("button:disabled, input:disabled, select:disabled, textarea:disabled, [aria-disabled='true']");
    if (ratio < need && !disabled) add("A3 contrast", el, `${ratio.toFixed(2)}:1, needs ${need}:1`);
  }

  // A4 clipping
  for (const el of document.querySelectorAll("body *")) {
    if (!visible(el) || el.children.length > 0) continue;
    const s = getComputedStyle(el);
    if (s.overflowX === "hidden" && s.textOverflow !== "ellipsis" && el.scrollWidth > el.clientWidth + 1 && el.textContent.trim()) {
      add("A4 clipping", el, `content is ${el.scrollWidth}px wide in ${el.clientWidth}px and is cut off silently`);
    }
  }

  // A5 overlap
  const rects = controls.filter((e) => !(e.type === "checkbox" || e.type === "radio") && !clipped(e)).map((el) => ({ el, r: el.getBoundingClientRect() }));
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i], b = rects[j];
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const w = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
      const h = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
      if (w > 2 && h > 2) add("A5 overlap", a.el, `overlaps ${describe(b.el)} by ${Math.round(w)} x ${Math.round(h)} px`);
    }
  }

  // A6 click
  for (const el of controls) {
    el.scrollIntoView({ block: "center", inline: "nearest" });
    const r = el.getBoundingClientRect();
    if (r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) { add("A6 click", el, "cannot be brought into view"); continue; }
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    const fine = top && (el === top || el.contains(top) || top.contains(el) || (el.labels && [...el.labels].some((l) => l === top || l.contains(top))) || top.closest("label") === el.closest("label"));
    if (!fine) add("A6 click", el, `covered by ${top ? describe(top) : "nothing"}`);
  }
  window.scrollTo(0, 0);

  // A7 fit
  const doc = document.documentElement;
  if (innerWidth > 900 && doc.scrollHeight > innerHeight + 2) add("A7 fit", doc, `the page scrolls (${doc.scrollHeight}px in ${innerHeight}px), it must fit the window`);
  if (doc.scrollWidth > innerWidth + 2) add("A7 fit", doc, `the page is ${doc.scrollWidth}px wide in a ${innerWidth}px window`);

  return { checked: { controls: controls.length, textBlocks: seenText.size, window: `${innerWidth}x${innerHeight}` }, violations };
})();
