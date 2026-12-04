/* API Contract Tester demo.

   Compare versions draws the contract as wiring. Every endpoint and schema
   field that exists in either version is a row: v1.2.0 on the left, where the
   clients built for it sit, and v1.3.0 on the right, the server about to
   ship. A wire joins the two sides of a row across the release line. A change
   that would break those clients cuts its wire there and says why in the
   cut; a safe change keeps the wire whole and lit; something new is a stub on
   the new side; an unchanged field is a quiet line.

   Whether a change breaks depends on which way data crosses the wire, so the
   wires show it. When a comparison arrives, a pulse runs along each wire the
   way data travels: calls and request bodies from the client to v1.3.0,
   response bodies from v1.3.0 to the client. A pulse stops where its wire is
   cut. Selecting a row sends its pulse again; a small mark on each wire keeps
   the direction once nothing moves.

   Rows, wires, the list of changes and the spec select together, and every
   edit of v1.3.0 is compared again on the server. Validate a response runs
   the contract tester's own enforcer on a JSON body and marks each violation
   where it occurs in the body.

   Every number on screen comes from the server's answers for this page view. */
(function () {
  'use strict';
  var P = window.Portfolio;
  var demo = document.querySelector('[data-demo="contract"]');
  if (!P || !demo) return;

  var C = P.color;
  var EDIT_WAIT_MS = 500;      // pause in typing before an edit is sent
  var BODY_WAIT_MS = 550;
  var STAGGER_MS = 46;         // between rows when a comparison arrives
  var FLASH_MS = 720;          // a cut flaring when a pulse reaches it
  var GLOW_MS = 520;           // a socket lighting when a pulse arrives
  var MAX_ROWS = 160;          // past this the board defers to the list
  var FOLD_RUN = 5;            // this many unchanged rows in a row fold into one
  var MAX_ITEMS = 300;         // changes listed before the list says how many more
  var MAX_SPEC = 50000;
  var MAX_BODY = 20000;
  // The server compares or checks 40 times a minute per visitor (edits and
  // checks together); the page keeps under that instead of being refused.
  var BUDGET = 38, BUDGET_MS = 60000;
  var QUIET = 'rgba(199, 211, 255, 0.3)';      // an unchanged wire
  var QUIET_MARK = 'rgba(199, 211, 255, 0.55)'; // its direction mark
  var RELEASE = 'rgba(199, 211, 255, 0.3)';     // the release line

  // The YAML parser's words for the mistakes people make while typing, said plainly.
  // Anything else is passed on as the parser put it.
  var YAML_WORDS = [
    [/^expected <block end>, but found '-'/, 'a list item (-) where the lines around it hold keys; check its indentation'],
    [/^expected <block end>/, 'it is indented differently from the lines around it'],
    [/^mapping values are not allowed here/, 'it has a second colon; put quotes around a value that contains a colon'],
    [/^found character '\\t'/, 'it is indented with a tab; YAML indents with spaces'],
    [/^could not find expected ':'/, 'a key on it has no colon after it'],
    [/^expected ',' or '\]'/, 'a list opened with [ is not closed with ]'],
    [/^expected ',' or '\}'/, 'a mapping opened with { is not closed with }'],
    [/^found undefined alias '(.*)'/, 'it uses the alias *$1, but no &$1 comes before it'],
    [/^expected a single document in the stream/, 'a second document starts here; the editor holds one'],
    [/^found unexpected end of stream/, 'a quoted value starts here and is never closed'],
  ];
  function yamlWords(problem) {
    for (var i = 0; i < YAML_WORDS.length; i++) {
      var found = YAML_WORDS[i][0].exec(problem);
      if (found) return YAML_WORDS[i][1].replace(/\$1/g, found[1] || '');
    }
    return problem.replace(/\.$/, '');
  }

  // Requests sent to the contract routes in the last minute.
  var sent = [];
  function budgetWait() {
    var now = Date.now();
    while (sent.length && now - sent[0] >= BUDGET_MS) sent.shift();
    return sent.length < BUDGET ? 0 : sent[0] + BUDGET_MS - now + 250;
  }
  function spend() { sent.push(Date.now()); }

  function q(selector) { return demo.querySelector(selector); }
  var el = {
    tabs: q('.tabs'),
    verdict: q('[data-ct-verdict]'),
    main: q('[data-ct-main]'),
    board: q('[data-ct-board]'),
    oldName: q('[data-ct-old-name]'),
    newName: q('[data-ct-new-name]'),
    newNote: q('[data-ct-new-note]'),
    canvas: q('[data-ct-wires]'),
    rows: q('[data-ct-rows]'),
    stale: q('[data-ct-stale]'),
    detail: q('[data-ct-detail]'),
    specPick: q('[data-ct-spec-pick]'),
    reset: q('[data-ct-reset]'),
    specNote: q('[data-ct-spec-note]'),
    changes: q('[data-ct-changes]'),
    filters: q('[data-ct-filters]'),
    list: q('[data-ct-list]'),
    validate: q('[data-ct-validate]'),
    validateHint: q('[data-ct-validate-hint]'),
    validateWait: q('[data-ct-validate-wait]'),
    contract: q('[data-ct-contract]'),
    bodyReset: q('[data-ct-body-reset]'),
    result: q('[data-ct-result]'),
    announce: q('[data-ct-announce]'),
  };
  var SPEC_NOTE = el.specNote.textContent;

  // The status line says how long the server took; this says what it found,
  // for screen readers, in one sentence per answer.
  function announce(text) { el.announce.textContent = text; }

  // A radio group is one stop for Tab: the checked radio (arrows move within it).
  function rove(group) {
    group.querySelectorAll('[role="radio"]').forEach(function (b) {
      b.tabIndex = b.getAttribute('aria-checked') === 'true' ? 0 : -1;
    });
  }

  function plural(n, one, many) { return P.num(n) + ' ' + (n === 1 ? one : many); }
  function cap(text) { return text.charAt(0).toUpperCase() + text.slice(1); }
  // The server's limits count UTF-8 bytes.
  var encoder = window.TextEncoder ? new TextEncoder() : null;
  function bytes(text) { return encoder ? encoder.encode(text).length : text.length; }

  // Where the browser's JSON parser gave up, as a line and column, when it says.
  function jsonFault(error, text) {
    var message = String(error && error.message || '');
    var at = /line (\d+) column (\d+)/.exec(message);
    if (at) return { line: +at[1], column: +at[2], reason: reasonOf(message) };
    var pos = /position (\d+)/.exec(message);
    if (pos) {
      var before = text.slice(0, +pos[1]).split('\n');
      return { line: before.length, column: before[before.length - 1].length + 1, reason: reasonOf(message) };
    }
    return { line: null, column: null, reason: reasonOf(message) };
  }
  function reasonOf(message) {
    var reason = message.replace(/^JSON(\.parse| Parse error)?:\s*/i, '')
      .replace(/\s*(in JSON )?at (position|line) .*$/i, '').replace(/[.\s]+$/, '');
    return reason ? cap(reason) : 'It cannot be parsed';
  }

  /* ── A code editor that can be marked up ─────────────────────────────
     A textarea over a layer that paints, behind the same characters, line
     tints, marked ranges and notes after the end of a line. Both use one font,
     size and padding and never wrap, so they line up; the layer and the line
     numbers follow the textarea's scroll. */

  function Editor(root, onInput) {
    var self = this;
    this.root = root;
    this.input = root.querySelector('textarea');
    this.layer = root.querySelector('[data-layer]');
    this.gutter = root.querySelector('[data-gutter]');
    this.lines = {};
    this.ranges = [];
    this.notes = {};
    this.count = -1;
    this.input.addEventListener('scroll', function () { self.follow(); });
    this.input.addEventListener('input', function () {
      // Marks belong to the text they were made for; they return with the next answer.
      if (self.ranges.length || Object.keys(self.notes).length || Object.keys(self.lines).length) {
        self.mark({}, [], {});
      } else if (self.input.value.split('\n').length !== self.count) {
        self.paint();
      }
      if (onInput) onInput();
    });
  }
  Editor.prototype.value = function () { return this.input.value; };
  Editor.prototype.set = function (text) {
    this.input.value = text;
    this.input.scrollTop = 0;
    this.input.scrollLeft = 0;
    this.mark({}, [], {});
  };
  Editor.prototype.mark = function (lines, ranges, notes) {
    this.lines = lines || {};
    this.ranges = (ranges || []).slice().sort(function (a, b) { return a.start - b.start; });
    this.notes = notes || {};
    this.paint();
  };
  Editor.prototype.follow = function () {
    var x = this.input.scrollLeft, y = this.input.scrollTop;
    this.layer.style.transform = 'translate(' + -x + 'px, ' + -y + 'px)';
    this.gutter.style.transform = 'translateY(' + -y + 'px)';
  };
  Editor.prototype.paint = function () {
    var text = this.input.value, lines = text.split('\n');
    var marks = this.lines, notes = this.notes, ranges = this.ranges;
    var layer = [], gutter = [], offset = 0, r = 0;
    for (var i = 0; i < lines.length; i++) {
      var n = i + 1, start = offset, end = offset + lines[i].length, pos = start, html = '';
      while (r < ranges.length && ranges[r].end <= start) r++;
      for (var k = r; k < ranges.length && ranges[k].start < end; k++) {
        var a = Math.max(ranges[k].start, pos), b = Math.min(ranges[k].end, end);
        if (b <= a) continue;
        html += P.esc(text.slice(pos, a)) + '<mark class="' + ranges[k].cls + '">' + P.esc(text.slice(a, b)) + '</mark>';
        pos = b;
      }
      html += P.esc(text.slice(pos, end));
      (notes[n] || []).forEach(function (note) {
        html += '<span class="ct-note ' + (note.cls || '') + '">' + P.esc(note.text) + '</span>';
      });
      var cls = marks[n] ? ' class="ct-l ' + marks[n] + '"' : ' class="ct-l"';
      layer.push('<div' + cls + '>' + (html || '​') + '</div>');  // an empty line keeps its height
      gutter.push('<div' + (marks[n] ? ' class="' + marks[n] + '"' : '') + '>' + n + '</div>');
      offset = end + 1;
    }
    this.count = lines.length;
    this.root.style.setProperty('--ct-lines', String(lines.length));
    this.layer.innerHTML = layer.join('');
    this.gutter.innerHTML = gutter.join('');
    this.follow();
  };
  Editor.prototype.metrics = function () {
    var style = getComputedStyle(this.input);
    return { line: parseFloat(style.lineHeight) || 19.5, pad: parseFloat(style.paddingTop) || 0 };
  };
  // Scroll so that a line sits in the middle of the editor (the page does not move).
  Editor.prototype.reveal = function (line) {
    var m = this.metrics();
    var top = m.pad + (line - 1) * m.line;
    this.input.scrollTop = Math.max(0, top - (this.input.clientHeight - m.line) / 2);
    this.follow();
  };
  Editor.prototype.shows = function (line) {
    var m = this.metrics();
    var top = m.pad + (line - 1) * m.line;
    return top >= this.input.scrollTop && top + m.line <= this.input.scrollTop + this.input.clientHeight;
  };

  var editors = {
    old: new Editor(q('[data-ct-editor="old"]')),
    new: new Editor(q('[data-ct-editor="new"]'), onSpecInput),
    body: new Editor(q('[data-ct-editor="body"]'), onBodyInput),
  };

  /* ── State ───────────────────────────────────────────────────────────── */

  var state = {
    data: null,        // GET /api/contract: both specs, the sample body and the first diff
    diff: null,        // the diff on the board
    diffedText: null,  // the v1.3.0 text that diff was made from
    rows: [],
    selected: -1,
    selectedRow: null,
    settled: null,     // a selected change an edit took away: {key, target, schema, gone}
    hoverRow: null,
    filter: 'all',
    view: 'new',
    edited: null,      // the edited v1.3.0 when it differs from the bundled one
    editReadable: true, // the server could read the latest edit
    stale: false,
    editSeq: 0,
    editTimer: 0,
    retryTimer: 0,
    status: { diff: null, validate: null },
    tab: 'diff',
  };

  function setStatus(tab, kind, text) {
    state.status[tab] = [kind, text];
    if (state.tab === tab) P.setStatus(demo, kind, text);
  }

  // A version as it is named on screen: "v1.3.0" for a number, a version that
  // is not a number as written, and `otherwise` for a spec that gives none.
  function named(version, otherwise) {
    var v = version == null ? '' : String(version);
    if (!v) return otherwise;
    return /^\d/.test(v) ? 'v' + v : v;
  }
  // The same for one side of the diff on the board, in running text.
  function nameOf(side) {
    var sides = state.diff && state.diff.sides;
    return named(sides && sides[side] ? sides[side].version : null,
      side === 'old' ? 'the old version' : state.edited != null ? 'your edit' : 'the new version');
  }

  /* ── Rows: one per endpoint, schema or field present in either version ── */

  function rowKey(change) {
    if (change.method) return 'e ' + change.method + ' ' + change.path;
    if (change.field != null) return 'f ' + change.schema + '\u0000' + change.field;
    if (change.schema != null) return 's ' + change.schema;
    return 'x ' + change.target;
  }

  // Line two ordered lists up by key: pairs where both have it, the rest where
  // they fall, and removals before additions at the same place.
  function align(oldList, newList, keyOf) {
    var oldAt = {}, inNew = {};
    oldList.forEach(function (item, i) { var k = keyOf(item); if (!(k in oldAt)) oldAt[k] = i; });
    newList.forEach(function (item) { inNew[keyOf(item)] = true; });
    var pairsLeft = newList.filter(function (item) { return keyOf(item) in oldAt; }).length;
    var out = [], i = 0;
    function removedUpTo(limit) {
      for (; i < limit; i++) {
        var k = keyOf(oldList[i]);
        if (!inNew[k]) out.push({ key: k, old: oldList[i], new: null });
      }
    }
    newList.forEach(function (item) {
      var k = keyOf(item);
      if (k in oldAt) {
        var at = oldAt[k];
        if (at >= i) { removedUpTo(at); i = at + 1; }
        out.push({ key: k, old: oldList[at], new: item });
        pairsLeft--;
      } else {
        if (!pairsLeft) removedUpTo(oldList.length);
        out.push({ key: k, old: null, new: item });
      }
    });
    removedUpTo(oldList.length);
    return out;
  }

  // Which way data crosses a row's wire. The client built for v1.2.0 is on
  // the left and the v1.3.0 server on the right: calls and request bodies go
  // right, response bodies come left, and a schema used both ways (or by no
  // endpoint, which the server holds to both rules) carries both.
  var FLOW = { request: 'right', response: 'left' };

  function fold(rows, unit, flow) {
    var out = [], run = [];
    function flush() {
      if (run.length >= FOLD_RUN) {
        out.push({ type: 'run', key: 'run ' + run[0].key, count: run.length, unit: unit, flow: flow,
          state: 'quiet', shape: 'pair', changes: [] });
      } else {
        out.push.apply(out, run);
      }
      run = [];
    }
    rows.forEach(function (row) {
      if (!row.changes.length && row.shape === 'pair') run.push(row);
      else { flush(); out.push(row); }
    });
    flush();
    return out;
  }

  function sectionNote(pair) {
    var schema = pair.new || pair.old;
    if (schema.direction === 'request') return 'Request body: clients send it';
    if (schema.direction === 'response') return 'Response body: clients read it';
    var used = ((pair.old && pair.old.used_in) || []).concat((pair.new && pair.new.used_in) || []);
    if (!used.length) return 'Used by no endpoint, so held to both rules';
    return 'Request and response bodies: clients send and read it';
  }

  function buildRows(diff) {
    var sides = diff.sides || {};
    var a = sides.old || {}, b = sides.new || {};
    var byKey = {}, keys = {};
    diff.changes.forEach(function (c, i) { var k = rowKey(c); (byKey[k] = byKey[k] || []).push(i); });
    function row(type, pair, schema, flow) {
      var idx = byKey[pair.key] || [];
      keys[pair.key] = { old: !!pair.old, new: !!pair.new };
      var breaking = idx.some(function (i) { return diff.changes[i].severity === 'breaking'; });
      return { type: type, key: pair.key, schema: schema, old: pair.old, new: pair.new, changes: idx, flow: flow,
        state: !idx.length ? 'quiet' : breaking ? 'breaking' : 'safe',
        shape: pair.old && pair.new ? 'pair' : pair.old ? 'old' : 'new' };
    }
    function section(key, title, note, members) {
      var tally = { breaking: 0, safe: 0 };
      members.forEach(function (r) {
        r.changes.forEach(function (i) { tally[diff.changes[i].severity === 'breaking' ? 'breaking' : 'safe'] += 1; });
      });
      return { type: 'section', key: key, title: title, note: note, tally: tally };
    }
    var rows = [];
    var endpoints = align(a.endpoints || [], b.endpoints || [], function (e) { return 'e ' + e.method + ' ' + e.path; })
      .map(function (p) { return row('endpoint', p, null, 'right'); });
    if (endpoints.length) {
      rows.push(section('section e', 'Endpoints', 'Clients call them', endpoints));
      rows.push.apply(rows, fold(endpoints, 'endpoints', 'right'));
    }
    align(a.schemas || [], b.schemas || [], function (s) { return 's ' + s.name; }).forEach(function (pair) {
      var schema = pair.new || pair.old, name = schema.name;
      var flow = FLOW[schema.direction] || 'both';
      keys[pair.key] = { old: !!pair.old, new: !!pair.new };
      var members = !pair.old || !pair.new ? [row('schema', pair, name, flow)]
        : align(pair.old.fields || [], pair.new.fields || [], function (f) { return 'f ' + name + '\u0000' + f.name; })
          .map(function (p) { return row('field', p, name, flow); });
      rows.push(section('section ' + pair.key, name, sectionNote(pair), members));
      if (!members.length) {
        rows.push({ type: 'more', key: 'none ' + pair.key, text: 'No properties in either version.' });
      } else if (members[0].type === 'field' && !members.some(function (r) { return r.changes.length; })) {
        rows.push({ type: 'run', key: 'run ' + pair.key, count: members.length, unit: 'fields', flow: flow,
          state: 'quiet', shape: 'pair', changes: [] });
      } else {
        rows.push.apply(rows, fold(members, 'fields', flow));
      }
    });
    var hidden = rows.length - MAX_ROWS;
    if (hidden > 0) {
      rows = rows.slice(0, MAX_ROWS);
      rows.push({ type: 'more', key: 'more', text: plural(hidden, 'more row is', 'more rows are') +
        ' not drawn. The list below has every change.' });
    }
    if (a.truncated || b.truncated) {
      rows.push({ type: 'more', key: 'truncated', text: 'Only the first 2,000 endpoints and fields of each version are drawn. The list below has every change.' });
    }
    rows.keys = keys;  // every endpoint, schema and field drawn, folded or not: which versions have it
    return rows;
  }

  /* ── Words for a change ──────────────────────────────────────────────── */

  var READERS = { request: 'senders', response: 'readers', both: 'clients' };
  function whom(change) {
    if (change.kind.indexOf('endpoint') >= 0) return 'callers';
    var direction = change.direction;
    if (!direction && change.schema != null) {
      // A schema added or removed whole: who uses it, from the version that has it.
      var side = state.diff.sides && state.diff.sides[change.kind === 'added_schema' ? 'new' : 'old'];
      var found = ((side && side.schemas) || []).filter(function (s) { return s.name === change.schema; })[0];
      direction = found && found.direction;
    }
    return READERS[direction] || 'clients';
  }
  function verdictFor(change) {
    return (change.severity === 'breaking' ? 'breaks ' : 'safe for ') + whom(change);
  }
  function fieldOf(change, side) {
    var list = (state.diff.sides && state.diff.sides[side] && state.diff.sides[side].schemas) || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i].name !== change.schema) continue;
      for (var j = 0; j < list[i].fields.length; j++) if (list[i].fields[j].name === change.field) return list[i].fields[j];
    }
    return null;
  }
  // What changed, in a few words, for the board, the list and the inspector.
  function whatChanged(change) {
    switch (change.kind) {
      case 'removed_endpoint': return 'removed';
      case 'added_endpoint': return 'new endpoint';
      case 'removed_schema': return 'schema removed';
      case 'added_schema': return 'new schema';
      case 'removed_field': return 'removed';
      case 'added_required_field': return 'new, required';
      case 'added_field': {
        var added = fieldOf(change, 'new');
        return added && added.required ? 'new, required' : 'new, optional';
      }
      case 'type_change': {
        var before = fieldOf(change, 'old'), after = fieldOf(change, 'new');
        return before && after ? before.type + ' to ' + after.type : 'type changed';
      }
      case 'now_required': return 'now required';
      case 'now_optional': return 'now optional';
    }
    return change.detail;
  }
  // The same, as a sentence that says where.
  function whatSentence(change) {
    switch (change.kind) {
      case 'removed_endpoint': return 'Endpoint removed.';
      case 'added_endpoint': return 'New endpoint.';
      case 'removed_schema': return 'Schema removed.';
      case 'added_schema': return 'New schema.';
    }
    var where = { request: 'In a request body', response: 'In a response body',
      both: 'In request and response bodies' }[change.direction];
    return (where ? where + ': ' + whatChanged(change) : cap(whatChanged(change))) + '.';
  }
  function rowWords(row) {
    var changes = row.changes.map(function (i) { return state.diff.changes[i]; });
    var worst = changes.filter(function (c) { return c.severity === 'breaking'; })[0] || changes[0];
    return { what: changes.map(whatChanged).join(', '), who: verdictFor(worst) };
  }
  function rowName(row) {
    var item = row.new || row.old;
    if (row.type === 'endpoint') return item.method + ' ' + item.path;
    if (row.type === 'schema') return 'Schema ' + item.name;
    return row.schema + '.' + item.name;
  }
  function rowLabel(row) {
    var words = rowWords(row);
    function side(item, which) {
      if (!item) return 'not in ' + nameOf(which);
      if (row.type === 'field') return item.type + ', ' + (item.required ? 'required' : 'optional') + ', in ' + nameOf(which);
      return 'in ' + nameOf(which);
    }
    return rowName(row) + ': ' + side(row.old, 'old') + '; ' + side(row.new, 'new') +
      '. ' + cap(words.what) + ', ' + words.who + '.';
  }

  /* ── The board ───────────────────────────────────────────────────────── */

  // A long path may wrap, but only after a slash; a long name only after an underscore.
  function breakable(text, at) { return P.esc(text).split(at).join(at + '<wbr>'); }

  function cell(row, side) {
    var item = row[side], cls = 'ct-cell ct-' + side;
    if (row.type === 'run') return '<span class="' + cls + ' ct-run">' + plural(row.count, 'unchanged ' + row.unit.replace(/s$/, ''), 'unchanged ' + row.unit) + '</span>';
    if (!item) return '<span class="' + cls + ' is-empty"></span>';
    if (row.type === 'endpoint') {
      return '<span class="' + cls + ' ct-ep"><span class="ct-method">' + P.esc(item.method) +
        '</span><span class="ct-path">' + breakable(item.path, '/') + '</span></span>';
    }
    if (row.type === 'schema') {
      return '<span class="' + cls + ' ct-sch"><span class="ct-name">' + breakable(item.name, '_') +
        '</span><span class="ct-type">' + plural((item.fields || []).length, 'field', 'fields') + '</span></span>';
    }
    var kinds = row.changes.map(function (i) { return state.diff.changes[i].kind; });
    var typeChanged = kinds.indexOf('type_change') >= 0;
    var reqChanged = kinds.indexOf('now_required') >= 0 || kinds.indexOf('now_optional') >= 0;
    return '<span class="' + cls + ' ct-fld"><span class="ct-name">' + breakable(item.name, '_') + '</span>' +
      '<span class="ct-type' + (typeChanged ? ' is-changed' : '') + '">' + P.esc(item.type) + '</span>' +
      '<span class="ct-req' + (item.required ? '' : ' is-opt') + (reqChanged ? ' is-changed' : '') + '">' +
      (item.required ? 'required' : 'optional') + '</span></span>';
  }

  function tally(t) {
    if (!t.breaking && !t.safe) return '<span class="ct-tally">No changes</span>';
    return '<span class="ct-tally">' +
      (t.breaking ? '<span class="is-fail">' + P.num(t.breaking) + ' breaking</span>' : '') +
      (t.safe ? '<span class="is-pass">' + P.num(t.safe) + ' safe</span>' : '') + '</span>';
  }

  function renderBoard() {
    var sides = state.diff.sides;
    el.oldName.textContent = named(sides.old.version, 'No version');
    el.newName.textContent = named(sides.new.version, 'No version');
    el.newNote.textContent = state.edited != null ? 'Your edit' : 'About to ship';
    var frag = document.createDocumentFragment();
    state.rows.forEach(function (row, i) {
      var node;
      if (row.type === 'section') {
        node = document.createElement('div');
        node.className = 'ct-section';
        node.innerHTML = '<span class="ct-section-name">' + P.esc(row.title) + '</span><span class="ct-section-note">' +
          P.esc(row.note) + '</span>' + tally(row.tally);
      } else if (row.type === 'more') {
        node = document.createElement('p');
        node.className = 'ct-more';
        node.textContent = row.text;
      } else if (row.changes.length) {
        var words = rowWords(row);
        node = document.createElement('button');
        node.type = 'button';
        node.tabIndex = -1;
        node.dataset.row = String(i);
        node.setAttribute('aria-pressed', 'false');
        node.setAttribute('aria-label', rowLabel(row));
        node.className = 'ct-row is-' + row.state + ' is-' + row.shape;
        node.innerHTML = cell(row, 'old') + cell(row, 'new') +
          '<span class="ct-label' + (row.pending ? ' is-pending' : '') + '" aria-hidden="true"><span class="ct-what">' +
          P.esc(words.what) + '</span><span class="ct-who">' + P.esc(words.who) + '</span></span>';
      } else {
        node = document.createElement('div');
        node.className = 'ct-row is-quiet is-' + row.shape + (row.type === 'run' ? ' is-run' : '');
        node.innerHTML = cell(row, 'old') + cell(row, 'new');
      }
      row.el = node;
      frag.appendChild(node);
    });
    el.rows.replaceChildren(frag);
    state.rows.forEach(function (row) {
      if (!row.el || !row.el.classList.contains('ct-row')) return;
      row.oldEl = row.el.querySelector('.ct-old');
      row.newEl = row.el.querySelector('.ct-new');
      row.labelEl = row.el.querySelector('.ct-label');
    });
    var counts = { breaking: 0, safe: 0, quiet: 0 };
    state.rows.forEach(function (row) {
      if (row.type === 'run') counts.quiet += row.count;
      else if (row.state) counts[row.state] += 1;
    });
    el.canvas.setAttribute('aria-label', 'Wires from ' + nameOf('old') + ' to ' + nameOf('new') + ': ' +
      plural(counts.breaking, 'broken by a breaking change', 'broken by breaking changes') + ', ' +
      plural(counts.safe, 'changed safely', 'changed safely') + ', ' + plural(counts.quiet, 'unchanged', 'unchanged') + '.');
  }

  function rowOf(index) {
    for (var i = 0; i < state.rows.length; i++) {
      if (state.rows[i].changes && state.rows[i].changes.indexOf(index) >= 0) return state.rows[i];
    }
    return null;
  }

  function roving() {
    var buttons = el.rows.querySelectorAll('button.ct-row');
    var target = state.selectedRow && state.selectedRow.el && state.selectedRow.el.tagName === 'BUTTON' ? state.selectedRow.el : buttons[0];
    buttons.forEach(function (b) { b.tabIndex = b === target ? 0 : -1; });
  }

  /* ── Wires ───────────────────────────────────────────────────────────── */

  var anim = { t: 0, last: 0, visible: false };
  var wires = P.canvas2d(el.canvas, drawWires);

  function easeOut(k) { return 1 - Math.pow(1 - k, 3); }
  function dirsOf(row) { return row.flow === 'right' ? [1] : row.flow === 'left' ? [-1] : [1, -1]; }

  // Where everything sits, in canvas pixels, read from the laid-out rows.
  function measure() {
    var box = el.canvas.getBoundingClientRect();
    if (!box.width) return null;
    var rows = state.rows, probe = null;
    for (var i = 0; i < rows.length && !probe; i++) if (rows[i].oldEl) probe = rows[i];
    if (!probe) return null;
    var o = probe.oldEl.getBoundingClientRect(), n = probe.newEl.getBoundingClientRect();
    var m = { xL: Math.round(o.right - box.left) - 7.5, xR: Math.round(n.left - box.left) + 7.5,
      top: Infinity, bottom: -Infinity, rows: [], gaps: [] };
    m.xM = Math.round((m.xL + m.xR) / 2) + 0.5;
    m.span = m.xR - m.xL;
    // A pulse crosses a long wire in about a second and a short one quicker.
    m.flowMs = Math.max(480, Math.min(1000, m.span * 3.6));
    function gapFor(node) {
      var r = node.getBoundingClientRect();
      if (r.width && r.left - box.left < m.xM + 3 && r.right - box.left > m.xM - 3) {
        m.gaps.push([r.top - box.top - 4, r.bottom - box.top + 4]);
      }
    }
    rows.forEach(function (row) {
      if (!row.el) return;
      if (!row.oldEl) {
        // Words written across the release line keep it from running through them.
        Array.prototype.forEach.call(row.el.children.length ? row.el.children : [row.el], gapFor);
        return;
      }
      var anchor = row.oldEl.classList.contains('is-empty') ? row.newEl : row.oldEl;
      var r = anchor.getBoundingClientRect(), rb = row.el.getBoundingClientRect();
      var g = { row: row, y: Math.round(r.top - box.top + r.height / 2) + 0.5, cutL: m.xM - 7, cutR: m.xM + 7 };
      m.top = Math.min(m.top, rb.top - box.top);
      m.bottom = Math.max(m.bottom, rb.bottom - box.top);
      if (row.labelEl) {
        var lb = row.labelEl.getBoundingClientRect();
        // A cut opens around its words when they sit on the wire (wide
        // screens); on a phone they are under the row and the cut is narrow.
        if (lb.top - box.top < g.y && lb.bottom - box.top > g.y && (row.state === 'breaking' || row.shape !== 'pair')) {
          g.cutL = Math.round(lb.left - box.left) - 6.5;
          g.cutR = Math.round(lb.right - box.left) + 6.5;
        }
        if (!row.pending) gapFor(row.labelEl);
      }
      m.rows.push(g);
    });
    m.gaps.sort(function (a, b) { return a[0] - b[0]; });
    return m;
  }

  // The release line: what crosses it is what clients built for v1.2.0 meet.
  function releaseLine(ctx, m, h) {
    var from = Math.max(0, m.top), end = Math.min(h, m.bottom);
    ctx.save();
    ctx.setLineDash([2, 5]);
    ctx.strokeStyle = RELEASE;
    ctx.lineWidth = 1;
    ctx.beginPath();
    m.gaps.forEach(function (gap) {
      if (gap[1] < from || gap[0] > end) return;
      if (gap[0] > from) { ctx.moveTo(m.xM, from); ctx.lineTo(m.xM, gap[0]); }
      from = Math.max(from, gap[1]);
    });
    if (end > from) { ctx.moveTo(m.xM, from); ctx.lineTo(m.xM, end); }
    ctx.stroke();
    ctx.restore();
  }

  // A socket is a ring; on a row that changed it is lit, like a lamp.
  function socket(ctx, x, y, color, lit) {
    ctx.beginPath();
    ctx.arc(x, y, 4, 0, Math.PI * 2);
    ctx.fillStyle = C.night;
    ctx.fill();
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = color;
    ctx.stroke();
    if (lit) {
      ctx.beginPath();
      ctx.arc(x, y, 2, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
    }
  }
  // Nothing on this side: an empty, dashed socket.
  function emptySocket(ctx, x, y) {
    ctx.save();
    ctx.setLineDash([2, 2.3]);
    ctx.beginPath();
    ctx.arc(x, y, 3.6, 0, Math.PI * 2);
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(199, 211, 255, 0.38)';
    ctx.stroke();
    ctx.restore();
  }
  // The end of a cut wire: a short bar across it.
  function cutEnd(ctx, x, y) {
    ctx.beginPath();
    ctx.moveTo(x, y - 5);
    ctx.lineTo(x, y + 5);
    ctx.stroke();
  }
  // A wire that ends because the other side has nothing: a small round end.
  function plainEnd(ctx, x, y, color) {
    ctx.beginPath();
    ctx.arc(x, y, 2.3, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
  }
  function chevron(ctx, x, y, d) {
    ctx.beginPath();
    ctx.moveTo(x - 2.6 * d, y - 3.4);
    ctx.lineTo(x + 1.6 * d, y);
    ctx.lineTo(x - 2.6 * d, y + 3.4);
    ctx.stroke();
  }

  function drawRow(ctx, m, g) {
    var row = g.row, y = g.y, xL = m.xL, xR = m.xR;
    var lit = row.state !== 'quiet';
    var color = row.state === 'breaking' ? C.red : row.state === 'safe' ? C.green : QUIET;
    var sel = row === state.selectedRow, hover = row === state.hoverRow;
    var run = row.type === 'run';
    var whole = run || (row.shape === 'pair' && row.state !== 'breaking');
    ctx.save();
    ctx.lineCap = 'round';
    ctx.strokeStyle = color;
    ctx.lineWidth = !lit ? 1 : sel ? 2.6 : hover ? 2.2 : 1.7;
    if (lit) { ctx.shadowColor = color; ctx.shadowBlur = sel ? 16 : 7; }
    ctx.beginPath();
    if (run) {
      [-3, 0, 3].forEach(function (dy) { ctx.moveTo(xL, y + dy); ctx.lineTo(xR, y + dy); });
    } else if (whole) {
      ctx.moveTo(xL, y); ctx.lineTo(xR, y);
    } else {
      if (row.old) { ctx.moveTo(xL, y); ctx.lineTo(g.cutL, y); }
      if (row.new) { ctx.moveTo(g.cutR, y); ctx.lineTo(xR, y); }
    }
    ctx.stroke();
    if (!whole) {
      if (row.state === 'breaking') {
        ctx.lineWidth = Math.max(1.7, ctx.lineWidth);
        if (row.old) cutEnd(ctx, g.cutL, y);
        if (row.new) cutEnd(ctx, g.cutR, y);
      } else {
        if (row.old) plainEnd(ctx, g.cutL, y, color);
        if (row.new) plainEnd(ctx, g.cutR, y, color);
      }
    }
    ctx.shadowBlur = 0;
    // One mark on each side that sends, pointing the way data goes.
    ctx.lineWidth = 1.3;
    ctx.strokeStyle = lit ? color : QUIET_MARK;
    dirsOf(row).forEach(function (d) {
      var side = d === 1 ? 'old' : 'new';
      if (!run && !row[side]) return;
      var a = d === 1 ? xL : xR, b = whole ? m.xM : d === 1 ? g.cutL : g.cutR;
      if (Math.abs(b - a) < 30) return;
      chevron(ctx, Math.round((a + b) / 2) + 0.5, y, d);
    });
    if (!run) {
      if (row.old) socket(ctx, xL, y, lit ? color : C.dim, lit); else emptySocket(ctx, xL, y);
      if (row.new) socket(ctx, xR, y, lit ? color : C.dim, lit); else emptySocket(ctx, xR, y);
    }
    ctx.restore();
  }

  /* A pulse: data leaving the side that sends it. It runs from that side's
     socket toward the other and stops where the wire ends: at a cut, or at
     the release line when the other side has nothing. When nothing on the
     sending side exists (a field only v1.3.0 has, in a request), there is no
     pulse, and the cut answers at the moment one would have reached it. */

  // The pulse: a bright head with a tail behind it, drawn in light, or in
  // green once it has crossed the release line on a wire that changed safely.
  // Its core stays near-white so it reads on a lit wire as well as a quiet one.
  function pulse(ctx, x, y, d, from, color) {
    var tail = Math.min(64, Math.abs(x - from));
    var rgb = color === C.green ? '78, 230, 160' : '238, 242, 255';
    ctx.save();
    ctx.lineCap = 'round';
    ctx.shadowColor = color;
    if (tail > 1) {
      var grad = ctx.createLinearGradient(x - d * tail, y, x, y);
      grad.addColorStop(0, 'rgba(' + rgb + ', 0)');
      grad.addColorStop(1, 'rgba(' + rgb + ', 0.95)');
      ctx.strokeStyle = grad;
      ctx.lineWidth = 2.6;
      ctx.shadowBlur = 8;
      ctx.beginPath();
      ctx.moveTo(x - d * tail, y);
      ctx.lineTo(x, y);
      ctx.stroke();
    }
    ctx.shadowBlur = 16;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, y, 3.3, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.fillStyle = C.trace;
    ctx.beginPath();
    ctx.arc(x, y, 1.6, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
  // Where a pulse meets the end of its wire, the end snaps: a cut's bar
  // flashes long and bright in the verdict's colour, with the last stretch of
  // wire, and settles back; an open end lights the same way. It all stays on
  // the wire's own line, clear of the words written beside the cut. `d` is
  // the way the pulse was travelling (0 when nothing was sent).
  function snap(ctx, x, y, age, color, bar, d) {
    if (age < 0) return true;
    if (age >= FLASH_MS) return false;
    var e = 1 - easeOut(age / FLASH_MS);
    ctx.save();
    ctx.globalAlpha = e;
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.shadowColor = color;
    ctx.shadowBlur = 16 * e;
    ctx.lineCap = 'round';
    ctx.beginPath();
    if (bar) {
      ctx.lineWidth = 1.7 + 1.5 * e;
      ctx.moveTo(x, y - 5 - 6 * e);
      ctx.lineTo(x, y + 5 + 6 * e);
      if (d) { ctx.moveTo(x - d * 18, y); ctx.lineTo(x, y); }
      ctx.stroke();
    } else {
      ctx.arc(x, y, 2.3 + 2.4 * e, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
    return true;
  }
  // A safe change: the release line lights green where the pulse crosses it.
  function cross(ctx, x, y, age) {
    if (age < 0) return true;
    if (age >= FLASH_MS) return false;
    var e = 1 - easeOut(age / FLASH_MS);
    ctx.save();
    ctx.globalAlpha = e;
    ctx.strokeStyle = C.green;
    ctx.shadowColor = C.green;
    ctx.shadowBlur = 12 * e;
    ctx.lineWidth = 1.6;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(x, y - 7);
    ctx.lineTo(x, y + 7);
    ctx.stroke();
    ctx.restore();
    return true;
  }
  // The pulse arriving: the receiving socket lights for a moment.
  function glow(ctx, x, y, age, color) {
    if (age < 0) return true;
    if (age >= GLOW_MS) return false;
    var k = age / GLOW_MS;
    ctx.save();
    ctx.globalAlpha = 1 - k;
    ctx.fillStyle = color;
    ctx.shadowColor = color;
    ctx.shadowBlur = 14;
    ctx.beginPath();
    ctx.arc(x, y, 3.3, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return true;
  }

  function reveal(row) {
    if (!row.pending) return;
    row.pending = false;
    if (row.labelEl) row.labelEl.classList.remove('is-pending');
  }

  // Draws a row's pulses at time t; returns true while anything still moves.
  function drawFlow(ctx, m, g, t) {
    var row = g.row;
    if (row.flowAt == null) return false;
    var dt = t - row.flowAt;
    if (dt < 0) return true;
    var speed = m.span / m.flowMs, y = g.y, run = row.type === 'run';
    var verdict = row.state === 'breaking' ? C.red : C.green;
    var cut = row.state === 'breaking';  // its ends are bars; a safe stub ends round
    var active = false, shown = Infinity;
    dirsOf(row).forEach(function (d) {
      var side = d === 1 ? 'old' : 'new', other = d === 1 ? 'new' : 'old';
      var from = d === 1 ? m.xL : m.xR;
      if (!run && !row[side]) {
        var at = m.flowMs / 2;
        shown = Math.min(shown, at);
        if (snap(ctx, d === 1 ? g.cutR : g.cutL, y, dt - at, verdict, cut, 0)) active = true;
        return;
      }
      var through = run || (row.state !== 'breaking' && !!row[other]);
      var stop = through ? (d === 1 ? m.xR : m.xL) : (d === 1 ? g.cutL : g.cutR);
      var tEnd = Math.abs(stop - from) / speed, tCross = Math.abs(m.xM - from) / speed;
      shown = Math.min(shown, through ? tCross : tEnd);
      if (dt < tEnd) {
        active = true;
        var passed = row.state === 'safe' && through && dt >= tCross;
        pulse(ctx, from + d * speed * dt, y, d, from, passed ? C.green : C.trace);
      }
      if (through) {
        if (row.state === 'safe' && cross(ctx, m.xM, y, dt - tCross)) active = true;
        if (glow(ctx, stop, y, dt - tEnd, row.state === 'safe' ? C.green : C.trace)) active = true;
      } else if (snap(ctx, stop, y, dt - tEnd, verdict, cut, d)) {
        active = true;
      }
    });
    if (dt >= shown) reveal(row);
    if (!active) { row.flowAt = null; reveal(row); }
    return active;
  }

  // Reduced motion, even when asked for after the page loaded: the end state at once.
  function finishMotion() {
    state.rows.forEach(function (row) { row.flowAt = null; reveal(row); });
  }

  function drawWires(ctx, w, h) {
    if (!state.rows.length) return;
    if (P.reducedMotion) finishMotion();
    var now = performance.now();
    if (anim.visible) { anim.t += anim.last ? Math.min(50, now - anim.last) : 0; anim.last = now; } else anim.last = 0;
    var m = measure();
    if (!m) return;
    releaseLine(ctx, m, h);
    m.rows.forEach(function (g) { drawRow(ctx, m, g); });
    var busy = false;
    m.rows.forEach(function (g) { if (drawFlow(ctx, m, g, anim.t)) busy = true; });
    if (busy && anim.visible) wires.redraw();
    else anim.last = 0;
  }

  P.whileVisible(el.board, function (visible) {
    anim.visible = visible;
    anim.last = 0;
    if (visible) wires.redraw();
  });
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { wires.redraw(); });

  // The first pass waits until the board is well inside the window, so the
  // pulses run where someone can see them.
  var pass = { seen: false, waiting: false };
  function firstPass() {
    if (!pass.seen) { pass.waiting = true; return; }
    pass.waiting = false;
    if (P.reducedMotion) { finishMotion(); wires.redraw(); return; }
    var wired = state.rows.filter(function (row) { return row.el && row.oldEl; });
    var step = stagger(wired.length);
    wired.forEach(function (row, k) { row.flowAt = anim.t + 120 + k * step; });
    wires.redraw();
  }
  // Rows start one after another, but a long board still finishes in a couple of seconds.
  function stagger(count) { return Math.min(STAGGER_MS, 1800 / Math.max(1, count)); }
  P.onVisible(el.board, function () {
    pass.seen = true;
    if (pass.waiting) firstPass();
  }, '0px 0px -28% 0px');

  /* ── Selection: board, list, inspector and spec together ─────────────── */

  function select(index, how) {
    var diff = state.diff;
    if (!diff || index == null || index < 0 || index >= diff.changes.length) index = -1;
    if (index >= 0) state.settled = null;
    state.selected = index;
    state.selectedRow = index >= 0 ? rowOf(index) : null;
    state.rows.forEach(function (row) {
      if (!row.el || row.el.tagName !== 'BUTTON') return;
      var on = row === state.selectedRow;
      row.el.classList.toggle('is-selected', on);
      row.el.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    roving();
    el.list.querySelectorAll('[data-change]').forEach(function (b) {
      b.setAttribute('aria-pressed', +b.dataset.change === index ? 'true' : 'false');
    });
    renderDetail();
    if (index >= 0 && how) {
      var change = diff.changes[index];
      var fresh = !state.stale && editors.new.value() === state.diffedText;
      var view = change.new_line && fresh ? (state.view === 'old' && change.old_line ? 'old' : 'new') : 'old';
      if (view === 'old' && !change.old_line) view = 'new';
      setView(view);
      var line = view === 'old' ? change.old_line : change.new_line;
      if (line) editors[view].reveal(line);
    }
    markSpecs();
    // Answering the visitor: the selected wire carries its pulse again, if the
    // board is where they can see it (not saved up for when they scroll back).
    if (state.selectedRow && (how === 'click' || how === 'key' || how === 'list') && !P.reducedMotion && anim.visible) {
      state.selectedRow.flowAt = anim.t;
    }
    if (how === 'key' && state.selectedRow && state.selectedRow.el) state.selectedRow.el.focus();
    wires.redraw();
  }

  function renderDetail() {
    var diff = state.diff;
    if (!diff) { el.detail.innerHTML = ''; return; }
    if (state.selected < 0 && state.settled) {
      el.detail.innerHTML = '<p class="ct-detail-head"><code class="ct-detail-target">' + P.esc(state.settled.target) +
        '</code><span class="ct-detail-verdict">' + (state.settled.gone ? 'Gone from your edit' : 'No change left') + '</span></p>' +
        '<p class="ct-detail-what">' + (state.settled.gone
          ? 'Neither version has it now, so it has no wire.'
          : 'In your edit it matches ' + P.esc(nameOf('old')) + ' again, so its wire is whole.') + '</p>';
      return;
    }
    if (state.selected < 0) {
      el.detail.innerHTML = '<p class="ct-detail-empty">' + (diff.changes.length
        ? 'Select a row, a wire or a change to see what it does to a client built for ' + P.esc(nameOf('old')) + '.'
        : 'Nothing to select: both versions have the same endpoints, schemas and fields.') + '</p>';
      return;
    }
    var c = diff.changes[state.selected];
    var fresh = !state.stale && editors.new.value() === state.diffedText;
    var jumps = [];
    if (c.old_line) jumps.push([ 'old', c.old_line, nameOf('old') ]);
    if (c.new_line && fresh) jumps.push([ 'new', c.new_line, nameOf('new') ]);
    el.detail.innerHTML =
      '<p class="ct-detail-head"><code class="ct-detail-target">' + P.esc(c.target) + '</code>' +
      '<span class="ct-detail-verdict ' + (c.severity === 'breaking' ? 'is-fail' : 'is-pass') + '">' +
      cap(P.esc(verdictFor(c))) + '</span></p>' +
      '<p class="ct-detail-what">' + P.esc(whatSentence(c)) + '</p>' +
      '<p class="ct-detail-impact">' + P.esc(c.impact) + '</p>' +
      (jumps.length ? '<p class="ct-detail-lines">' + jumps.map(function (j) {
        return '<button type="button" class="link-btn" data-goto="' + j[0] + '" data-line="' + j[1] + '">Show line ' +
          j[1] + ' of ' + P.esc(j[2]) + '</button>';
      }).join('') + '</p>' : '');
  }

  function setView(view) {
    state.view = view;
    P.pressed(el.specPick, '[data-spec]', el.specPick.querySelector('[data-spec="' + view + '"]'));
    rove(el.specPick);
    editors.old.root.hidden = view !== 'old';
    editors.new.root.hidden = view !== 'new';
    editors[view].follow();
  }

  // Tint the lines each change sits on, in both specs, when the text on
  // screen is the text that was compared.
  function markSpecs(errorLine) {
    var diff = state.diff;
    var marks = { old: {}, new: {} };
    var fresh = editors.new.value() === state.diffedText;
    if (diff) {
      diff.changes.forEach(function (c, i) {
        var tone = c.severity === 'breaking' ? 'is-breaking' : 'is-safe';
        var sel = i === state.selected ? ' is-sel' : '';
        if (c.old_line && (!marks.old[c.old_line] || sel)) marks.old[c.old_line] = tone + sel;
        if (fresh && c.new_line && (!marks.new[c.new_line] || sel)) marks.new[c.new_line] = tone + sel;
      });
    }
    if (errorLine) {
      marks.new = {};
      marks.new[errorLine] = 'is-error';
    }
    editors.old.mark(marks.old, [], {});
    if (fresh || errorLine) editors.new.mark(marks.new, [], {});
  }

  /* ── The verdict and the list ────────────────────────────────────────── */

  // The verdict, and the two counts it rests on, as numbers big enough to read across a room.
  function renderVerdict() {
    var diff = state.diff, n = diff.changes.length, b = diff.breaking_count, s = diff.non_breaking_count;
    var yours = state.edited != null ? ' in your edit' : '';
    var verdict = b ? 'Block the release' : 'Safe to release';
    var word = '<p class="ct-word ' + (b ? 'is-fail' : 'is-pass') + '">' + verdict + '</p>';
    if (!n) {
      el.verdict.innerHTML = word + '<p class="ct-verdict-text">No differences in endpoints, schemas or fields' + yours + '.</p>';
      announce(verdict + ': no differences in endpoints, schemas or fields' + yours + '.');
      return;
    }
    var breaks = 'of ' + plural(n, 'change', 'changes') + yours + (b === 1 ? ' breaks' : ' break') +
      ' clients built for ' + nameOf('old');
    var safe = (s === 1 ? 'is' : 'are') + ' safe for them';
    el.verdict.innerHTML = word + '<div class="ct-figures">' +
      '<p class="ct-figure' + (b ? ' is-fail' : '') + '"><b>' + P.num(b) + '</b><span>' + P.esc(breaks) + '</span></p>' +
      '<p class="ct-figure' + (s ? ' is-pass' : '') + '"><b>' + P.num(s) + '</b><span>' + safe + '</span></p>' +
      '</div>';
    announce(verdict + ': ' + P.num(b) + ' ' + breaks + ', ' + P.num(s) + ' ' + safe + '.');
  }

  function renderList() {
    var diff = state.diff;
    var shown = [];
    diff.changes.forEach(function (c, i) { if (state.filter === 'all' || c.severity === state.filter) shown.push(i); });
    var counts = { all: diff.changes.length, breaking: diff.breaking_count, 'non-breaking': diff.non_breaking_count };
    el.filters.querySelectorAll('[data-filter]').forEach(function (b) {
      var key = b.getAttribute('data-filter');
      b.innerHTML = { all: 'All', breaking: 'Breaking', 'non-breaking': 'Safe' }[key] + ' <span class="ct-count">' + P.num(counts[key]) + '</span>';
    });
    var frag = document.createDocumentFragment();
    if (!shown.length) {
      var empty = document.createElement('li');
      empty.className = 'empty';
      empty.textContent = state.filter === 'breaking' ? 'No change breaks a client.'
        : state.filter === 'non-breaking' ? 'No safe changes.' : 'No differences in endpoints, schemas or fields.';
      frag.appendChild(empty);
    }
    shown.slice(0, MAX_ITEMS).forEach(function (i) {
      var c = diff.changes[i];
      var li = document.createElement('li');
      li.innerHTML = '<button type="button" class="ct-item is-' + (c.severity === 'breaking' ? 'breaking' : 'safe') +
        '" data-change="' + i + '" aria-pressed="' + (i === state.selected ? 'true' : 'false') + '">' +
        '<span class="ct-item-verdict">' + cap(P.esc(verdictFor(c))) + '</span>' +
        '<span class="ct-item-target">' + P.esc(c.target) + '</span>' +
        '<span class="ct-item-detail">' + cap(P.esc(whatChanged(c))) + '</span>' +
        '<span class="ct-item-impact">' + P.esc(c.impact) + '</span></button>';
      frag.appendChild(li);
    });
    if (shown.length > MAX_ITEMS) {
      var more = document.createElement('li');
      more.className = 'ct-more';
      more.textContent = plural(shown.length - MAX_ITEMS, 'more change is', 'more changes are') + ' not listed.';
      frag.appendChild(more);
    }
    el.list.replaceChildren(frag);
  }

  /* ── Putting a diff on screen ────────────────────────────────────────── */

  function signature(row) {
    return row.type + '|' + row.key + '|' + row.state + '|' + row.shape + '|' + row.flow + '|' +
      (row.changes && row.changes.length ? rowWords(row).what : '');
  }

  function preferred(diff) {
    var order = [
      function (c) { return c.severity === 'breaking' && c.kind === 'type_change'; },
      function (c) { return c.severity === 'breaking' && c.new_line; },
      function (c) { return c.severity === 'breaking'; },
      function () { return true; },
    ];
    for (var k = 0; k < order.length; k++) {
      for (var i = 0; i < diff.changes.length; i++) if (order[k](diff.changes[i])) return i;
    }
    return -1;
  }

  // After a new comparison the selection stays on the same change, or on its
  // row. A field of a schema added or removed whole has no row of its own, so
  // its schema's change stands for it, and the other way round. If an edit
  // took every change off the row, the inspector says what became of it.
  function reselect(diff, was) {
    var key = was ? rowKey(was) : state.settled ? state.settled.key : null;
    var target = was ? was.target : state.settled ? state.settled.target : null;
    var schema = was ? was.schema : state.settled ? state.settled.schema : null;
    state.settled = null;
    if (!key) return -1;
    function find(test) {
      for (var i = 0; i < diff.changes.length; i++) if (test(diff.changes[i])) return i;
      return -1;
    }
    var index = find(function (c) { return rowKey(c) === key && (!was || c.kind === was.kind); });
    if (index < 0) index = find(function (c) { return rowKey(c) === key; });
    if (index < 0 && schema != null && key.charAt(0) === 'f') {
      index = find(function (c) { return c.schema === schema && c.field == null; });
    }
    if (index < 0 && schema != null && key.charAt(0) === 's') {
      index = find(function (c) { return c.schema === schema && c.severity === 'breaking'; });
      if (index < 0) index = find(function (c) { return c.schema === schema; });
    }
    if (index < 0 && state.edited == null) return preferred(diff);
    if (index < 0) {
      var where = state.rows.keys[key];
      if (!where || (where.old && where.new)) state.settled = { key: key, target: target, schema: schema, gone: !where };
    }
    return index;
  }

  function apply(diff, first) {
    var before = {};
    var was = state.diff && state.selected >= 0 ? state.diff.changes[state.selected] : null;
    if (state.diff) state.rows.forEach(function (row) { if (row.type !== 'section' && row.type !== 'more') before[signature(row)] = true; });
    state.diff = diff;
    state.rows = buildRows(diff);
    var motion = !P.reducedMotion;
    var wired = state.rows.filter(function (row) { return row.type !== 'section' && row.type !== 'more'; });
    // After an edit, only the wires that changed carry a pulse.
    var moved = first ? [] : wired.filter(function (row) { return !before[signature(row)]; });
    var step = stagger(moved.length);
    state.rows.forEach(function (row) { row.flowAt = null; row.pending = false; });
    if (motion) {
      if (first) wired.forEach(function (row) { row.pending = row.changes.length > 0; });
      moved.forEach(function (row, k) {
        row.flowAt = anim.t + k * step;
        row.pending = row.changes.length > 0;
      });
    }
    renderBoard();
    renderVerdict();
    renderList();
    select(first ? preferred(diff) : reselect(diff, was), first ? 'load' : null);
    if (first && motion) firstPass();
    wires.redraw();
  }

  // While the editor holds something that could not be compared, everything
  // drawn from the last comparison is dimmed and says so.
  function setStale(message) {
    state.stale = !!message;
    el.board.classList.toggle('is-stale', state.stale);
    el.changes.classList.toggle('is-stale', state.stale);
    el.detail.classList.toggle('is-stale', state.stale);
    el.stale.hidden = !state.stale;
    el.stale.textContent = message || '';
  }

  /* ── Editing v1.3.0 ──────────────────────────────────────────────────── */

  function onSpecInput() {
    clearTimeout(state.editTimer);
    clearTimeout(state.retryTimer);
    state.editTimer = setTimeout(rediff, EDIT_WAIT_MS);
  }

  function editFailed(message, error, atLine) {
    var yaml = /^YAML error on line (\d+): ([\s\S]*)$/.exec(message || '');
    var line = atLine || (yaml ? +yaml[1] : null);
    var text = yaml ? 'Line ' + yaml[1] + ' of your edit is not valid YAML: ' + yamlWords(yaml[2]) + '.' : message;
    state.editReadable = false;
    contractChoice();
    el.verdict.innerHTML = '<p class="ct-word is-plain">Cannot compare yet</p><p class="ct-verdict-text">' + P.esc(text) + '</p>';
    announce('Cannot compare yet. ' + text);
    el.specNote.textContent = text + (yaml ? ' Fix it and the comparison runs again.' : '');
    el.specNote.classList.add('is-error');
    setStale('The board still shows the last comparison that worked, from before this edit.');
    renderDetail();
    markSpecs(line);
    if (line && !editors.new.shows(line)) editors.new.reveal(line);
    setStatus('diff', 'error', error && error.offline ? 'Server unreachable'
      : error && error.status === 429 ? 'Waiting to compare' : 'Your edit has an error');
  }

  function rediff() {
    clearTimeout(state.retryTimer);
    var text = editors.new.value();
    var original = text === state.data.new_spec;
    state.edited = original ? null : text;
    el.reset.hidden = original;
    contractChoice();
    state.editSeq++;
    if (original) { settle(state.data, text); return; }
    if (!text.trim()) { editFailed('The editor is empty. Type or paste an OpenAPI spec, or reset to v1.3.0.'); return; }
    if (bytes(text) > MAX_SPEC) { editFailed('Your edit is longer than the 50 KB this demo accepts. Shorten it and the comparison runs again.'); return; }
    var wait = budgetWait();
    if (wait) {
      var seconds = Math.ceil(wait / 1000);
      setStatus('diff', 'loading', 'Comparing in ' + seconds + ' s');
      setStale('The board shows the comparison before your latest edit, which is compared in ' + seconds + ' s.');
      el.specNote.classList.remove('is-error');
      el.specNote.textContent = 'The demo compares up to 40 edits a minute, so this one waits ' + seconds + ' s.';
      state.retryTimer = setTimeout(rediff, wait);
      return;
    }
    spend();
    var mine = state.editSeq;
    setStatus('diff', 'loading', 'Comparing your edit…');
    P.post('/api/contract/edit', { spec: text }).then(function (diff) {
      if (mine !== state.editSeq) return;
      if (diff.status === 'INVALID') { editFailed(diff.error, null, diff.line); return; }
      if (diff.status === 'ERROR' || !diff.sides) throw new Error(diff.error || 'The comparison failed on the server.');
      settle(diff, text);
    }).catch(function (error) {
      if (mine !== state.editSeq) return;
      if (error.status === 429) {
        var wait = /(\d+) s/.exec(error.message);
        var seconds = wait ? +wait[1] : 20;
        editFailed('Too many edits compared in a minute. Comparing this one again in ' + seconds + ' s.', error);
        state.retryTimer = setTimeout(rediff, seconds * 1000 + 250);
        return;
      }
      editFailed(error.offline
        ? 'The demo server is unreachable, so your edit cannot be compared. Try again in a moment.'
        : error.message, error);
    });
  }

  function settle(diff, text) {
    state.diffedText = text;
    state.editReadable = true;
    contractChoice();
    setStale('');
    el.specNote.classList.remove('is-error');
    apply(diff, false);
    el.specNote.textContent = state.edited != null ? 'The server compared your edit with ' + nameOf('old') + '.' : SPEC_NOTE;
    setStatus('diff', 'live', (state.edited != null ? 'Your edit compared in ' : 'Compared on the server in ') + P.ms(diff.elapsed_ms));
  }

  /* ── Validate a response ─────────────────────────────────────────────── */

  var check = { seq: 0, timer: 0, retry: 0, version: 'new', started: false, against: null, result: null, text: null, focus: -1 };

  function sampleBody() { return JSON.stringify(state.data.sample_response, null, 2); }

  // "Your edit" is a contract to check against only while the edit can be read.
  function contractChoice() {
    var edited = el.contract.querySelector('[data-version="edited"]');
    edited.disabled = state.edited == null || !state.editReadable;
    if (edited.disabled && check.version === 'edited') {
      check.version = 'new';
      P.pressed(el.contract, '[data-version]', el.contract.querySelector('[data-version="new"]'));
      rove(el.contract);
    }
  }

  function against() {
    if (check.version === 'old') return state.data.old_spec;
    if (check.version === 'edited') return state.edited;
    return null;
  }

  function onBodyInput() {
    el.bodyReset.hidden = editors.body.value() === sampleBody();
    clearTimeout(check.timer);
    clearTimeout(check.retry);
    check.timer = setTimeout(runCheck, BODY_WAIT_MS);
    el.result.classList.add('is-busy');
  }

  function checkFailed(message, error, line, label) {
    if (!line) {
      var json = /not valid JSON \(line (\d+), column \d+\)/.exec(message);
      line = json ? +json[1] : null;
    }
    // Marks left from an earlier check belong to a result that is no longer
    // shown (often against another contract), so they go with it.
    var marks = {};
    if (line) marks[line] = 'is-error';
    editors.body.mark(marks, [], {});
    if (line && !editors.body.shows(line)) editors.body.reveal(line);
    el.result.classList.remove('is-busy');
    el.result.innerHTML = '<p class="error-box">' + P.esc(message) + '</p>';
    announce(message);
    setStatus('validate', 'error', error && error.offline ? 'Server unreachable'
      : error && error.status === 429 ? 'Waiting to check' : label || 'Check failed');
  }

  function runCheck() {
    if (!state.data) return;
    clearTimeout(check.timer);
    clearTimeout(check.retry);
    check.started = true;
    check.seq++;  // whatever this check decides, an answer still on its way is stale
    var text = editors.body.value();
    var spec = against();
    check.against = check.version + '|' + (spec || '');
    if (!text.trim()) { checkFailed('The body is empty. Paste a JSON response, or reset the body.', null, null, 'The body is empty'); return; }
    if (bytes(text) > MAX_BODY) {
      checkFailed('The body is longer than the 20 KB this demo accepts. Shorten it and it is checked again.', null, null, 'The body is too long');
      return;
    }
    // A body that is not JSON never reaches the contract; say where it breaks without a round trip.
    try {
      JSON.parse(text);
    } catch (error) {
      var fault = jsonFault(error, text);
      check.result = null;
      checkFailed('The body is not valid JSON' + (fault.line ? ' at line ' + fault.line + ', column ' + fault.column : '') +
        ': ' + fault.reason + '. Fix it and the body is checked again.', null, fault.line, 'The body is not valid JSON');
      return;
    }
    // An edit that cannot be a contract is explained without sending a check the
    // server must refuse: the comparison of the edit already said whether it has
    // the operation and whether its response schema can be applied.
    if (check.version === 'edited' && state.diffedText === state.edited && state.diff && state.diff.sides) {
      var has = (state.diff.sides.new.endpoints || []).some(function (e) { return e.method === 'GET' && e.path === '/orders/{order_id}'; });
      var problem = state.diff.validation && state.diff.validation.problem;
      if (!has || problem) {
        check.result = null;
        checkFailed(!has
          ? 'Your edit has no GET /orders/{order_id}, so it has no response contract to check this body against. Choose v1.3.0 or v1.2.0, or put the operation back in your edit.'
          : 'Your edit cannot be the contract for this check. ' + problem + ' Choose v1.3.0 or v1.2.0, or fix your edit.',
          null, null, 'No contract to check against');
        return;
      }
    }
    var wait = budgetWait();
    if (wait) {
      el.result.classList.add('is-busy');
      setStatus('validate', 'loading', 'Checking in ' + Math.ceil(wait / 1000) + ' s');
      check.retry = setTimeout(runCheck, wait);
      return;
    }
    spend();
    var payload = { body: text };
    if (spec != null) payload.spec = spec;
    var mine = check.seq;
    el.result.classList.add('is-busy');
    setStatus('validate', 'loading', 'Checking the body…');
    P.post('/api/contract/validate', payload).then(function (r) {
      if (mine !== check.seq) return;
      if (r.status === 'ERROR') throw new Error(r.error || 'Validation is unavailable right now.');
      check.result = r;
      check.text = text;
      check.focus = -1;
      showCheck();
      setStatus('validate', 'live', 'Checked in ' + P.ms(r.elapsed_ms));
    }).catch(function (error) {
      if (mine !== check.seq) return;
      if (error.status === 429) {
        var wait = /(\d+) s/.exec(error.message);
        var seconds = wait ? +wait[1] : 20;
        checkFailed('Too many checks in a minute. Checking this body again in ' + seconds + ' s.', error);
        check.retry = setTimeout(runCheck, seconds * 1000 + 250);
        return;
      }
      var message = error.offline ? 'The demo server is unreachable, so the body cannot be checked. Try again in a moment.'
        : check.version === 'edited' && !/JSON|body/i.test(error.message)
          ? 'Your edit cannot be used as the contract: ' + error.message + ' Choose v1.3.0 or v1.2.0, or fix your edit.'
          : error.message + (/not valid JSON/.test(error.message) ? ' Fix it and the body is checked again.' : '');
      checkFailed(message, error);
    });
  }

  function lastName(v) {
    var path = v.path || String(v.field_name).split('.');
    return String(path[path.length - 1]);
  }

  function noteText(v) {
    if (v.actual_type === 'missing') return lastName(v) + ' is missing';
    if (v.rule === 'type' || v.expected_type !== v.actual_type) return 'expected ' + v.expected_type + ', got ' + v.actual_type;
    if (v.rule === 'enum') return 'not an allowed value';
    return v.message || 'does not match the contract';
  }

  function whatWrong(v) {
    if (v.actual_type === 'missing') return 'Missing. The contract requires it, as <code>' + P.esc(v.expected_type) + '</code>.';
    if (v.rule === 'type' || v.expected_type !== v.actual_type) {
      return 'The contract says <code>' + P.esc(v.expected_type) + '</code>; the response has <code>' + P.esc(v.actual_type) + '</code>.';
    }
    return v.message ? 'The value breaks a rule of the contract: ' + P.esc(v.message) + '.' : 'The value breaks a rule of the contract.';
  }

  function markBody() {
    var r = check.result, text = check.text;
    if (!r || editors.body.value() !== text) return;
    var lines = {}, ranges = [], notes = {}, missing = {};
    r.violations.forEach(function (v, i) {
      var at = v.at;
      if (!at) return;
      var tone = v.breaking_change ? 'is-breaking' : 'is-minor';
      var focus = i === check.focus ? ' is-focus' : '';
      if (lines[at.line] !== 'is-breaking') lines[at.line] = tone;
      if (at.missing) {
        (missing[at.line] = missing[at.line] || []).push(lastName(v));
        return;
      }
      if (at.key) ranges.push({ start: at.key[0], end: at.key[1], cls: 'ct-mk is-key ' + tone + focus });
      if (at.value) {
        var opener = text.charAt(at.value[0]);
        if (opener === '{' || opener === '[') {
          if (!at.key) ranges.push({ start: at.value[0], end: at.value[0] + 1, cls: 'ct-mk is-key ' + tone + focus });
        } else {
          ranges.push({ start: at.value[0], end: at.value[1], cls: 'ct-mk is-value ' + tone });
        }
      }
      (notes[at.line] = notes[at.line] || []).push({ text: noteText(v), cls: tone === 'is-minor' ? 'is-minor' : '' });
    });
    Object.keys(missing).forEach(function (line) {
      (notes[line] = notes[line] || []).push({ text: 'missing ' + missing[line].join(', '), cls: '' });
    });
    editors.body.mark(lines, ranges, notes);
  }

  function showCheck() {
    var r = check.result;
    var name = check.version === 'edited'
      ? 'your edit' + (r.version ? ' (' + named(r.version) + ')' : '')
      : named(r.version, 'the contract');
    var op = '<code>' + P.esc(r.method + ' ' + r.path) + '</code>';
    var took = ' The contract tester\'s enforcer checked it in <b>' + P.ms(r.elapsed_ms) + '</b>.';
    var n = r.violations.length, html;
    if (!n) {
      html = '<p class="ct-word is-pass">Matches ' + P.esc(name) + '</p>' +
        '<p class="ct-result-text">The response honors the ' + P.esc(name) + ' contract for ' + op +
        ': nothing is missing, mistyped or out of range.' + took + '</p>';
    } else {
      var b = r.breaking;
      html = '<p class="ct-word ' + (b ? 'is-fail' : 'is-plain') + '">Fails ' + P.esc(name) + '</p>' +
        '<p class="ct-result-text"><b>' + plural(n, 'field drifts', 'fields drift') + '</b> from the contract for ' + op +
        (b ? (b === n ? (n === 1 ? ', and it would break a client.' : ', and every one would break a client.')
          : ', and <b>' + P.num(b) + '</b> of them would break a client.') : ', none in a way that breaks a client.') +
        took + '</p><ol class="ct-violations">' +
        r.violations.map(function (v, i) {
          return '<li><button type="button" class="ct-v' + (v.breaking_change ? '' : ' is-minor') + '" data-v="' + i +
            '" aria-pressed="' + (i === check.focus ? 'true' : 'false') + '"><span class="ct-v-field">' + P.esc(v.field_name) +
            '</span><span class="ct-v-verdict">' + (v.breaking_change ? 'Breaking' : 'Minor') + '</span><span class="ct-v-what">' +
            whatWrong(v) + (v.at ? ' <span class="ct-v-line">Line ' + P.num(v.at.line) + '</span>' : '') + '</span></button></li>';
        }).join('') + '</ol>';
    }
    el.result.classList.remove('is-busy');
    el.result.innerHTML = html;
    markBody();
    announce(n ? 'Fails ' + name + ': ' + plural(n, 'field drifts', 'fields drift') + ' from the contract; ' +
      (r.breaking ? P.num(r.breaking) + ' would break a client.' : 'none would break a client.') : 'Matches ' + name + '.');
  }

  el.result.addEventListener('click', function (e) {
    var b = e.target.closest('[data-v]');
    if (!b || !check.result) return;
    check.focus = +b.dataset.v;
    el.result.querySelectorAll('[data-v]').forEach(function (x) { x.setAttribute('aria-pressed', x === b ? 'true' : 'false'); });
    markBody();
    var at = check.result.violations[check.focus].at;
    if (at && editors.body.value() === check.text) editors.body.reveal(at.line);
  });

  el.contract.addEventListener('click', function (e) {
    var b = e.target.closest('[data-version]');
    if (!b || b.disabled || !state.data) return;
    check.version = b.getAttribute('data-version');
    P.pressed(el.contract, '[data-version]', b);
    rove(el.contract);
    runCheck();
  });
  P.radioKeys(el.contract);
  rove(el.contract);

  el.bodyReset.addEventListener('click', function () {
    editors.body.set(sampleBody());
    el.bodyReset.hidden = true;
    runCheck();
  });

  /* ── Controls ────────────────────────────────────────────────────────── */

  P.tabs(el.tabs, function (tab) {
    state.tab = tab;
    var status = state.status[tab];
    if (status) P.setStatus(demo, status[0], status[1]);
    if (tab === 'validate' && state.data) {
      var spec = against();
      if (!check.started || check.against !== check.version + '|' + (spec || '')) runCheck();
    }
    if (tab === 'diff') wires.redraw();
  });

  el.rows.addEventListener('click', function (e) {
    var b = e.target.closest('button[data-row]');
    if (!b) return;
    var row = state.rows[+b.dataset.row];
    // A row with two changes (a type that also became required) alternates between them.
    var at = row.changes.indexOf(state.selected);
    select(row.changes[at >= 0 ? (at + 1) % row.changes.length : 0], 'click');
  });
  el.rows.addEventListener('keydown', function (e) {
    var step = { ArrowDown: 1, ArrowUp: -1, ArrowRight: 1, ArrowLeft: -1, Home: -Infinity, End: Infinity }[e.key];
    if (step === undefined) return;
    var buttons = Array.prototype.slice.call(el.rows.querySelectorAll('button.ct-row'));
    var i = buttons.indexOf(document.activeElement);
    if (i < 0) return;
    e.preventDefault();
    var next = Math.max(0, Math.min(buttons.length - 1, step === -Infinity ? 0 : step === Infinity ? buttons.length - 1 : i + step));
    select(state.rows[+buttons[next].dataset.row].changes[0], 'key');
  });
  el.rows.addEventListener('pointerover', function (e) {
    var b = e.target.closest('button[data-row]');
    var row = b ? state.rows[+b.dataset.row] : null;
    if (row !== state.hoverRow) { state.hoverRow = row; wires.redraw(); }
  });
  el.rows.addEventListener('pointerleave', function () {
    if (state.hoverRow) { state.hoverRow = null; wires.redraw(); }
  });

  el.list.addEventListener('click', function (e) {
    var b = e.target.closest('[data-change]');
    if (b) select(+b.dataset.change, 'list');
  });
  el.filters.addEventListener('click', function (e) {
    var b = e.target.closest('[data-filter]');
    if (!b || !state.diff) return;
    state.filter = b.getAttribute('data-filter');
    P.pressed(el.filters, '[data-filter]', b);
    renderList();
  });

  el.detail.addEventListener('click', function (e) {
    var b = e.target.closest('[data-goto]');
    if (!b || !state.data) return;
    var side = b.getAttribute('data-goto');
    setView(side);
    editors[side].reveal(+b.getAttribute('data-line'));
  });

  el.specPick.addEventListener('click', function (e) {
    var b = e.target.closest('[data-spec]');
    if (b && state.data) setView(b.getAttribute('data-spec'));
  });
  P.radioKeys(el.specPick);
  rove(el.specPick);

  el.reset.addEventListener('click', function () {
    clearTimeout(state.editTimer);
    editors.new.set(state.data.new_spec);
    rediff();
    setView('new');
    editors.new.input.focus();
  });

  /* ── Load ────────────────────────────────────────────────────────────── */

  setStatus('diff', 'loading', 'Loading…');
  setStatus('validate', 'loading', 'Loading…');
  P.shared('contract', function () { return P.get('/api/contract'); }).then(function (data) {
    if (data.status === 'ERROR' || !data.sides) throw new Error(data.error || 'The comparison failed on the server.');
    state.data = data;
    state.diffedText = data.new_spec;
    editors.old.set(data.old_spec);
    editors.new.set(data.new_spec);
    editors.body.set(JSON.stringify(data.sample_response, null, 2));
    el.main.hidden = false;
    el.changes.hidden = false;
    el.validate.hidden = false;
    el.validateHint.hidden = false;
    el.validateWait.hidden = true;
    apply(data, true);
    setStatus('diff', 'live', 'Compared on the server in ' + P.ms(data.elapsed_ms));
    setStatus('validate', 'live', 'Ready to check');
    P.board('contract', '<span class="bad">' + P.num(data.breaking_count) + ' of ' + P.num(data.changes.length) +
      '</span> changes break clients');
    if (state.tab === 'validate') runCheck();
  }).catch(function (error) {
    var message = error.offline
      ? 'The demo server is unreachable right now, so there is no comparison to show. Reload the page to try again.'
      : 'The comparison failed on the server: ' + error.message;
    setStatus('diff', 'error', error.offline ? 'Server unreachable' : 'Comparison failed');
    setStatus('validate', 'error', error.offline ? 'Server unreachable' : 'Comparison failed');
    el.verdict.innerHTML = '<p class="error-box">' + P.esc(message) + '</p>';
    announce(message);
    el.validateWait.innerHTML = '<p class="error-box">' + P.esc(error.offline
      ? 'The demo server is unreachable right now, so no response can be checked. Reload the page to try again.'
      : message) + '</p>';
    P.board('contract', error.offline ? 'Server unreachable' : 'Comparison failed', 'error');
  });
})();
