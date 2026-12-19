/**
 * adapters/tools/browser/page-scripts.ts
 *
 * The only scripts the browser tools ever run in a page (T-046 D9). They are fixed text — the model chooses an
 * element number and a direction, never script source (T-046 spec "decided" list: no arbitrary scripts) — and they run in
 * an isolated world (`Page.createIsolatedWorld`): the page's own scripts share the DOM but not this world's
 * globals, so a page cannot read or swap the element list the numbers point into.
 *
 * - `READ_SCRIPT` lists the visible text and the elements one can click or type into, numbered in document
 *   order, and keeps those elements in the world (`__spongeElements`) for the next click or type. For each element
 *   it also reports what the page itself declared about its state (T-1861): the "on" values of the standard state
 *   attributes (`aria-selected`, `aria-pressed`, `aria-checked`, `aria-expanded`, `aria-current`), a checkbox or
 *   radio's current `checked` value (the property — the attribute is only the initial value), `:disabled`, and the
 *   `title` text when it differs from the label. A page that marks the open tab only with a class name or a
 *   `title` (measured on a cinema booking site) is passed on as that title, word for word — class names are never
 *   read, because their meaning differs per site and a guessed "selected" would be a silent lie. "Off" values are
 *   left out: nothing listed means the page declared nothing. A switch is the one exception (T-2021): on or off is all it
 *   says, so a declared "off" is listed too. These readers live in this script only: the describe script reads just
 *   what a press would flip (T-2026), in its own words. With `replaceList: false` it reads without
 *   touching the element list (T-1864): `browser_click` reads the page right before pressing to compare with the read
 *   after, and the numbers the press itself uses must stay those of the last read. It also reports the HTTP status the
 *   document came with (T-2007), from the document's own navigation entry: never another frame's or an image's, and right
 *   after a redirect, from the cache and through a service worker (measured, Chrome 158). The page cannot change what
 *   this world reads there. `textLength` is the whole text's length, so a cut read still tells a long page from a short one.
 *   Choice boxes, radios and switches a site draws itself (`role` combobox, radio, switch) are listed like buttons (T-2021).
 *   Such a control often comes with the native field it stands for, so `single` leaves one number for the two: the one
 *   that can be seen and pressed. A radio, checkbox or switch whose own field is transparent but takes the press itself, over
 *   a drawing, is listed too (T-2026, `CLEAR_HELPERS`); a transparent link, button or text field is not.
 * - `TARGET_SCRIPT` finds element N, scrolls it into view and returns the point to press. The scroll is `instant`: on a
 *   page with `scroll-behavior: smooth` it would still be on its way when the point is measured (T-2005). For typing it refuses
 *   password and file fields (a password never passes through the agent; no uploads) and focuses and selects
 *   the field so the typed text replaces its content. For a press it returns only a point whose topmost element is N
 *   or inside N (T-1875): a press lands on whatever is on top, so a popup or overlay over N would get the press — and
 *   in the logged-in window the element the user approved would not be the one pressed (spec PM-29). It tries the
 *   centre of N's box, then the centre of each of N's line boxes (`getClientRects` — a link wrapped over two lines
 *   has its box centre between the lines, on the paragraph; measured on a wiki article), and the point it returns is
 *   the point it checked. When no point hits N it refuses with `covered`, naming the element on top by tag, role and
 *   label — not the read result's kind, which calls any unlisted backdrop "clickable". When every point is outside
 *   the window (`elementFromPoint` gives null) N is not visible. Typing presses no point and is not checked.
 *   A frame (`FRAME_TAGS`) is never part of N, nor N itself, at any point (T-1989, spec PM-29): it shows another page and
 *   a press there lands in that page. When only frames inside N are on top it refuses with `frame`. `object` and `embed`
 *   always count, since whether they show a page or a picture cannot be told across origins. A frame inside shadow DOM is
 *   not visible here (`elementFromPoint` answers with the host) — the tool asks Chrome about the point right before the
 *   press. With `at` it judges that one point by the same rule, without scrolling or moving to another point (T-1994): the
 *   tool asks again after the mouse has arrived, when the page may have put something else there.
 *   For a label standing for its field (T-2032) a link, button or other label inside it is not the label either, and a label that no
 *   longer drives the field it did when it was numbered is `rewired`; the describe script says so too.
 *   After focusing for typing it looks at where the focus ended up (`focusTaken`), since keys go to the focus.
 * - `FOCUS_SCRIPT` asks the same about the focus right before keys are sent, when the page may have moved it (T-1989),
 *   and for the logged-in window reports which element holds it (T-2003).
 *   Asked with `frame` it says whether the focus is in that frame, with `pressed` which field took it after a press on an
 *   element that only looks like a field, and with `receiver` the same inside a frame the focus went into (T-1983).
 * - What an element was when its number was given out (T-2033, `GIVEN_HELPERS`): a read reports it for each listed
 *   element (`given`), and the describe and target scripts, asked with `given`, report what the element is now — before anything else, and also
 *   with a refusal. The tool compares the two (`core/browser/given-element.ts`); the model never sees them.
 * - Every script works on one document. A frame's document has its own world and element list (T-1983); `page-frames.ts`
 *   joins them. `PLACE_SCRIPT` says where a document is, `OWNER_SCRIPT` keeps the element that shows a frame
 *   (`__spongeFrames`), `OTHER_FRAMES_SCRIPT` names the hosts of frames on screen that were not kept (only the host: an
 *   address can carry a token), `FRAME_STEP_SCRIPT` carries a point out of a frame and checks that the frame is on top
 *   there, and `INSIDE_SCRIPT` tells whether the node Chrome found at a point is element N or inside it.
 * - `DESCRIBE_SCRIPT` describes element N without touching it (tag, role, input type, address, label), for the
 *   logged-in window's action check (T-1471, spec PM-29 — decided by element kind).
 * - `SCROLL_SCRIPT` scrolls by one screen inside the page — measured: a minimized window ignores wheel events. The scroll is
 *   `instant`, so the position it answers with is where the page stands (T-2010). On a page that does not scroll itself it
 *   says when the part in the middle of the window does (`inner`): "0 of 0" alone reads as having seen everything.
 * - `SCREEN_SCRIPT` measures the screen for a walk of several screenshots (T-1979), moving the window first when told
 *   where to: what is behind fixed bars, and which images in view are still loading. It never waits — the tool does.
 * - `IMAGES_SCRIPT` numbers the page's large images and brings a part of one into view for a capture (T-1987). It keeps
 *   the image elements in a world of their own (`__spongeImages`), so a page read does not change the numbers.
 * - `SHEET_SCRIPT` lays small pictures out on a sheet. It runs in the fleet's blank tab, never in a page.
 * - `WATCH_SCRIPT` and `SETTLE_PROBE_SCRIPT` count page changes around a press, so `browser_click` can wait until the
 *   page goes quiet instead of a fixed time (T-1867), and tell whether the press reached the page and changed the
 *   pressed element (T-1980).
 *
 * Written as plain JavaScript text rather than TypeScript functions turned into strings: a compiler's helpers
 * must not leak into what the page runs. Each script is a function expression called with one JSON argument.
 * A password field's value is never read — labels come from attributes and text, a value only for buttons.
 */

/** How many nodes of the box around an element are looked through (T-2033). */
const NEAR_NODES = 300;

/** What keeps a label around it from being the one pressed (T-2032): the press would also be that element's. */
const LABEL_AROUND = 'a[href], button, summary, [role="button"], [role="link"], [role="tab"], [role="menuitem"]';
/** What inside a label takes a press for itself (T-2032): the browser then leaves the label's field alone, or something else happens too. */
const LABEL_INSIDE =
  'a[href], button, input, select, textarea, label, summary, details, audio, video, embed, object, iframe, [contenteditable], [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="option"], [role="combobox"], [role="radio"], [role="switch"], [onclick]';

/**
 * The helpers the read and describe scripts share, as script text: the element's label (attributes and text, a value
 * only for buttons — never a field's content) and the kind the read result lists. They use `FIELD_HELPERS`.
 *
 * `roleControl` is a combobox, radio or switch that is not a native field (T-2021). Its inner text is the value chosen now
 * or the word "on", and its name mostly stands elsewhere, so its label is "name: text". Each part is cut on its own: a long
 * name must not push out the text the action check reads. Only these roles take a name from `aria-labelledby` or the
 * `<label>` around them — a nameless icon button must stay one that is always asked about (spec PM-29). What `outsideName`
 * returns also goes into the description's `content`, so a name rewritten after the user's yes is noticed.
 *
 * A label that stands for the radio or checkbox it drives (T-2032, `standIn` in the read script) is kept in `stands` with that
 * field: kind, state and name are the field's. The name joins the field's own name, its other labels and this label's text
 * where they differ — a page may write one thing on the label and drive another, and the user must see both. `drives`
 * asks the browser which field a press on the label goes to; `ownPress` finds what inside the label keeps the press for itself,
 * and `pointsOf` gives places to press: the middle, then the middle of each piece of text and drawing that is not inside such a thing.
 */
const ELEMENT_HELPERS = `
  var stands = globalThis.__spongeStands || new Map();
  function standFor(el) { return stands.get(el) || null; }
  function drives(label, field) {
    var type = typeOf(field);
    return label.control === field && (type === 'checkbox' || type === 'radio') && !(label.parentElement && label.parentElement.closest('${LABEL_AROUND}'));
  }
  function ownPress(at, label, field) {
    for (; at && at !== label; at = at.parentElement) {
      if (at === field) return null;
      if (at.matches('${LABEL_INSIDE}')) return at;
    }
    return null;
  }
  function pointsOf(label, field) {
    var out = [], left = 30;
    function add(boxes) {
      for (var i = 0; i < boxes.length; i++) if (boxes[i].width >= 1 && boxes[i].height >= 1) out.push([boxes[i].left + boxes[i].width / 2, boxes[i].top + boxes[i].height / 2]);
    }
    function walk(node) {
      for (var at = node.firstChild; at && left > 0; at = at.nextSibling) {
        if (at.nodeType === 3 && String(at.nodeValue).trim() !== '') {
          left -= 1;
          var range = document.createRange();
          range.selectNodeContents(at);
          add(range.getClientRects());
        } else if (at.nodeType === 1 && at !== field && !at.matches('${LABEL_INSIDE}')) {
          left -= 1;
          add([at.getBoundingClientRect()]);
          walk(at);
        }
      }
    }
    add([label.getBoundingClientRect()]);
    add(label.getClientRects());
    walk(label);
    return out;
  }
  function shownText(at) { return at.querySelector('select, textarea, [contenteditable]') || typable(at) ? ownText(at) : at.innerText || ownText(at); }
  function standLabel(label, field) {
    var image = label.querySelector('img[alt]');
    var parts = [field.getAttribute('aria-label'), namedBy(field).map(shownText).join(' ')]
      .concat(Array.prototype.map.call(field.labels || [], function (at) { return at === label ? '' : shownText(at); }))
      .concat([shownText(label)]).map(clean).filter(function (part, i, all) { return part !== '' && all.indexOf(part) === i; });
    return parts.join(': ') || clean(label.getAttribute('aria-label') || label.getAttribute('title') || field.getAttribute('title') || (image && image.getAttribute('alt')));
  }
  function kindOf(el) {
    if (standFor(el)) return kindOf(standFor(el));
    var tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'input') return 'input:' + String(el.type || 'text').toLowerCase();
    if (tag === 'textarea' || tag === 'select' || tag === 'button' || tag === 'summary') return tag;
    if (el.isContentEditable) return 'editable';
    return el.getAttribute('role') || (writable(el) ? 'textbox' : 'clickable');
  }
  var cutLabel = false, labelMax = 100;
  function clean(s) {
    var text = String(s || '').replace(/\\s+/g, ' ').trim();
    if (text.length > labelMax) cutLabel = true;
    return text.slice(0, labelMax);
  }
  function roleControl(el) {
    if (['input', 'select', 'textarea'].indexOf(el.tagName.toLowerCase()) >= 0 || el.isContentEditable === true) return '';
    var role = el.getAttribute('role');
    return role === 'combobox' || role === 'radio' || role === 'switch' ? role : '';
  }
  function namedBy(el) {
    return String(el.getAttribute('aria-labelledby') || '').split(/\\s+/).map(function (id) { return id ? document.getElementById(id) : null; })
      .filter(function (at) { return !!at && !el.contains(at) && clean(ownText(at)) !== ''; });
  }
  function outsideName(el) {
    var named = namedBy(el);
    var around = named.length > 0 ? null : el.closest('label');
    return { from: around ? [around] : named, around: !!around, text: (around ? [around] : named).map(ownText).join(' ') };
  }
  function outsideLabel(outside) {
    return clean(outside.from.map(shownText).join(' '));
  }
  function labelOf(el) {
    if (standFor(el)) return standLabel(el, standFor(el));
    if (!roleControl(el)) return plainLabelOf(el);
    var outside = outsideName(el);
    var name = clean(el.getAttribute('aria-label')) || (outside.around ? '' : outsideLabel(outside));
    var shown = clean(String(el.innerText || '').replace(/[\\u200b\\u2060\\ufeff]/g, ''));
    if (name && shown && name !== shown) return name.replace(/\\s*:$/, '') + ': ' + shown;
    return name || shown || plainLabelOf(el) || outsideLabel(outside);
  }
  function plainLabelOf(el) {
    var buttonValue = el.tagName === 'INPUT' && ['submit', 'button', 'reset'].indexOf(String(el.type).toLowerCase()) >= 0 ? el.value : '';
    var labelText = el.labels && el.labels[0] ? el.labels[0].innerText : '';
    return clean(el.getAttribute('aria-label') || (el.tagName === 'INPUT' ? '' : el.innerText) || buttonValue || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt') || labelText);
  }
`;

/**
 * The helpers about the field one types into, as script text (T-2003). `fieldNameOf` is the field's name without what is
 * typed in it: `labelOf` reads the inner text of a textarea or an editable element first, so there typing changes the
 * label. `ownText` leaves out every field inside, whose text is the user's too — a `<label>` may wrap its field.
 *
 * `writable` is an element that looks like a field but takes no text itself (T-1983): some editors draw the text in plain
 * blocks and take the keys in a hidden frame. Only what the page declares counts — the role of a text field, or a text
 * cursor on a block of text with no such block inside, so a title and a body are two. Class names are never read.
 */
const FIELD_HELPERS = `
  function typeOf(el) { return el.tagName.toLowerCase() === 'input' ? String(el.type || 'text').toLowerCase() : ''; }
  function typable(el) {
    var tag = el.tagName.toLowerCase();
    return (tag === 'input' && ['checkbox', 'radio', 'submit', 'button', 'reset', 'image', 'range', 'color'].indexOf(typeOf(el)) < 0) || tag === 'textarea' || el.isContentEditable === true;
  }
  function ownText(node) {
    if (node.nodeType === 3) return node.nodeValue;
    if (node.nodeType !== 1 || node.tagName.toLowerCase() === 'select' || typable(node)) return '';
    return Array.prototype.map.call(node.childNodes, ownText).join('');
  }
  function textBlock(el) {
    if (['div', 'p', 'pre', 'section'].indexOf(el.tagName.toLowerCase()) < 0 || typeof getComputedStyle !== 'function') return false;
    var s = getComputedStyle(el);
    return s.cursor === 'text' && !/^(inline|contents|none)/.test(s.display);
  }
  function writable(el) {
    if (typable(el) || el.isContentEditable === true) return false;
    var role = String(el.getAttribute('role') || '').trim().toLowerCase();
    var declared = role === 'textbox' || role === 'searchbox';
    if (!declared && !textBlock(el)) return false;
    if (el.querySelector('input, textarea, select, [contenteditable=""], [contenteditable="true" i], [contenteditable="plaintext-only" i]')) return false;
    if (declared) return true;
    if (el.closest('a, button, label, summary, [role="button"], [role="link"], [role="textbox"], [role="searchbox"]')) return false;
    return !Array.prototype.some.call(el.querySelectorAll('div, p, pre, section'), textBlock);
  }
  function fieldNameOf(el) {
    return clean(el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt') || (el.labels && el.labels[0] ? ownText(el.labels[0]) : ''));
  }
`;

/**
 * What an element was when its number was given out, and what it is now (T-2033), as script text. The rule is
 * `core/browser/given-element.ts`; this only looks.
 *
 * `markOf` gives a node a number of its own, for as long as its document lives: the place in the list is not the node. `nameOf` is the label, and
 * for a field its name without what it holds; for an element not drawn yet (`content-visibility`, measured: a press scrolls it into view and
 * the name appears) the text it holds. `leadsTo` is the address of a link that leads to a page — not `#` or a script.
 *
 * Where several elements have one name ("Add" in every product), `boxesOf` finds for each the largest box that holds no other of them, and
 * keeps up to 12 words and addresses that stand in no other of those boxes (`near`): what tells this product from the next. Numbers are
 * left out of the words. The walk through a box is cut at `NEAR_NODES` nodes, so a box the size of the page costs no more than a card.
 */
const CONTENT_HELPERS = `
  function contentOf(el) {
    if (el.tagName === 'TEXTAREA') return undefined;
    var parts = ['aria-label', 'placeholder', 'title', 'alt'].map(function (name) { return el.getAttribute(name) || ''; });
    if (el.tagName === 'INPUT' && ['submit', 'button', 'reset'].indexOf(String(el.type).toLowerCase()) >= 0) parts.push(String(el.value));
    if (el.labels && el.labels[0]) parts.push(el.labels[0].textContent);
    if (roleControl(el)) parts.push(outsideName(el).text);
    if (standFor(el)) parts.push(standLabel(el, standFor(el)));
    Array.prototype.forEach.call(el.querySelectorAll('img[alt]'), function (image) { parts.push(image.getAttribute('alt')); });
    parts.push(el.textContent);
    var content = JSON.stringify(parts);
    return content.length > 20000 ? undefined : content;
  }
`;
const GIVEN_HELPERS = `
  function marks() { return globalThis.__spongeMarks || (globalThis.__spongeMarks = { next: 1, of: new WeakMap(), at: new Map() }); }
  function markOf(el) {
    var all = marks(), mark = all.of.get(el);
    if (mark) return mark;
    mark = all.next++;
    all.of.set(el, mark);
    all.at.set(mark, new WeakRef(el));
    return mark;
  }
  function nodeLeft(mark) {
    var kept = marks().at.get(mark), node = kept && kept.deref();
    return !node || !node.isConnected;
  }
  function fieldLike(el) { return !standFor(el) && (typable(el) || el.tagName.toLowerCase() === 'select' || (!roleControl(el) && writable(el))); }
  function nameOf(el, label) { return fieldLike(el) ? fieldNameOf(el) : label || clean(ownText(el)); }
  function leadsTo(el) {
    if (el.tagName.toLowerCase() !== 'a') return '';
    var written = String(el.getAttribute('href') || '').trim();
    return written === '' || written.charAt(0) === '#' || !/^https?:/i.test(String(el.href)) ? '' : String(el.href).split('#')[0].slice(0, 1000);
  }
  function thingsIn(box, el) {
    var out = [], seen = new Set(), left = ${NEAR_NODES};
    function add(thing) { if (!seen.has(thing)) { seen.add(thing); out.push(thing); } }
    function words(text) {
      String(text).split(/\\s+/).forEach(function (word) {
        var bare = word.replace(/[0-9]+([.,:\\/-][0-9]+)*/g, '').slice(0, 60);
        if (/[^\\s!-\\/:-@\\[-\`{-~]/.test(bare)) add(bare);
      });
    }
    function walk(node) {
      for (var at = node.firstChild; at && left > 0; at = at.nextSibling) {
        if (at === el) continue;
        left -= 1;
        if (at.nodeType === 3) words(at.nodeValue);
        if (at.nodeType !== 1 || /^(script|style|noscript|template|select)$/i.test(at.tagName) || typable(at)) continue;
        var to = leadsTo(at);
        if (to) add(to);
        if (at.tagName === 'IMG') words(at.getAttribute('alt') || '');
        walk(at);
      }
    }
    walk(box);
    return out;
  }
  function boxesOf(members) {
    var held = new Map();
    members.forEach(function (el) { for (var at = el; at; at = at.parentElement) held.set(at, (held.get(at) || 0) + 1); });
    var boxes = members.map(function (el) {
      var box = el, up = 0;
      while (box.parentElement && held.get(box.parentElement) === 1) { box = box.parentElement; up += 1; }
      return { up: up, things: up === 0 ? [] : thingsIn(box, el) };
    });
    var count = new Map();
    boxes.forEach(function (box) { box.things.forEach(function (thing) { count.set(thing, (count.get(thing) || 0) + 1); }); });
    return boxes.map(function (box) { return { up: box.up, near: box.things.filter(function (thing) { return count.get(thing) === 1; }).slice(0, 12) }; });
  }
  function factsOf(entries, elementOf) {
    var groups = new Map(), looks = new Map(), facts = [];
    entries.forEach(function (entry) {
      var el = elementOf(entry), name = nameOf(el, entry.label), to = leadsTo(el);
      var given = { n: entry.n, id: markOf(el) };
      if (name !== entry.label) given.name = name;
      if (to) given.to = to;
      facts.push(given);
      var group = entry.kind + ' ' + name.replace(/[0-9.,:\\s()]+/g, ''), look = entry.kind + ' ' + name;
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push({ el: el, given: given, look: to ? '' : look });
      if (!to) looks.set(look, (looks.get(look) || 0) + 1);
    });
    groups.forEach(function (group) {
      if (group.length < 2) return;
      var boxes = boxesOf(group.map(function (one) { return one.el; }));
      group.forEach(function (one, i) {
        if (boxes[i].near.length > 0) { one.given.near = boxes[i].near; one.given.up = boxes[i].up; }
        else if (one.look && looks.get(one.look) > 1) one.given.twin = true;
      });
    });
    return facts;
  }
  function nowOf(el, given) {
    var now = { id: markOf(el), gone: !given.id || nodeLeft(given.id), kind: kindOf(el), name: nameOf(el, labelOf(el)) };
    var to = leadsTo(el), content = contentOf(el);
    if (to) now.to = to;
    if (content !== undefined) now.content = content;
    if (given.near) {
      var box = el;
      for (var i = 0; i < given.up && box.parentElement; i++) box = box.parentElement;
      var things = new Set(thingsIn(box, el));
      now.kept = given.near.filter(function (thing) { return things.has(thing); }).length;
    }
    return now;
  }
`;

/** The elements that show another document in their box (T-1989) — tag names in lower case. */
export const FRAME_TAGS: readonly string[] = ["iframe", "frame", "object", "embed", "fencedframe"];

/**
 * `visible` is what a page read lists by. `inSight` is stricter (T-1983): a frame or a field of a few pixels, outside the
 * page's area or inside something transparent is there for the page's own use, and nobody sees it.
 */
const SHOWN_HELPERS = `
  function visible(el) {
    var r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    var s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0;
  }
  function inSight(el) {
    var r = el.getBoundingClientRect();
    if (r.width < 8 || r.height < 8 || !visible(el)) return false;
    var page = document.documentElement.getBoundingClientRect();
    if (r.right <= page.left || r.bottom <= page.top) return false;
    return !el.checkVisibility || el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  }
`;

/**
 * Where an element can be seen, as script text (T-2031). `clipOf` is the part of the window the boxes around an element leave
 * open, and whether one of them is fixed to the window, where scrolling the page moves nothing. Answers are kept per box: a
 * long list shares its boxes. `body` is such a box only when `html` has an overflow of its own — else its overflow is the window's.
 */
const CLIP_HELPERS = `
  var clips = new Map();
  function clipOf(el) {
    var around = getComputedStyle(el).position;
    if (around === 'fixed') return { left: -1e9, top: -1e9, right: 1e9, bottom: 1e9, pinned: true };
    return openIn(around === 'absolute' ? el.offsetParent : el.parentElement);
  }
  function openIn(box) {
    if (!box || box === document.documentElement || (box === document.body && getComputedStyle(document.documentElement).overflowY === 'visible')) return { left: -1e9, top: -1e9, right: 1e9, bottom: 1e9, pinned: false };
    var kept = clips.get(box);
    if (kept) return kept;
    var open = clipOf(box), s = getComputedStyle(box);
    if (s.overflowX !== 'visible' || s.overflowY !== 'visible') {
      var r = box.getBoundingClientRect();
      open = {
        left: s.overflowX === 'visible' ? open.left : Math.max(open.left, r.left), right: s.overflowX === 'visible' ? open.right : Math.min(open.right, r.right),
        top: s.overflowY === 'visible' ? open.top : Math.max(open.top, r.top), bottom: s.overflowY === 'visible' ? open.bottom : Math.min(open.bottom, r.bottom), pinned: open.pinned
      };
    }
    clips.set(box, open);
    return open;
  }
  function cutOff(r, open) {
    var x = r.left + r.width / 2, y = r.top + r.height / 2;
    return x < open.left || x >= open.right || y < open.top || y >= open.bottom;
  }
`;

/**
 * The frame checks, as script text (T-1989). `focusTaken` returns the element that took the focus when keys would not stay
 * on this page: a frame, also inside open shadow DOM, or an element that cannot hold the focus itself — the host of a
 * closed shadow DOM, whose inside no script can see. Any other field or button is an ordinary move of the focus. A host that
 * can hold the focus itself (N, or one with a `tabindex`) cannot be told apart and passes.
 */
const FRAME_HELPERS = `
  function isFrame(el) { return ${JSON.stringify(FRAME_TAGS)}.indexOf(el.tagName.toLowerCase()) >= 0; }
  function named(el) {
    var by = { tag: el.tagName.toLowerCase(), label: labelOf(el) };
    var role = el.getAttribute('role');
    if (role) by.role = String(role).toLowerCase();
    return by;
  }
  function focused() {
    var at = document.activeElement;
    while (at && at.shadowRoot && at.shadowRoot.activeElement) at = at.shadowRoot.activeElement;
    return at;
  }
  function focusTaken(el) {
    var at = focused();
    if (!at) return null;
    if (isFrame(at)) return at;
    if (at === el || at === document.body || at === document.documentElement) return null;
    return at.tabIndex >= 0 || at.isContentEditable || at.hasAttribute('tabindex') ? null : at;
  }
`;

/**
 * Transparent radios and checkboxes (T-2026). Component libraries lay the real field, at `opacity: 0`, over a drawing: the
 * field takes the press and nothing else does. A hostile page can lay one over other text just the same, and the two cannot
 * be told apart here, so every one is listed as `transparent` and the model knows why a picture shows no such field.
 *
 * `takesPress` lists only a field that gets a press at its centre — the same point and question as `TARGET_SCRIPT`. The browser
 * answers that only for a point in the window, and a read never scrolls. For a point outside the window, or scrolled out of an
 * inner box, `overlaid` goes by the paint order of what is drawn right around the field. Something from elsewhere on the page
 * may still lie over it; the check before the press finds that.
 */
const CLEAR_HELPERS = `
  function choice(el) { var type = typeOf(el); return type === 'checkbox' || type === 'radio'; }
  function seeThrough(el) {
    for (var at = el; at; at = at.parentElement) if (Number(getComputedStyle(at).opacity) === 0) return true;
    return false;
  }
  function holds(r, x, y) { return x >= r.left && x < r.right && y >= r.top && y < r.bottom; }
  function layer(el, top) {
    var z = -0.5;
    for (var at = el; at && at !== top; at = at.parentElement) {
      var s = getComputedStyle(at);
      var own = parseInt(s.zIndex, 10);
      if (!isNaN(own)) z = own;
      else if (Number(s.opacity) < 1 || (s.transform && s.transform !== 'none')) z = 0;
      else if (s.position && s.position !== 'static' && z === -0.5) z = 0;
    }
    return z;
  }
  function hitAt(el, x, y) {
    if (!holds(el.getBoundingClientRect(), x, y)) return false;
    var s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && s.pointerEvents !== 'none';
  }
  function overlaid(el, x, y, plain) {
    var home = el.closest('label') || el.parentElement;
    for (var at = el; at && at !== home; at = at.parentElement) {
      var own = layer(el, at.parentElement);
      if (own < (plain ? -0.5 : 0)) return true;
      for (var after = 0; after < 2; after++) {
        var by = at;
        for (var i = 0; i < 10; i++) {
          by = after ? by.nextElementSibling : by.previousElementSibling;
          if (!by) break;
          var parts = [by].concat(Array.prototype.slice.call(by.querySelectorAll('*'), 0, 20));
          if (parts.some(function (part) {
            if (!hitAt(part, x, y)) return false;
            var other = layer(part, at.parentElement);
            return after ? other >= own : other > own;
          })) return true;
        }
      }
    }
    return false;
  }
  function cutAt(el, x, y) {
    var scrolled = '';
    for (var p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
      var s = getComputedStyle(p), r = p.getBoundingClientRect();
      var flows = [(x < r.left || x >= r.right) && s.overflowX, (y < r.top || y >= r.bottom) && s.overflowY];
      for (var i = 0; i < 2; i++) {
        if (!flows[i] || flows[i] === 'visible') continue;
        if (flows[i] !== 'auto' && flows[i] !== 'scroll') return 'folded';
        scrolled = 'scrolled';
      }
    }
    return scrolled;
  }
  function takesPress(el) {
    if (!choice(el)) return false;
    var r = el.getBoundingClientRect(), s = getComputedStyle(el);
    if (r.width < 8 || r.height < 8 || s.visibility === 'hidden' || s.display === 'none' || s.pointerEvents === 'none') return false;
    if (el.matches(':disabled') || on(el, 'aria-disabled') === 'on') return false;
    var page = document.documentElement.getBoundingClientRect();
    if (r.right <= page.left || r.bottom <= page.top) return false;
    var x = r.left + r.width / 2, y = r.top + r.height / 2;
    var cut = cutAt(el, x, y);
    if (cut === 'folded') return false;
    if (cut === '' && x >= 0 && y >= 0 && x < window.innerWidth && y < window.innerHeight) return document.elementFromPoint(x, y) === el;
    return !overlaid(el, x, y);
  }
`;

/** How many elements that only look like a field one document lists (T-1983). */
const WRITABLES_LISTED = 20;

/**
 * `single` (T-2021) decides by what the page declares and by size, never by class names:
 * - A combobox around a field one can type into, or around a `select` in sight, is only its frame: the field keeps the number
 *   and is typed into as ever. So does a radio or checkbox in sight inside a role of its kind.
 * - A native field out of sight, in the control or right next to it, only carries the value for a form: it is left out. For
 *   a text field size alone is not enough — a search field may start 2 px wide — so the page must also have taken it out of
 *   use (`stillTyped`). Next to a control of another kind, or with none, it stays listed.
 *   It may be the only one that is `:disabled`, so for these controls `aria-disabled` counts as well.
 * - A transparent radio or checkbox (T-2026) is left out when a listed element in sight already stands for it: its `<label>`, a
 *   control or option around it, or a control of its kind right next to it. When it lies over that neighbour, only the field
 *   can be pressed, so the neighbour is left out instead. A clickable row or card around it does something else, and stays.
 *
 * `standIn` (T-2032): where a radio or checkbox cannot take a press itself (`pressable`) but a label that drives it can, that
 * label is listed in its place, as the field. Button-shaped choices are made so: the field is empty, clipped or takes no
 * press, and only the label shows. One field gets one number: a field that can be pressed keeps it and its labels are not listed, a copy
 * already listed keeps it, and a disabled field gives none. Which label drives which field is the browser's answer (`label.control`).
 *
 * `nearest` (T-2031) picks what is listed when there is more than `maxElements`: first what shows on the screen now, then what is
 * below or to the side, then what is above, the closest first. The order and the numbers stay those of the whole list. What an inner
 * box cuts off does not show. `rest` counts what was left out: above and below are brought by scrolling the page and reading
 * again, `stuck` is not — cut off by an inner box, fixed to the window, to the side, or one too many on this very screen. A frame does not know
 * what of it shows, so `view` tells it, and `stuck` that scrolling the page does not move it. Without `nearest` the cut is by
 * document order, so two reads around a press cut at the same place.
 *
 * `moved` names numbers given out before that now mean another element and are not listed in this read (T-2031):
 * the caller refuses them. Every number listed by a `nearest` read is remembered with its element; `told` adds those given out
 * after a press, by the list as it still is. The same text in a new node is another element.
 */
export const READ_SCRIPT = `(function (opts) {
  var SELECTOR = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="option"], [role="combobox"], [role="radio"], [role="switch"], [contenteditable=""], [contenteditable="true" i], [contenteditable="plaintext-only" i], [onclick]';
${SHOWN_HELPERS}${ELEMENT_HELPERS}${FIELD_HELPERS}${CLEAR_HELPERS}${CLIP_HELPERS}${CONTENT_HELPERS}${GIVEN_HELPERS}  function on(el, name) {
    var v = String(el.getAttribute(name) || '').trim().toLowerCase();
    return v === 'true' ? 'on' : v === 'mixed' ? 'mixed' : '';
  }
  function statesOf(listed) {
    var out = [], el = standFor(listed) || listed;
    if (on(el, 'aria-selected') === 'on') out.push('selected');
    var pressed = on(el, 'aria-pressed');
    if (pressed) out.push(pressed === 'on' ? 'pressed' : 'pressed-mixed');
    var type = el.tagName === 'INPUT' ? String(el.type || '').toLowerCase() : '';
    var off;
    if (type === 'checkbox' || type === 'radio') {
      if (el.checked === true) out.push('checked');
      off = el.checked === false;
    } else {
      var checked = on(el, 'aria-checked');
      if (checked) out.push(checked === 'on' ? 'checked' : 'checked-mixed');
      off = String(el.getAttribute('aria-checked') || '').trim().toLowerCase() === 'false';
    }
    if (off && el.getAttribute('role') === 'switch') out.push('unchecked');
    if (on(el, 'aria-expanded') === 'on') out.push('expanded');
    if (el.matches(':disabled') || (roleControl(el) && on(el, 'aria-disabled') === 'on')) out.push('disabled');
    if (el === listed && choice(el) && seeThrough(el)) out.push('transparent');
    return out;
  }
  function stillTyped(el) { return inSight(el) || !(el.getAttribute('aria-hidden') === 'true' || Number(el.getAttribute('tabindex')) < 0 || el.readOnly === true); }
  function nativeOf(role, el) {
    if (role === 'combobox') return el.tagName.toLowerCase() === 'select' || (typable(el) && !stillTyped(el));
    return typeOf(el) === (role === 'radio' ? 'radio' : 'checkbox');
  }
  function copyOf(el, at) {
    if (!at || ['input', 'select', 'textarea'].indexOf(at.tagName.toLowerCase()) >= 0) return false;
    var role = at.getAttribute('role');
    return typeOf(el) === 'radio' ? role === 'radio' : role === 'checkbox' || role === 'switch';
  }
  function clearOut(el, list) {
    function stands(at) { return !!at && list.indexOf(at) >= 0 && inSight(at); }
    var around = el.parentElement && el.parentElement.closest('[role="checkbox"], [role="radio"], [role="switch"], [role="option"], [role^="menuitem"]');
    if (stands(el.closest('label')) || Array.prototype.some.call(el.labels || [], stands)) return [el];
    if (stands(around) && (copyOf(el, around) || /^(option|menuitem)/.test(around.getAttribute('role')))) return [el];
    var copies = [el.previousElementSibling, el.nextElementSibling].filter(function (at) { return copyOf(el, at) && stands(at); });
    var under = copies.filter(function (at) {
      var r = at.getBoundingClientRect();
      return holds(el.getBoundingClientRect(), r.left + r.width / 2, r.top + r.height / 2);
    });
    return under.length > 0 ? under : copies.length > 0 ? [el] : [];
  }
  function single(list) {
    var out = [];
    var clear = list.filter(function (el) { return choice(el) && !visible(el); });
    clear.forEach(function (el) { out = out.concat(clearOut(el, list)); });
    list.forEach(function (el) {
      var role = roleControl(el);
      if (!role) return;
      var within = list.filter(function (other) { return other !== el && el.contains(other); });
      if (within.some(function (other) { return nativeOf(role, other) ? inSight(other) : role === 'combobox' && (typable(other) || writable(other)); })) { out.push(el); return; }
      if (!inSight(el)) return;
      within.concat([el.previousElementSibling, el.nextElementSibling]).forEach(function (other) {
        if (other && nativeOf(role, other) && !inSight(other) && clear.indexOf(other) < 0) out.push(other);
      });
    });
    return out.length === 0 ? list : list.filter(function (el) { return out.indexOf(el) < 0; });
  }
  function clippedAway(s) {
    var sides = /^rect\\(([^)]*)\\)/.exec(String(s.clip || ''));
    if (sides && (s.position === 'absolute' || s.position === 'fixed')) {
      var at = sides[1].split(/[\\s,]+/).map(parseFloat);
      if (at[2] - at[0] <= 1 || at[1] - at[3] <= 1) return true;
    }
    var inset = /^inset\\((\\d+)/.exec(String(s.clipPath || ''));
    return !!inset && /^inset\\([\\d.]+%/.test(s.clipPath) && Number(inset[1]) >= 50;
  }
  function inWindow(x, y) { return x >= 0 && y >= 0 && x < window.innerWidth && y < window.innerHeight; }
  function pressable(field, labels) {
    var r = field.getBoundingClientRect(), s = getComputedStyle(field), page = document.documentElement.getBoundingClientRect();
    if (s.pointerEvents === 'none' || clippedAway(s) || r.right <= page.left || r.bottom <= page.top) return false;
    var x = r.left + r.width / 2, y = r.top + r.height / 2, cut = cutAt(field, x, y);
    if (cut === 'folded') return false;
    if (cut !== '' || !inWindow(x, y)) return !overlaid(field, x, y, !seeThrough(field));
    var top = document.elementFromPoint(x, y);
    return top === field || !labels.some(function (label) { return !!top && label.contains(top); });
  }
  function takesLabelPress(label, field) {
    if (!inSight(label) || !drives(label, field) || getComputedStyle(label).pointerEvents === 'none') return false;
    var inside = Array.prototype.filter.call(label.querySelectorAll('${LABEL_INSIDE}'), function (at) { return at !== field; });
    return pointsOf(label, field).some(function (point) {
      var x = point[0], y = point[1], cut = cutAt(label, x, y);
      if (cut === 'folded') return false;
      if (cut !== '' || !inWindow(x, y)) return !inside.some(function (at) { return holds(at.getBoundingClientRect(), x, y); });
      var top = document.elementFromPoint(x, y);
      return !!top && label.contains(top) && !ownPress(top, label, field);
    });
  }
  function standIn(list) {
    var kept = new Set(list);
    stands = new Map();
    Array.prototype.forEach.call(document.querySelectorAll('input[type="checkbox" i], input[type="radio" i]'), function (field) {
      var labels = Array.prototype.filter.call(field.labels || [], function (label) { return label.control === field; });
      if (labels.length === 0) return;
      if (kept.has(field) && pressable(field, labels)) { labels.forEach(function (label) { kept.delete(label); }); return; }
      if (field.matches(':disabled') || on(field, 'aria-disabled') === 'on') return;
      var around = field.parentElement && field.parentElement.closest('[role="checkbox"], [role="radio"], [role="switch"], [role="option"], [role^="menuitem"]');
      var copies = labels.reduce(function (all, label) {
        return all.concat(label, Array.prototype.slice.call(label.querySelectorAll('[role="checkbox"], [role="radio"], [role="switch"]')));
      }, [field.previousElementSibling, field.nextElementSibling, around]);
      if (copies.some(function (at) { return !!at && kept.has(at) && (copyOf(field, at) || (at === around && /^(option|menuitem)/.test(at.getAttribute('role')))) && inSight(at); })) return;
      var label = labels.find(function (one) { return takesLabelPress(one, field); });
      if (!label) return;
      labels.forEach(function (one) { kept.delete(one); });
      kept.delete(field);
      kept.add(label);
      stands.set(label, field);
    });
    if (stands.size === 0) return list.length === kept.size ? list : list.filter(function (el) { return kept.has(el); });
    return Array.prototype.filter.call(document.querySelectorAll('label, ' + EVERY), function (el) { return kept.has(el); });
  }
  function nearest(all) {
    var view = opts.view || { top: 0, bottom: window.innerHeight };
    var page = document.documentElement.scrollHeight;
    var looks = all.map(function (el, i) {
      var r = el.getBoundingClientRect(), open = clipOf(el);
      var cut = cutOff(r, open) || (!!opts.view && cutOff(r, { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight }));
      var over = r.bottom <= view.top, under = r.top >= view.bottom;
      var side = r.right <= 0 ? -r.right + 1 : r.left >= window.innerWidth ? r.left - window.innerWidth + 1 : 0;
      var shows = !cut && !over && !under && side === 0;
      var off = r.bottom + window.scrollY <= 0 || r.top + window.scrollY >= page;
      return { i: i, group: shows ? 0 : over ? 2 : 1, far: Math.max(side, over ? view.top - r.bottom : under ? r.top - view.bottom : 0), stuck: shows || cut || open.pinned || side > 0 || off || opts.stuck === true };
    });
    looks.sort(function (a, b) { return a.group - b.group || a.far - b.far || a.i - b.i; });
    var rest = { above: 0, below: 0, stuck: 0 };
    looks.slice(opts.maxElements).forEach(function (one) { rest[one.stuck ? 'stuck' : one.group === 2 ? 'above' : 'below'] += 1; });
    return { listed: looks.slice(0, opts.maxElements).map(function (one) { return one.i; }).sort(function (a, b) { return a - b; }), rest: rest };
  }
  var writables = 0;
  var EVERY = SELECTOR + ', div, p, pre, section, [role="textbox"], [role="searchbox"]';
  var all = Array.prototype.filter.call(document.querySelectorAll(EVERY), function (el) {
    if (el.matches(SELECTOR)) return visible(el) || takesPress(el);
    if (writables >= ${WRITABLES_LISTED} || !writable(el) || !visible(el)) return false;
    writables += 1;
    return true;
  });
  all = standIn(single(all));
  var given = globalThis.__spongeTold || new Map();
  if (opts.replaceList) {
    (opts.told || []).forEach(function (n) { given.set(n, (globalThis.__spongeElements || [])[n - 1]); });
    globalThis.__spongeTold = given;
    globalThis.__spongeElements = all;
    globalThis.__spongeStands = stands;
  }
  var picked = opts.nearest && all.length > opts.maxElements ? nearest(all) : null;
  var elements = (picked ? picked.listed : all.slice(0, opts.maxElements).map(function (el, i) { return i; })).map(function (i) {
    var el = all[i], label = labelOf(el);
    var entry = { n: i + 1, kind: kindOf(el), label: label };
    if (el.tagName === 'A' && el.href) entry.href = String(el.href).split('#')[0].slice(0, 300);
    var states = statesOf(el);
    if (states.length > 0) entry.states = states;
    var current = clean(el.getAttribute('aria-current'));
    if (current && current.toLowerCase() !== 'false') entry.current = current;
    var title = clean(el.getAttribute('title'));
    if (title && title !== label) entry.title = title;
    return entry;
  });
  var text = document.body ? document.body.innerText : '';
  var page = { title: document.title || '', url: location.href, text: text.slice(0, opts.maxChars + 1), textLength: text.trim().length, elements: elements, more: Math.max(0, all.length - elements.length) };
  if (picked) page.rest = picked.rest;
  page.given = factsOf(elements, function (entry) { return all[entry.n - 1]; });
  if (opts.nearest && opts.replaceList) {
    elements.forEach(function (one) { given.set(one.n, all[one.n - 1]); });
    var moved = [];
    given.forEach(function (el, n) { if (n <= all.length && all[n - 1] !== el) moved.push(n); });
    if (moved.length > 0) page.moved = moved;
  }
  var navigation = typeof performance === 'undefined' ? undefined : performance.getEntriesByType('navigation')[0];
  if (navigation && navigation.responseStatus > 0) page.status = navigation.responseStatus;
  if (globalThis.origin !== undefined) page.origin = String(globalThis.origin);
  var frames = Array.prototype.filter.call(document.querySelectorAll(${JSON.stringify(FRAME_TAGS.join(", "))}), inSight).length;
  if (frames > 0) page.frames = frames;
  return page;
})`;

export const TARGET_SCRIPT = `(function (opts) {
${ELEMENT_HELPERS}${FIELD_HELPERS}${FRAME_HELPERS}${CONTENT_HELPERS}${GIVEN_HELPERS}
  var list = globalThis.__spongeElements;
  if (!list) return { ok: false, reason: 'missing' };
  var el = list[opts.n - 1];
  if (!el || !el.isConnected) return { ok: false, reason: 'missing' };
  var now = opts.given ? nowOf(el, opts.given) : undefined;
  var out = look();
  if (now) out.now = now;
  return out;
  function look() {
    var field = standFor(el);
    if (field && !drives(el, field)) return { ok: false, reason: 'rewired' };
    var acts = field || el;
    var tag = acts.tagName.toLowerCase();
    var type = tag === 'input' ? String(acts.type || 'text').toLowerCase() : '';
    if (type === 'password' || type === 'file') return { ok: false, reason: 'secret' };
    if (opts.typing) {
      if (field || (!typable(el) && !writable(el))) return { ok: false, reason: 'not-typable' };
    }
    var press = opts.typing && !typable(el);
    if (!opts.at) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    var r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return { ok: false, reason: 'hidden' };
    var kind = tag + (type ? ':' + type : '');
    if (opts.typing && !press) {
      el.focus();
      if (typeof el.select === 'function') { el.select(); }
      else { var range = document.createRange(); range.selectNodeContents(el); var sel = getSelection(); sel.removeAllRanges(); sel.addRange(range); }
      var taken = focusTaken(el);
      if (taken) return { ok: false, reason: 'frame', by: named(taken) };
      return { ok: true, x: r.left + r.width / 2, y: r.top + r.height / 2, kind: kind };
    }
    var points = opts.at ? [opts.at] : field ? pointsOf(el, field) : [[r.left + r.width / 2, r.top + r.height / 2]];
    var boxes = opts.at || field ? [] : el.getClientRects();
    for (var b = 0; b < boxes.length; b++) {
      if (boxes[b].width >= 1 && boxes[b].height >= 1) points.push([boxes[b].left + boxes[b].width / 2, boxes[b].top + boxes[b].height / 2]);
    }
    var centreTop = null;
    var framed = null;
    for (var p = 0; p < points.length; p++) {
      var top = document.elementFromPoint(points[p][0], points[p][1]);
      var inner = field && top && el.contains(top) ? ownPress(top, el, field) : null;
      if (inner && !isFrame(inner)) top = inner;
      if (p === 0) centreTop = top;
      if (inner && !isFrame(inner)) continue;
      if (top && (top === el || el.contains(top))) {
        if (!isFrame(top)) return press ? { ok: true, x: points[p][0], y: points[p][1], kind: kind, press: true } : { ok: true, x: points[p][0], y: points[p][1], kind: kind };
        if (!framed) framed = top;
      }
      if (!centreTop) centreTop = top;
    }
    if (framed) return { ok: false, reason: 'frame', by: named(framed) };
    if (!centreTop) return { ok: false, reason: 'hidden' };
    return { ok: false, reason: 'covered', by: named(centreTop) };
  }
})`;

/**
 * Whether keys sent now stay on this page (T-1989) — asked right before they are sent, without touching the page. With
 * `field` it also reports what holds the focus, for `core/security/browser-keys.ts` to judge (T-2003):
 * - `chosen`: element N itself. When N is an editable element inside another one, Chrome keeps the focus on the outer one
 *   and only the selection in N (measured, Chrome 158), and keys go to the selection.
 * - `redrawn`: N left the document and a field that was not on the last read has the focus.
 * - `elsewhere`: anything else, a control inside N and no focus at all (`body`) included.
 *
 * For an element that was pressed to type into it (`pressed`, T-1983), `receiver` is a field that takes its text: around N,
 * in it, laid inside its box, or out of sight. A kept frame that is so is answered with `into`, and the frame's own document is
 * then asked with `receiver`. `frame` asks only whether the focus is in that kept frame.
 */
export const FOCUS_SCRIPT = `(function (opts) {
${SHOWN_HELPERS}${ELEMENT_HELPERS}${FIELD_HELPERS}${FRAME_HELPERS}
  function selectionIn(el) {
    var s = getSelection();
    return !!s && s.rangeCount > 0 && el.contains(s.anchorNode) && el.contains(s.focusNode);
  }
  function byOf(at) {
    var page = at === document.body || at === document.documentElement;
    var by = { tag: at.tagName.toLowerCase(), label: page || isFrame(at) ? '' : fieldNameOf(at) || (typeOf(at) && !typable(at) ? labelOf(at) : clean(ownText(at))) };
    if (at.getAttribute('role')) by.role = String(at.getAttribute('role')).toLowerCase();
    return by;
  }
  function holderOf(el, list) {
    var at = focused() || document.body;
    var place = 'elsewhere';
    if (el && el.isConnected) {
      if (at === el || (at.isContentEditable && el.isContentEditable && at.contains(el) && selectionIn(el))) place = 'chosen';
    } else if (el && typable(at) && list.indexOf(at) < 0) place = 'redrawn';
    var of = place === 'chosen' ? el : at;
    var out = { place: place, tag: of.tagName.toLowerCase(), name: fieldNameOf(of), by: byOf(at) };
    if (typeOf(of)) out.inputType = typeOf(of);
    if (of.getAttribute('role')) out.role = String(of.getAttribute('role')).toLowerCase();
    return out;
  }
  function holding(at, place) { return { place: place, tag: at.tagName.toLowerCase(), name: '', by: byOf(at) }; }
  function takesText(at) { return typable(at) && ['password', 'file'].indexOf(typeOf(at)) < 0; }
  function laidIn(at, el) {
    var a = at.getBoundingClientRect(), b = el.getBoundingClientRect();
    return a.left >= b.left - 2 && a.top >= b.top - 2 && a.right <= b.right + 2 && a.bottom <= b.bottom + 2;
  }
  var kept = (globalThis.__spongeFrames || { owners: {} }).owners;
  var now = focused() || document.body;
  if (opts.frame) {
    if (kept[opts.frame] && now === kept[opts.frame]) return { ok: true };
    return { ok: false, reason: isFrame(now) ? 'frame' : 'left', by: byOf(now) };
  }
  if (opts.receiver) return isFrame(now) ? { ok: false, reason: 'frame', by: named(now) } : { ok: true, holder: holding(now, takesText(now) ? 'receiver' : 'elsewhere') };
  var list = globalThis.__spongeElements || [];
  var el = list[opts.n - 1];
  if (opts.pressed) {
    if (!el || !el.isConnected) return { ok: true, holder: holding(now, 'elsewhere') };
    var own = el.contains(now) || now.contains(el) || laidIn(now, el) || !inSight(now);
    if (isFrame(now)) {
      for (var id in kept) if (kept[id] === now && own) return { ok: true, into: id };
      return { ok: false, reason: 'frame', by: named(now) };
    }
    return { ok: true, holder: holding(now, own && takesText(now) ? 'receiver' : 'elsewhere') };
  }
  var taken = focusTaken(el);
  if (taken) return { ok: false, reason: 'frame', by: named(taken) };
  return opts.field ? { ok: true, holder: holderOf(el, list) } : { ok: true };
})`;

/** How much of an element's text is read for the judgment, in characters and in nodes. A press that has more is asked about. */
const SEEN_MAX = 20_000;
const SEEN_NODES = 2_000;

/**
 * What a person reads on an element, for the judgment whether its press is risky (T-2039), as script text. The label alone is
 * not that: `aria-label` hides the text drawn under it, each part is cut at 100 characters, and text a style sheet draws is in no node.
 *
 * `seenOf` puts in `seen`: the label uncut; the text drawn, in document order with `::before` and `::after` in their places
 * (Chrome gives their `content` as quoted strings, `attr()` already resolved — measured), leaving out text of no size, no
 * opacity or no visibility, which could stand between two letters; and `title`, `aria-label`, a button's value, the `alt` of
 * pictures in it and the text of hidden `::before`/`::after` (a tooltip that comes with the mouse). A nested part that is hidden
 * adds nothing: a menu button is not asked about for what its closed menu holds. Text in a box of its own, or set off by a margin, has blanks around it.
 * A radio or checkbox shows its labels. A field one types into or a `select` has no such text: what it holds is the user's, or a list to
 * choose from. `seenCut` says there was more than `SEEN_MAX` characters or `SEEN_NODES` nodes.
 */
const SEEN_HELPERS = `
  function quoted(content) {
    var out = '', one = /"((?:[^"\\\\]|\\\\[^])*)"/g, found;
    while ((found = one.exec(String(content || '')))) out += found[1].replace(/\\\\([0-9a-fA-F]{1,6}) ?|\\\\([^])/g, function (all, code, plain) { return code ? String.fromCodePoint(Math.min(parseInt(code, 16), 1114111)) : plain; });
    return out;
  }
  function seenOf(el, answer) {
    if (fieldLike(el)) return;
    var out = [], cut = false, left = ${SEEN_NODES};
    function add(text) {
      text = String(text || '').replace(/\\s+/g, ' ').trim();
      if (text.length > ${SEEN_MAX}) { cut = true; text = text.slice(0, ${SEEN_MAX}); }
      if (text !== '' && out.indexOf(text) < 0) out.push(text);
    }
    function styleOf(at, part) { return (typeof getComputedStyle === 'function' && getComputedStyle(at, part)) || {}; }
    function drawn(style) { return style.display !== 'none' && style.visibility !== 'hidden' && style.visibility !== 'collapse' && style.opacity !== '0' && parseFloat(style.fontSize) !== 0; }
    function apart(sizes) { return sizes.some(function (size) { return parseFloat(size) > 0; }) ? ' ' : ''; }
    function spaced(text, style) {
      if (!/^(inline|contents|ruby)/.test(style.display || 'inline')) return ' ' + text + ' ';
      return apart([style.marginLeft, style.paddingLeft]) + text + apart([style.marginRight, style.paddingRight]);
    }
    function pseudo(at, part) {
      var style = styleOf(at, part), text = quoted(style.content);
      if (text === '') return '';
      if (drawn(style)) return spaced(text, style);
      add(text);
      return '';
    }
    function walk(at) {
      if (left <= 0) { cut = true; return ''; }
      left -= 1;
      var tag = at.tagName.toLowerCase();
      if (/^(script|style|noscript|template|select)$/.test(tag) || (at !== el && typable(at))) return ' ';
      if (tag === 'br') return ' ';
      var style = styleOf(at);
      if (style.display === 'none' || style.opacity === '0') return '';
      if (at !== el) { add(at.getAttribute('alt')); add(tag === 'title' ? at.textContent : ''); }
      var given = tag === 'slot' && at.assignedNodes ? at.assignedNodes() : [];
      var nodes = at.shadowRoot ? at.shadowRoot.childNodes : given.length > 0 ? given : at.childNodes;
      var text = pseudo(at, '::before');
      for (var i = 0; i < nodes.length; i++) {
        if (nodes[i].nodeType === 3) text += drawn(style) ? nodes[i].nodeValue : '';
        else if (nodes[i].nodeType === 1) text += walk(nodes[i]);
      }
      return spaced(text + pseudo(at, '::after'), style);
    }
    labelMax = ${SEEN_MAX};
    cutLabel = false;
    add(labelOf(el));
    if (cutLabel) cut = true;
    labelMax = 100;
    add(walk(el));
    if (native(el)) Array.prototype.forEach.call(el.labels || [], function (label) { if (label.nodeType === 1) add(walk(label)); });
    ['aria-label', 'title', 'alt'].forEach(function (name) { add(el.getAttribute(name)); });
    if (['submit', 'button', 'reset'].indexOf(typeOf(el)) >= 0) add(el.value);
    if (out.length > 0) answer.seen = out;
    if (cut) answer.seenCut = true;
  }
`;

/**
 * Element N of the last read, described without touching it — no focus, no scroll, no event — so the tool can decide
 * whether pressing or typing must be asked first (spec PM-29) and check after the answer that the element is still
 * the one the user saw. `content` is what the element holds whether or not it shows (T-1994): its inner text and the
 * attributes a label can come from, so a menu that only reveals its submenu under the mouse is told apart from an element
 * whose text was rewritten. It is left out past 20,000 characters and for a textarea, whose inner text is a field's
 * content; no field's value is in it. For typing, `fieldName` is the field's name without what it holds (T-2003).
 * `toggles` is what a press would flip (T-2026): `checked`, `aria-checked` and `aria-pressed`, every one that is declared, so a
 * field and its copy that disagree are both told. A press may flip a field other than N — one inside it (the first 50 that
 * declare a state), the one its `<label>` is for, or the native field right beside a drawn one. `aria-selected` and
 * `aria-expanded` are left out: lists and menus change them when the mouse merely arrives.
 * `seen` is what the press is judged by beside the label (T-2039, `SEEN_HELPERS`).
 * Refuses a password or file field and, for typing, a field one cannot type into, the same
 * way `TARGET_SCRIPT` does, so nothing is asked for an action the tool would then refuse.
 */
export const DESCRIBE_SCRIPT = `(function (opts) {
${ELEMENT_HELPERS}${FIELD_HELPERS}${CONTENT_HELPERS}${GIVEN_HELPERS}${SEEN_HELPERS}
  function native(at) { return !!at && (typeOf(at) === 'checkbox' || typeOf(at) === 'radio'); }
  function togglesOf(el) {
    var out = [];
    var label = el.closest('label');
    var parts = [el].concat(Array.prototype.slice.call(el.querySelectorAll('input[type="checkbox" i], input[type="radio" i], [aria-checked], [aria-pressed]'), 0, 50));
    if (label && label.control) parts.push(label.control);
    if (!typeOf(el) && ['checkbox', 'radio', 'switch'].indexOf(el.getAttribute('role')) >= 0) parts = parts.concat([el.previousElementSibling, el.nextElementSibling].filter(native));
    parts.forEach(function (part, i) {
      if (parts.indexOf(part) !== i) return;
      if (native(part)) out.push(part.indeterminate === true ? 'checked-mixed' : part.checked === true ? 'checked' : 'unchecked');
      [['aria-checked', 'checked'], ['aria-pressed', 'pressed']].forEach(function (one) {
        var value = String(part.getAttribute(one[0]) || '').trim().toLowerCase();
        if (value === 'true' || value === 'false' || value === 'mixed') out.push(value === 'true' ? one[1] : value === 'false' ? 'un' + one[1] : one[1] + '-mixed');
      });
    });
    return out;
  }
  var list = globalThis.__spongeElements;
  if (!list) return { ok: false, reason: 'missing' };
  var el = list[opts.n - 1];
  if (!el || !el.isConnected) return { ok: false, reason: 'missing' };
  var now = opts.given ? nowOf(el, opts.given) : undefined;
  var answer = look();
  if (now) answer.now = now;
  return answer;
  function look() {
    var field = standFor(el);
    if (field && !drives(el, field)) return { ok: false, reason: 'rewired' };
    var acts = field || el;
    var tag = acts.tagName.toLowerCase();
    var type = tag === 'input' ? String(acts.type || 'text').toLowerCase() : '';
    if (type === 'password' || type === 'file') return { ok: false, reason: 'secret' };
    if (opts.typing) {
      if (field || (!typable(el) && !writable(el))) return { ok: false, reason: 'not-typable' };
    }
    cutLabel = false;
    var label = labelOf(el);
    var out = { ok: true, tag: tag, kind: kindOf(el), label: label, pageUrl: String(location.href) };
    if (cutLabel) out.labelCut = true;
    var role = acts.getAttribute('role');
    if (field && String(role).toLowerCase() !== 'switch') role = null;
    if (role) out.role = String(role).toLowerCase();
    else if (out.kind === 'textbox') out.role = 'textbox';
    if (type) out.inputType = type;
    if (tag === 'a' && el.href) out.href = String(el.href).slice(0, 2000);
    var content = contentOf(el);
    if (content !== undefined) out.content = content;
    if (!opts.typing) seenOf(el, out);
    if (opts.typing) out.fieldName = fieldNameOf(el);
    var toggles = opts.typing ? [] : togglesOf(el);
    if (toggles.length > 0) out.toggles = toggles;
    return out;
  }
})`;

export const SCROLL_SCRIPT = `(function (opts) {
  window.scrollBy({ left: 0, top: (opts.direction === 'down' ? 1 : -1) * Math.round(window.innerHeight * 0.8), behavior: 'instant' });
  var out = { y: Math.round(window.scrollY), max: Math.max(0, Math.round(document.documentElement.scrollHeight - window.innerHeight)) };
  if (out.max > 0) return out;
  for (var el = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2); el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
    var flow = getComputedStyle(el).overflowY;
    if (${JSON.stringify(FRAME_TAGS)}.indexOf(el.tagName.toLowerCase()) >= 0 || ((flow === 'auto' || flow === 'scroll') && el.scrollHeight > el.clientHeight + 1)) { out.inner = true; break; }
  }
  return out;
})`;

/** How much of the window's top or bottom is behind bars fixed there. Uses `view`, the window's height. */
const BAR_HELPERS = `  function barAt(x, y) {
    for (var el = document.elementFromPoint(x, y); el; el = el.parentElement) {
      var position = getComputedStyle(el).position;
      if (position === 'fixed' || position === 'sticky') return el.getBoundingClientRect();
    }
    return null;
  }
  function covered(fromTop) {
    var most = 0;
    [0.25, 0.5, 0.75].forEach(function (share) {
      var depth = 0;
      for (var i = 0; i < 4; i++) {
        var bar = barAt(window.innerWidth * share, fromTop ? depth + 1 : view - depth - 1);
        if (!bar) break;
        var next = fromTop ? bar.bottom : view - bar.top;
        if (next <= depth || next > view * 0.4) break;
        depth = next;
      }
      most = Math.max(most, depth);
    });
    return Math.ceil(most);
  }
`;

/**
 * The screen as it is now, after moving to `to` when given (T-1979). The move is `instant`: a page with smooth scrolling
 * would still be on its way when the position is read.
 *
 * A bar is what `elementFromPoint` finds at the top or bottom edge inside a `fixed` or `sticky` box — asked at three
 * points across and again below each bar found, for bars stacked on each other. What covers more than 40% of the screen
 * is a popup or a side panel, not a bar to step around. An image counts as loading until `complete`, which a broken one
 * is too; one whose address the page has not filled in yet cannot be seen here, so the tool asks again after a moment.
 */
export const SCREEN_SCRIPT = `(function (opts) {
  if (typeof opts.to === 'number') window.scrollTo({ left: window.scrollX, top: opts.to, behavior: 'instant' });
  var view = window.innerHeight;
${BAR_HELPERS}  var pending = 0;
  for (var i = 0; i < document.images.length; i++) {
    var image = document.images[i];
    if (image.complete) continue;
    var box = image.getBoundingClientRect();
    if (box.width > 0 && box.height > 0 && box.bottom > 0 && box.top < view && box.right > 0 && box.left < window.innerWidth) pending += 1;
  }
  var page = document.documentElement.scrollHeight;
  return { y: Math.round(window.scrollY), max: Math.max(0, Math.round(page - view)), view: view, page: page, top: covered(true), bottom: covered(false), pending: pending };
})`;

/**
 * The page's large images, by number (T-1987). `op`:
 * - `start` notes where the window stands; with `create` it makes the list when there is none. Without a list: `none`.
 * - `number` gives every `<img>` at least `minWidth`×`minHeight` large the next number, in document order, and counts the
 *   rest. An image keeps its number for as long as the document lives, whatever is added before it later.
 * - `show` brings the span `top`..`bottom` of image `n` (a share of its height, 0 to 1) into the open part of the window
 *   and says where it is, with up to `pad` pixels more on each side when there is room.
 * - `home` puts the window and every inner box `show` scrolled back where they stood.
 *
 * A number means an element, not a place: a place moves when a section unfolds or an ad loads (measured on a shop page).
 * With `mark` the image's source and size are kept as what the number stands for; later, another source or a size more
 * than 2 px off is `changed`. The source never leaves this script — it can carry a token.
 *
 * `show` scrolls inner boxes that scroll (`auto`, `scroll`) but not ones that fold (`hidden`, `clip`): that would change
 * what the page shows. What such a box cuts off is `hidden`. `covered` is asked at 12 points: something fixed over the
 * page, or an opaque box, on three or more of them — a small button over a corner can be seen in the picture itself. An
 * image of a few pixels stretched over a large box is a stand-in for one still to come, so it counts as `loading`.
 * `naturalWidth` of an image chosen from a `srcset` is divided by its density — 488 for a file 1,000 pixels wide
 * (measured) — so such an image is taken to fill the screen's pixels.
 */
export const IMAGES_SCRIPT = `(function (opts) {
  var S = globalThis.__spongeImages;
  if (opts.op === 'start') {
    if (!S && !opts.create) return { state: 'none' };
    if (!S) S = globalThis.__spongeImages = { list: [], homes: [] };
    S.homes = [{ box: null, left: window.scrollX, top: window.scrollY }];
    return { state: 'ready' };
  }
  if (!S) return { state: 'none' };
  if (opts.op === 'home') {
    while (S.homes.length > 0) {
      var home = S.homes.pop();
      (home.box || window).scrollTo({ left: home.left, top: home.top, behavior: 'instant' });
    }
    return { state: 'ready' };
  }
  if (opts.op === 'number') {
    var small = 0, noRoom = 0;
    for (var i = 0; i < document.images.length; i++) {
      var image = document.images[i];
      if (S.list.some(function (one) { return one.el === image; })) continue;
      var size = image.getBoundingClientRect();
      if (size.width < 1 || size.height < 1) noRoom += 1;
      else if (size.width < opts.minWidth || size.height < opts.minHeight) small += 1;
      else S.list.push({ el: image, source: null, width: 0, height: 0, seen: '' });
    }
    return { count: S.list.length, small: small, noRoom: noRoom };
  }
  var one = S.list[opts.n - 1];
  if (!one) return { state: 'unknown' };
  var el = one.el;
  if (!el.isConnected) return { state: 'changed' };
  var view = window.innerHeight, wide = window.innerWidth;
${BAR_HELPERS}  function styleOf(box) { return getComputedStyle(box); }
  function scrolls(value) { return value === 'auto' || value === 'scroll'; }
  function bring(box, left, top) {
    if (Math.abs(left) < 1 && Math.abs(top) < 1) return;
    if (box && !S.homes.some(function (h) { return h.box === box; })) S.homes.push({ box: box, left: box.scrollLeft, top: box.scrollTop });
    var from = box ? { left: box.scrollLeft, top: box.scrollTop } : { left: window.scrollX, top: window.scrollY };
    (box || window).scrollTo({ left: from.left + left, top: from.top + top, behavior: 'instant' });
  }
  var r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return { state: 'hidden' };
  if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return { state: 'hidden' };
  var part = (opts.bottom - opts.top) * r.height;
  for (var p = el.parentElement; p && p !== document.documentElement; p = p.parentElement) {
    var s = styleOf(p);
    var down = scrolls(s.overflowY) && p.scrollHeight > p.clientHeight + 1;
    var across = scrolls(s.overflowX) && p.scrollWidth > p.clientWidth + 1;
    if (!down && !across) continue;
    var b = p.getBoundingClientRect();
    r = el.getBoundingClientRect();
    bring(p, across ? r.left + r.width / 2 - b.left - p.clientWidth / 2 : 0, down ? r.top + opts.top * r.height - b.top - Math.max(0, (p.clientHeight - part) / 2) : 0);
  }
  function place() {
    r = el.getBoundingClientRect();
    var above = covered(true), open = view - above - covered(false);
    bring(null, 0, r.top + opts.top * r.height - above - Math.max(0, (open - part) / 2));
    r = el.getBoundingClientRect();
    return Math.max(0, (open - part) / 2);
  }
  var room = place();
  var pad = Math.min(opts.pad || 0, room);
  var source = el.currentSrc || el.src || '';
  if (opts.mark) { one.source = source; one.width = r.width; one.height = r.height; }
  else if (one.source !== null && (one.source !== source || Math.abs(one.width - r.width) > 2 || Math.abs(one.height - r.height) > 2)) return { state: 'changed' };
  var core = { left: r.left, right: r.right, top: r.top + opts.top * r.height, bottom: r.top + opts.bottom * r.height };
  var box = { left: core.left, right: core.right, top: Math.max(r.top, core.top - pad), bottom: Math.min(r.bottom, core.bottom + pad) };
  var seen = { left: Math.max(0, core.left), right: Math.min(wide, core.right), top: Math.max(0, core.top), bottom: Math.min(view, core.bottom) };
  for (var q = el.parentElement; q && q !== document.documentElement && q !== document.body; q = q.parentElement) {
    var qs = styleOf(q), qb = q.getBoundingClientRect();
    if (qs.overflowX && qs.overflowX !== 'visible') { seen.left = Math.max(seen.left, qb.left); seen.right = Math.min(seen.right, qb.right); }
    if (qs.overflowY && qs.overflowY !== 'visible') { seen.top = Math.max(seen.top, qb.top); seen.bottom = Math.min(seen.bottom, qb.bottom); box.top = Math.max(box.top, Math.min(core.top, qb.top)); box.bottom = Math.min(box.bottom, Math.max(core.bottom, qb.bottom)); }
  }
  if (seen.right - seen.left < (core.right - core.left) * 0.9 || seen.bottom - seen.top < core.bottom - core.top - Math.min(2, part * 0.1)) return { state: 'hidden' };
  if (!el.complete || el.naturalWidth < 1) return { state: 'loading' };
  if (el.naturalWidth < 32 && r.width > el.naturalWidth * 4) return { state: 'loading' };
  var over = 0;
  [0.1, 0.37, 0.63, 0.9].forEach(function (down) {
    [0.15, 0.5, 0.85].forEach(function (across) {
      var hit = document.elementFromPoint(core.left + (core.right - core.left) * across, core.top + (core.bottom - core.top) * down);
      if (!hit || hit === el || hit.contains(el)) return;
      for (var h = hit; h && !h.contains(el); h = h.parentElement) {
        var hs = styleOf(h), alpha = /^rgba\(.*,\s*([\d.]+)\)$/.exec(hs.backgroundColor || '');
        var opaque = hs.backgroundColor && hs.backgroundColor !== 'transparent' && (!alpha || Number(alpha[1]) >= 0.9);
        if (hs.position === 'fixed' || hs.position === 'sticky' || opaque || /^(IMG|VIDEO|IFRAME|CANVAS)$/.test(h.tagName)) { over += 1; return; }
      }
    });
  });
  if (over >= 3) return { state: 'covered' };
  var now = [source, Math.round(r.width), Math.round(r.height)].join(' ');
  var steady = one.seen === now;
  one.seen = now;
  var ratio = window.devicePixelRatio || 1;
  var picked = el.srcset || (el.parentElement && el.parentElement.tagName === 'PICTURE');
  return {
    state: 'shown', x: box.left + window.scrollX, y: box.top + window.scrollY, width: box.right - box.left, height: box.bottom - box.top,
    imageWidth: r.width, imageHeight: r.height, naturalWidth: picked ? Math.max(el.naturalWidth, r.width * ratio) : el.naturalWidth, view: view, pixelRatio: ratio, steady: steady
  };
})`;

/**
 * Lays one sheet out in the blank tab (T-1987): each cell's label above its picture, at the places the tool worked out.
 * The pictures are the tool's own captures, handed over as JPEG bytes, so nothing is asked from any address. It waits for
 * their load events — `decode()` never ends in a hidden tab (measured, Chrome 158).
 */
export const SHEET_SCRIPT = `(function (opts) {
  var body = document.body;
  while (body.firstChild) body.removeChild(body.firstChild);
  body.setAttribute('style', 'margin:0;background:#fff;overflow:hidden');
  var loads = opts.cells.map(function (cell) {
    var label = document.createElement('div');
    label.textContent = cell.label;
    label.setAttribute('style', 'position:absolute;left:' + cell.x + 'px;top:' + cell.y + 'px;width:' + opts.cellWidth + 'px;height:' + opts.labelHeight + 'px;font:bold 15px/' + opts.labelHeight + 'px sans-serif;color:#000');
    var picture = document.createElement('img');
    picture.setAttribute('style', 'position:absolute;left:' + cell.x + 'px;top:' + (cell.y + opts.labelHeight) + 'px;width:' + cell.width + 'px;height:' + cell.height + 'px');
    var loaded = new Promise(function (resolve, reject) {
      picture.onload = function () { resolve(1); };
      picture.onerror = function () { reject(new Error('a picture of the sheet did not load')); };
    });
    picture.src = 'data:image/jpeg;base64,' + cell.jpeg;
    body.appendChild(label);
    body.appendChild(picture);
    return loaded;
  });
  return Promise.all(loads).then(function () { return { cells: loads.length }; });
})`;

/**
 * Starts counting page changes right before a press (T-1867): a `MutationObserver` on the whole document, kept in this
 * world (`__spongeWatch`) with the start time, the time of the last change and the change count. Started before the
 * press because a press's first change comes within a few milliseconds (measured 5–34 ms) and a watch started after it
 * would miss it and call the page quiet. Changes inside `<head>` are not counted: a site's analytics script being
 * inserted is not something on screen (measured on a cinema site, 0.4 s after a press). A watch left from an earlier
 * press is disconnected first. No timer runs in the page — the tool keeps the time between questions.
 *
 * Told the element to be pressed (`n`, T-1980), it also remembers that element, how it looks now — its label and declared
 * state, never a field's content — and whether the page receives a real mouse event. It listens on the window in the
 * capture phase, before any listener of an element, for three kinds of event: a page that stops one of them at the window
 * itself still lets the others be seen. It only looks; the event goes on untouched. With `by: 'key'` (a submitting
 * Enter, T-2006) it listens for key events and the form's submit instead, the same way.
 */
export const WATCH_SCRIPT = `(function (opts) {
${ELEMENT_HELPERS}${FIELD_HELPERS}
  var old = globalThis.__spongeWatch;
  if (old && old.observer) old.observer.disconnect();
  if (old && old.unlisten) old.unlisten();
  var now = performance.now();
  var watch = { start: now, last: now, changes: 0, observer: null };
  var pressed = typeof opts.n === 'number' && globalThis.__spongeElements ? globalThis.__spongeElements[opts.n - 1] : null;
  if (pressed) {
    var field = standFor(pressed) || pressed;
    var look = function () {
      var names = ['aria-selected', 'aria-pressed', 'aria-checked', 'aria-expanded', 'aria-current', 'title'];
      var holder = pressed.tagName === 'SUMMARY' ? pressed.parentElement : null;
      return JSON.stringify([labelOf(pressed), names.map(function (name) { return pressed.getAttribute(name); }), field.checked === true, field.disabled === true, !!holder && holder.hasAttribute('open')]);
    };
    var first = look();
    var kinds = opts.by === 'key' ? ['keydown', 'keypress', 'keyup', 'submit'] : ['pointerdown', 'mousedown', 'click'];
    var onInput = function (event) { if (event.isTrusted) watch.arrived = true; };
    watch.arrived = false;
    watch.same = function () { return pressed.isConnected && look() === first; };
    kinds.forEach(function (kind) { globalThis.addEventListener(kind, onInput, { capture: true, passive: true }); });
    watch.unlisten = function () { kinds.forEach(function (kind) { globalThis.removeEventListener(kind, onInput, { capture: true }); }); };
  }
  watch.observer = new MutationObserver(function (records) {
    var head = document.head;
    for (var i = 0; i < records.length; i++) {
      var target = records[i].target;
      if (head && (target === head || head.contains(target))) continue;
      watch.changes += 1;
      watch.last = performance.now();
    }
  });
  watch.observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
  globalThis.__spongeWatch = watch;
  return document.querySelector && document.querySelector(${JSON.stringify(FRAME_TAGS.join(", "))}) ? { ok: true, frames: true } : { ok: true };
})`;

/**
 * Answers at once how long since the watch started and since the last counted change (T-1867); with `stop: true` it
 * also disconnects the watch. A page whose watch is gone (a new document) answers with an error the tool reads as
 * the page having moved.
 */
export const SETTLE_PROBE_SCRIPT = `(function (opts) {
  var watch = globalThis.__spongeWatch;
  if (!watch) throw new Error('no watch');
  var now = performance.now();
  var out = { sinceStartMs: Math.round(now - watch.start), sinceLastMs: Math.round(now - watch.last), changes: watch.changes };
  if (document.querySelector && document.querySelector(${JSON.stringify(FRAME_TAGS.join(", "))})) out.frames = true;
  if (watch.same) out.press = { arrived: watch.arrived, same: watch.same() };
  if (opts.stop) { watch.observer.disconnect(); if (watch.unlisten) watch.unlisten(); globalThis.__spongeWatch = undefined; }
  return out;
})`;

/** Where this document is (T-1983). This world's `location` and `origin` are not the page's to change. */
export const PLACE_SCRIPT = `(function () { return { url: String(location.href), origin: String(globalThis.origin) }; })`;

/**
 * Called on the element that shows frame `id` (T-1983): keeps it in the world of the document it is in, and tells whether it
 * is in sight. `pass` starts the list over. An element inside shadow DOM is not kept — `elementFromPoint` never answers with
 * it, so no point in its frame could be checked. Asked with `place`, `at` says where the frame's window starts in this one (T-2031), so that a read
 * of the frame can tell what of it shows, and whether scrolling the page leaves it where it is.
 */
export const OWNER_SCRIPT = `function (opts) {
${SHOWN_HELPERS}${CLIP_HELPERS}
  var S = globalThis.__spongeFrames;
  if (!S || S.pass !== opts.pass) S = globalThis.__spongeFrames = { pass: opts.pass, owners: {} };
  var reachable = this.getRootNode() === document;
  if (reachable) S.owners[opts.id] = this;
  if (!opts.place) return { shown: inSight(this), reachable: reachable };
  var r = this.getBoundingClientRect(), open = clipOf(this);
  return { shown: inSight(this), reachable: reachable, at: { top: r.top + this.clientTop, window: window.innerHeight, stuck: open.pinned || cutOff(r, open) } };
}`;

/** The hosts of the frames in sight that are not the kept ones named in `ids` (T-1983): mostly frames of another process. */
export const OTHER_FRAMES_SCRIPT = `(function (opts) {
${SHOWN_HELPERS}
  var kept = (globalThis.__spongeFrames || { owners: {} }).owners;
  var known = opts.ids.map(function (id) { return kept[id]; });
  return Array.prototype.filter.call(document.querySelectorAll(${JSON.stringify(FRAME_TAGS.join(", "))}), function (el) { return known.indexOf(el) < 0 && inSight(el); }).slice(0, 500).map(function (el) {
    try {
      var url = new URL(el.src || el.data || '', location.href);
      return (url.protocol === 'http:' || url.protocol === 'https:') && (el.src || el.data) && !el.srcdoc ? url.hostname : '';
    } catch (error) { return ''; }
  });
})`;

/**
 * A point of frame `id`'s own window, as the document around it sees it (T-1983): moved by the frame's border and padding and
 * by the scale it is shown at. The frame must be on top there. With `to` the point must still come out within 1 px of it,
 * and `to` itself is the point looked at.
 */
export const FRAME_STEP_SCRIPT = `(function (opts) {
${ELEMENT_HELPERS}${FIELD_HELPERS}${FRAME_HELPERS}
  var el = (globalThis.__spongeFrames || { owners: {} }).owners[opts.id];
  if (!el || !el.isConnected) return { ok: false, reason: 'missing' };
  var r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1 || !el.offsetWidth || !el.offsetHeight) return { ok: false, reason: 'hidden' };
  var s = getComputedStyle(el);
  var across = r.width / el.offsetWidth, down = r.height / el.offsetHeight;
  var x = r.left + (el.clientLeft + (parseFloat(s.paddingLeft) || 0) + opts.at[0]) * across;
  var y = r.top + (el.clientTop + (parseFloat(s.paddingTop) || 0) + opts.at[1]) * down;
  if (opts.to) {
    if (Math.abs(x - opts.to[0]) > 1 || Math.abs(y - opts.to[1]) > 1) return { ok: false, reason: 'moved' };
    x = opts.to[0];
    y = opts.to[1];
  }
  var top = document.elementFromPoint(x, y);
  if (!top) return { ok: false, reason: 'hidden' };
  if (top !== el) return { ok: false, reason: isFrame(top) ? 'frame' : 'covered', by: named(top) };
  return { ok: true, x: x, y: y };
})`;

/** Called on the node Chrome found at a point (T-1983): whether it is element N or inside it, shadow DOM included. */
export const INSIDE_SCRIPT = `function (opts) {
  var el = (globalThis.__spongeElements || [])[opts.n - 1];
  for (var at = this; el && at; at = at.parentNode || at.host) if (at === el) return true;
  return false;
}`;

/** The expression that calls `script` with `arg` — the argument is JSON, never code. */
export function callScript(script: string, arg: Record<string, unknown>): string {
  return `${script}(${JSON.stringify(arg)})`;
}

/**
 * The read script's arguments. `replaceList` has no default on purpose: whether a read moves the element numbers is
 * decided by each caller in plain sight, never by leaving a field out (T-1864).
 */
export interface ReadArgs {
  readonly maxChars: number;
  readonly maxElements: number;
  readonly replaceList: boolean;
  /** List what shows on the screen first when there is more than `maxElements` (T-2031) — a read of the page, never one of the two around a press. */
  readonly nearest?: boolean;
  /** For a frame: the part of the top window its own window is seen through, in the frame's coordinates (T-2031). */
  readonly view?: FrameView;
  /** For a frame: scrolling the page does not move it. */
  readonly stuck?: boolean;
  /** Numbers of this document given out after a press since the last list that replaced another (T-2031). */
  readonly told?: readonly number[];
}

/** A span of a frame's window, in its own pixels; it may lie wholly outside the frame. */
export interface FrameView {
  readonly top: number;
  readonly bottom: number;
}

/** The expression that runs `READ_SCRIPT` with `arg`. */
export function readExpression(arg: ReadArgs): string {
  return callScript(READ_SCRIPT, { ...arg });
}

/** Every script the tools may send — a test checks each evaluated expression starts with one of these. */
export const PAGE_SCRIPTS: readonly string[] = [READ_SCRIPT, TARGET_SCRIPT, FOCUS_SCRIPT, DESCRIBE_SCRIPT, SCROLL_SCRIPT, SCREEN_SCRIPT, IMAGES_SCRIPT, SHEET_SCRIPT, WATCH_SCRIPT, SETTLE_PROBE_SCRIPT, PLACE_SCRIPT, OTHER_FRAMES_SCRIPT, FRAME_STEP_SCRIPT];
