/* Clip Editor -- a plain-text box that can show some lines bigger.

   A textarea shows all its text at one size, so 2 · Script's doc is a
   contenteditable div that acts like one for script.js: `value`,
   `selectionStart` / `selectionEnd`, `setSelectionRange`, `setRangeText`,
   `focus()`, an "input" event after every change, plus `insert(text)` (typed
   in at the cursor, like execCommand on a textarea). The text is the truth:
   each edit is made to it (from `beforeinput`, where the browser says what a
   key would change) and the div is drawn again from it, by its owner calling
   `drawHtml` with the text wrapped in spans (marks, links, highlights,
   headers) on that "input", with the cursor put back. Copy, cut and paste
   are plain text. The browser's own undo can't follow a redraw, so it keeps
   its own (Ctrl+Z, Ctrl+Shift+Z / Ctrl+Y), which can also take back what the
   owner keeps beside the text (`save` / `restore`, and `checkpoint()` before
   a change of its own); `group(fn)` makes several edits one step. Ctrl+B and
   Ctrl+I go to the owner's `format("bold" | "italic")`, if it has one. */

const richEsc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

function makeRichDoc(el, hooks = {}) {
  let text = "";
  let sel = [0, 0, "forward"];    // [start, end, direction]
  let drawn = false;              // the owner drew on the last "input"
  let pendingSel = false;         // sel was set by an edit: put it on the page, don't read it back
  let composing = false;          // an IME is typing into the page itself
  const undos = [];
  const redos = [];
  let lastKind = null;
  let lastAt = 0;
  let grouped = false;            // inside group(): one undo step for all of it
  const clamp = (n) => Math.max(0, Math.min(text.length, n | 0));

  el.isRich = true;
  el.contentEditable = "true";

  /* ---- text offsets <-> places on the page. The page's text nodes, in
     order, are the text exactly (the <br> after it has none). ---- */
  function offsetOf(node, off) {
    if (!node || !el.contains(node)) return null;
    const r = document.createRange();
    r.setStart(el, 0);
    try { r.setEnd(node, off); } catch { return null; }
    return r.toString().length;
  }

  function placeAt(off) {
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (w.nextNode()) nodes.push(w.currentNode);
    let pos = 0;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      const len = n.data.length;
      if (off < pos + len) return [n, off - pos];
      if (off === pos + len) {
        // Between two pieces: the end of this one mid-line, the next one at a
        // line's start (so the cursor is that line's size).
        if (!nodes[i + 1] || text[off - 1] !== "\n") return [n, len];
        return [nodes[i + 1], 0];
      }
      pos += len;
    }
    return [el, 0];
  }

  const focused = () => document.activeElement === el;

  function readSel() {
    if (!focused()) return false;
    const s = window.getSelection();
    if (!s.rangeCount || !el.contains(s.anchorNode) || !el.contains(s.focusNode)) return false;
    const a = offsetOf(s.anchorNode, s.anchorOffset);
    const f = offsetOf(s.focusNode, s.focusOffset);
    if (a == null || f == null) return false;
    sel = a <= f ? [a, f, "forward"] : [f, a, "backward"];
    return true;
  }

  function applySel() {
    const [an, ao] = placeAt(sel[0]);
    const [bn, bo] = placeAt(sel[1]);
    const s = window.getSelection();
    if (sel[2] === "backward") s.setBaseAndExtent(bn, bo, an, ao);
    else s.setBaseAndExtent(an, ao, bn, bo);
  }

  // Keep the cursor in view after an edit (the page won't for a cursor set from code).
  function revealCaret() {
    const s = window.getSelection();
    if (!s.rangeCount) return;
    const r = s.getRangeAt(0).cloneRange();
    r.collapse(sel[2] === "backward");
    let box = r.getBoundingClientRect();
    if (!box.height) {
      const n = r.startContainer.nodeType === 3 ? r.startContainer.parentElement : r.startContainer;
      box = (n.getClientRects()[0]) || box;
    }
    const view = el.getBoundingClientRect();
    const pad = 12;
    if (box.bottom > view.bottom - pad) el.scrollTop += box.bottom - view.bottom + pad;
    else if (box.top < view.top + pad) el.scrollTop -= view.top + pad - box.top;
  }

  /* ---- drawing ---- */
  el.drawHtml = (html) => {
    drawn = true;
    if (composing) return;               // an IME is mid-word: after it
    const mine = focused();
    if (mine && !pendingSel) readSel();  // a click or arrow key since the last edit
    const top = el.scrollTop;
    el.innerHTML = html + "<br>";        // the <br>: a last empty line still shows
    el.classList.toggle("is-empty", !text);
    el.scrollTop = top;
    if (mine) {
      applySel();
      if (pendingSel) revealCaret();
    }
    pendingSel = false;
  };

  function changed() {
    drawn = false;
    pendingSel = true;
    el.dispatchEvent(new Event("input"));   // the owner moves its highlights, saves, draws
    if (!drawn) el.drawHtml(richEsc(text));
  }

  /* ---- undo ---- */
  const state = () => ({ text, sel: [...sel], extra: hooks.save ? hooks.save() : null });

  function remember(kind) {
    if (grouped) return;
    const now = Date.now();
    // Typing (or deleting) letter after letter is one step until a pause.
    const run = /^(insertText|deleteContent)/.test(kind) && kind === lastKind && now - lastAt < 1000;
    if (!run) {
      undos.push(state());
      if (undos.length > 500) undos.shift();
    }
    lastKind = kind;
    lastAt = now;
    redos.length = 0;
  }

  function restore(st) {
    text = st.text;
    sel = [...st.sel];
    lastKind = null;
    if (hooks.restore) hooks.restore(st.extra, text);
    changed();
  }

  el.undo = () => {
    if (!undos.length) return;
    redos.push(state());
    restore(undos.pop());
  };
  el.redo = () => {
    if (!redos.length) return;
    undos.push(state());
    restore(redos.pop());
  };
  // The owner is about to change what it keeps beside the text: one undo step.
  el.checkpoint = () => remember("owner");
  el.group = (fn) => {
    remember("group");
    grouped = true;
    try { fn(); } finally { grouped = false; lastKind = null; }
  };

  /* ---- editing ----
     The owner's `guard(a, b, ins, text)` sees each edit typed, pasted, cut or
     dropped (not its own, "program"): [a, b, ins] makes that edit instead, a
     number leaves the text as it is with the cursor there, null just leaves it. */
  function edit(a, b, ins, kind) {
    a = clamp(a);
    b = clamp(b);
    if (a > b) [a, b] = [b, a];
    ins = ins.replace(/\r\n?/g, "\n");
    if (a === b && !ins) return;
    if (hooks.guard && kind !== "program") {
      const g = hooks.guard(a, b, ins, text);
      if (g == null || typeof g === "number") {
        if (typeof g === "number") {
          sel = [clamp(g), clamp(g), "forward"];
          applySel();
        }
        return;
      }
      [a, b, ins] = g;
    }
    remember(kind);
    text = text.slice(0, a) + ins + text.slice(b);
    sel = [a + ins.length, a + ins.length, "forward"];
    changed();
  }

  el.insert = (s) => {
    readSel();
    edit(sel[0], sel[1], s, "program");
  };

  el.addEventListener("beforeinput", (ev) => {
    const t = ev.inputType;
    if (t === "insertCompositionText") return;   // the page's own, read back after
    ev.preventDefault();
    if (t === "historyUndo") return el.undo();
    if (t === "historyRedo") return el.redo();
    let a = null;
    let b = null;
    const r = ev.getTargetRanges ? ev.getTargetRanges()[0] : null;
    if (r) {
      a = offsetOf(r.startContainer, r.startOffset);
      b = offsetOf(r.endContainer, r.endOffset);
    }
    if (a == null || b == null) {
      readSel();
      [a, b] = sel;
    }
    if (t.startsWith("delete")) {
      if (a === b) {
        if (/Backward/.test(t)) a -= 1;
        else b += 1;
      }
      edit(a, b, "", t);
    } else if (t === "insertLineBreak" || t === "insertParagraph") {
      edit(a, b, "\n", t);
    } else if (/^insert(Text|ReplacementText|FromYank|FromDrop|FromPaste)$/.test(t)) {
      edit(a, b, ev.data ?? (ev.dataTransfer ? ev.dataTransfer.getData("text/plain") : ""), t);
    }
    // anything else (bold, italic, lists...): the text stays plain
  });

  // An IME typed into the page itself: take what's there now.
  function resync() {
    const now = el.textContent.replace(/ /g, " ");
    readSel();
    if (now === text) return;
    remember("compose");
    text = now;
    changed();
  }
  el.addEventListener("compositionstart", () => { composing = true; });
  el.addEventListener("compositionend", () => {
    composing = false;
    resync();
  });
  // The page's own "input" (only an IME gets past beforeinput): read back, and
  // the owner hears it once, from changed().
  el.addEventListener("input", (ev) => {
    if (!ev.isTrusted) return;
    ev.stopImmediatePropagation();
    if (!ev.isComposing && !composing) resync();
  });

  function copyOut(ev) {
    readSel();
    if (sel[0] === sel[1]) return false;
    ev.preventDefault();
    ev.clipboardData.setData("text/plain", text.slice(sel[0], sel[1]));
    return true;
  }
  el.addEventListener("copy", copyOut);
  el.addEventListener("cut", (ev) => {
    if (copyOut(ev)) edit(sel[0], sel[1], "", "deleteByCut");
  });
  el.addEventListener("paste", (ev) => {
    ev.preventDefault();
    readSel();
    edit(sel[0], sel[1], ev.clipboardData.getData("text/plain"), "insertFromPaste");
  });
  // Dragging text around inside isn't done here (cut and paste is); text
  // dropped in from elsewhere goes where it's dropped.
  el.addEventListener("dragstart", (ev) => ev.preventDefault());
  el.addEventListener("drop", (ev) => {
    ev.preventDefault();
    const s = ev.dataTransfer.getData("text/plain");
    const at = document.caretRangeFromPoint ? document.caretRangeFromPoint(ev.clientX, ev.clientY) : null;
    const off = at ? offsetOf(at.startContainer, at.startOffset) : null;
    if (!s || off == null) return;
    el.focus();
    edit(off, off, s, "insertFromDrop");
  });

  el.addEventListener("keydown", (ev) => {
    if (!(ev.ctrlKey || ev.metaKey) || ev.altKey) return;
    const k = ev.key.toLowerCase();
    if (k === "z" && !ev.shiftKey) { ev.preventDefault(); el.undo(); }
    else if ((k === "z" && ev.shiftKey) || k === "y") { ev.preventDefault(); el.redo(); }
    else if ((k === "b" || k === "i") && !ev.shiftKey) {
      ev.preventDefault();                 // never the page's own bold: the owner's, in the text
      if (hooks.format) hooks.format(k === "b" ? "bold" : "italic");
    } else if (k === "u") ev.preventDefault();
  });

  // Where the cursor was, for when the box isn't focused (a textarea remembers).
  document.addEventListener("selectionchange", () => {
    if (!pendingSel) readSel();
  });

  /* ---- the textarea's API ---- */
  Object.defineProperties(el, {
    value: {
      get: () => text,
      set: (v) => {
        text = String(v ?? "").replace(/\r\n?/g, "\n");
        sel = [clamp(sel[0]), clamp(sel[1]), sel[2]];
        undos.length = 0;
        redos.length = 0;
        lastKind = null;
        pendingSel = focused();
        el.drawHtml(richEsc(text));
      },
    },
    // Asked mid-edit (the owner's "input", before it draws), the page's cursor
    // is still where it was before the edit: answer from sel, like a textarea.
    // Reading it back then put the cursor behind each letter, typing backwards.
    selectionStart: { get: () => { if (!pendingSel) readSel(); return sel[0]; } },
    selectionEnd: { get: () => { if (!pendingSel) readSel(); return sel[1]; } },
  });

  el.setSelectionRange = (a, b, dir = "forward") => {
    a = clamp(a);
    b = clamp(b ?? a);
    sel = a <= b ? [a, b, dir] : [b, a, dir];
    if (focused()) applySel();
  };

  el.setRangeText = (s, a = sel[0], b = sel[1]) => edit(a, b, s, "program");

  const nativeFocus = HTMLElement.prototype.focus;
  // Focused from code (a marker's +, a drop), the page puts the cursor at the
  // very start and scrolls up to it: stay where the box was scrolled to.
  el.focus = (opts) => {
    if (!focused()) {
      const top = el.scrollTop;
      nativeFocus.call(el, { preventScroll: true, ...opts });
      el.scrollTop = top;
    }
    applySel();
  };

  el.drawHtml("");
  return el;
}
