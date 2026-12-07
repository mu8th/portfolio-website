/* Vulnerability scanner demo: the graded sample app as an X-ray of its code,
   and live marks on code the visitor pastes.

   Every verdict, span, rule and number on screen comes from the server's run
   of the scanner engine for this page view (GET /api/scan and POST
   /api/scan/snippet). The scan line only replays those results in reading
   order: each graded line takes its verdict as the line passes it, and the
   tallies count the verdicts that have landed so far. */
(function () {
  'use strict';
  var P = window.Portfolio;
  var demo = document.querySelector('[data-demo="scan"]');
  if (!P || !demo) return;

  var VERDICTS = ['true_positive', 'missed', 'false_positive', 'correctly_ignored'];
  var WORD = {
    true_positive: 'Caught',
    missed: 'Missed',
    false_positive: 'False alarm',
    correctly_ignored: 'Safe, not flagged',
  };
  var GROUP = {
    true_positive: 'caught flaws',
    missed: 'missed flaws',
    false_positive: 'false alarms',
    correctly_ignored: 'safe look-alikes',
  };
  var HUE = {
    true_positive: P.color.red,
    missed: P.color.amber,
    false_positive: P.color.amber,
    correctly_ignored: P.color.green,
  };
  var labels = { sqli: 'SQL injection', xss: 'XSS', secrets: 'Hardcoded secret', outdated_deps: 'Outdated dependency' };
  // Characters Python's splitlines breaks on but a textarea does not; the
  // server scans them as spaces, so they are drawn as spaces too.
  var ROW_BREAKS = /[\x0b\x0c\x1c\x1d\x1e\x85\u2028\u2029]/g;

  /* ── Shared text helpers ───────────────────────────────────────────── */

  function label(category) { return labels[category] || category || 'unknown'; }
  function glyph(v) { return '<span class="scan-glyph" data-v="' + v + '"></span>'; }
  function q(text, cls) { return '<code class="scan-q' + (cls ? ' ' + cls : '') + '">' + P.esc(text) + '</code>'; }
  function plural(n, one, many) { return P.num(n) + ' ' + (n === 1 ? one : (many || one + 's')); }
  function chars(text) { return Array.from(text); }   // the engine counts columns in code points
  function engineMs(value) {
    if (value == null || !isFinite(value)) return 'an unmeasured time';
    if (value < 0.01) return 'under 0.01 ms';
    return value < 1 ? P.ms(value, 2) : P.ms(value);
  }

  // What the engine did on a line. The server takes this trace by running the
  // engine's own rules and suppressions on the line, and drops it wherever it
  // does not reproduce the engine's findings.
  function firedText(t, cls) {
    var text = 'Rule that fired: ' + P.esc(t.rule || label(t.category) + ' pattern') + '. It matched ' + q(t.text, cls);
    if (t.also) text += ' and the string building ' + q(t.also.text, cls) + ' on the same line';
    return text + '.';
  }

  // Why a suppression cleared a match. The server names the case of the
  // suppression that applied (detail) when it can tell; otherwise the
  // sentence covers every case of that suppression.
  function clearedText(t) {
    var rule = P.esc(t.rule || label(t.category) + ' pattern'), m = q(t.text, 'clr'), d = t.detail || {};
    var lead = 'The ' + rule + ' rule matched ' + m + ', then cleared it: ';
    switch (t.cleared_by) {
      case 'static_sql':
        return 'The SQL statement pattern matched ' + m + ', but nothing on this line builds the string, so a statement alone does not count.';
      case 'safe_sink':
        if (d.kind === 'static_handler') return lead + 'the handler is static markup, with no interpolation or concatenation on the line.';
        if (d.kind === 'empty_string') return lead + 'the value written is an empty string, which only clears the element.';
        if (d.kind === 'fixed_string') return lead + 'the value written is a fixed string, so no input can reach it.';
        if (d.kind === 'static_template') return lead + 'the template written has no interpolation.';
        if (d.kind === 'escaped_template') {
          var names = (d.escapers || []).map(function (n) { return q(n + '()', 'clr'); });
          var which = d.count === 1 ? 'the one interpolation in the template passes'
            : (d.count === 2 ? 'both' : 'all ' + P.num(d.count)) + ' interpolations in the template pass';
          return lead + which + ' through ' + names.join(' or ') + ', which the engine treats as escaping.';
        }
        return lead + 'the value written is a fixed string, or a template whose every interpolation is escaped.';
      case 'static_markup':
        return lead + 'a script tag in markup, outside any string, is the page’s own code.';
      case 'placeholder':
        if (d.kind === 'empty') return lead + 'nothing is assigned, so there is no credential.';
        if (d.kind === 'none') return lead + 'the value is ' + q(d.value, 'clr') + ', so there is no credential.';
        if (d.kind === 'reference') return lead + 'the value starts with ' + q(d.prefix, 'clr') + ', which the engine reads as a reference (such as an environment lookup), not a literal credential.';
        if (d.kind === 'variable') return lead + 'in source code an unquoted value is a variable, not a literal credential.';
        return lead + 'the value is not a literal credential (it is empty, None, a reference such as an environment lookup, or a variable).';
      case 'comment':
        return 'The ' + rule + ' rule matches ' + m + ', but the SQL injection and XSS rules skip comment lines.';
      default:
        return lead + 'a suppression applied.';
    }
  }

  // For a planted injection the engine missed: which half of the SQL
  // statement rule the line lacks, and which line above gave it to a name
  // the line uses (h.sources, see paintFlow).
  function halvesText(h) {
    var need = 'No rule fired. The SQL statement rule needs a statement and string building on the same line';
    var src = h.sources || [];
    var st = src.filter(function (s) { return s.statement; })[0];
    var bd = src.filter(function (s) { return s.building; })[0];
    if (!h.statement && !h.building) {
      return need + '; this line has neither' +
        (st && bd ? ', only the names that hold them, from lines ' + st.line + ' and ' + bd.line : '') + '.';
    }
    if (!h.statement) {
      return need + '. This line builds a string (' + q(h.building.text, 'fa') + ') but holds no statement' +
        (st ? '; the statement is in ' + q(st.name, 'fa') + ', from line ' + st.line : '') + '.';
    }
    if (!h.building) {
      return need + '. This line holds a statement (' + q(h.statement.text, 'fa') + ') but builds no string' +
        (bd ? '; the string building is in ' + q(bd.name, 'fa') + ', from line ' + bd.line : '') + '.';
    }
    return need + '.';
  }

  function pinText(t) {
    var pin = q(t.name + '==' + t.pinned, t.outcome === 'flagged' ? 'hit' : 'clr');
    var safe = P.esc(t.safe_version) + ', the minimum safe version in the engine’s advisory table (for ' + P.esc(t.advisory) + ')';
    return t.outcome === 'flagged'
      ? 'Rule that fired: ' + pin + ' is below ' + safe + '.'
      : pin + ' is at or above ' + safe + ', so the pin rule did not fire.';
  }

  // Light-only syntax tint: strings in ice, comments dim. State carries across
  // lines for Python triple quotes and JavaScript block comments and templates.
  function tinter(path) {
    var lang = /\.py$/i.test(path) ? 'py'
      : /\.(?:[cm]?js|jsx|ts|tsx)$/i.test(path) ? 'js'
      : /\.(?:txt|env|cfg|ini|toml)$/i.test(path) ? 'hash' : 'none';
    var open = null;
    function close(cs, from, how) {
      for (var k = from; k < cs.length; k++) {
        if (how.block) { if (cs[k] === '*' && cs[k + 1] === '/') return k + 2; continue; }
        if (cs[k] === '\\') { k++; continue; }
        if (how.triple) { if (cs[k] === how.q && cs[k + 1] === how.q && cs[k + 2] === how.q) return k + 3; }
        else if (cs[k] === how.q) return k + 1;
      }
      return -1;
    }
    function regexEnd(cs, from) {
      var inClass = false;
      for (var k = from + 1; k < cs.length; k++) {
        var c = cs[k];
        if (c === '\\') { k++; continue; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) {
          k++;
          while (k < cs.length && /[a-z]/i.test(cs[k])) k++;
          return k;
        }
      }
      return -1;
    }
    return function (cs) {
      var out = new Array(cs.length).fill(''), i = 0, prev = '';
      function fill(a, b, cls) { for (var k = a; k < b; k++) out[k] = cls; }
      if (lang === 'none') return out;
      if (open) {
        var end = close(cs, 0, open);
        fill(0, end < 0 ? cs.length : end, open.block ? 'c' : 's');
        if (end < 0) return out;
        i = end; open = null;
      }
      while (i < cs.length) {
        var c = cs[i];
        if (lang !== 'js' && c === '#') { fill(i, cs.length, 'c'); break; }
        if (lang === 'js' && c === '/' && cs[i + 1] === '/') { fill(i, cs.length, 'c'); break; }
        if (lang === 'js' && c === '/' && cs[i + 1] === '*') {
          var bend = close(cs, i + 2, { block: true });
          fill(i, bend < 0 ? cs.length : bend, 'c');
          if (bend < 0) { open = { block: true }; break; }
          i = bend; continue;
        }
        if (lang === 'js' && c === '/' && /^$|[(,=:[!&|?{};+\-*%<>~^]$/.test(prev)) {
          var rend = regexEnd(cs, i);
          if (rend > 0) { fill(i, rend, 's'); i = rend; prev = 'x'; continue; }
        }
        if (lang !== 'hash' && (c === '"' || c === "'" || (lang === 'js' && c === '`'))) {
          var start = i;
          if (lang === 'py') {   // string prefixes such as f, r, b, rb
            while (start > 0 && /[rbfuRBFU]/.test(cs[start - 1]) && i - start < 2) start--;
            if (start > 0 && /\w/.test(cs[start - 1])) start = i;
          }
          var triple = lang === 'py' && cs[i + 1] === c && cs[i + 2] === c;
          var send = close(cs, i + (triple ? 3 : 1), { q: c, triple: triple });
          fill(start, send < 0 ? cs.length : send, 's');
          if (send < 0) { if (triple || c === '`') open = { q: c, triple: triple }; break; }
          i = send; prev = c; continue;
        }
        if (!/\s/.test(c)) prev = c;
        i++;
      }
      return out;
    };
  }

  // Where a wrapped line may break besides spaces: after an opening bracket
  // or a comma, and before a member dot, so a name is never split. Zero
  // width, so text that does not wrap is unchanged.
  function breaks(html) { return html.replace(/([(\[{,])(?![)\]}])/g, '$1<wbr>').replace(/(\w)\./g, '$1<wbr>.'); }

  // One line of code as HTML: syntax tint inside, verdict marks around it.
  // spans are [start, end, class] in 0-based code point columns. With
  // noBreaks the line gets no <wbr> hints: the layer behind the textarea must
  // break exactly where the textarea does, which is only at newlines.
  function lineHtml(cs, tint, spans, noBreaks) {
    var wrap = noBreaks ? P.esc : function (text) { return breaks(P.esc(text)); };
    var mark = new Array(cs.length).fill('');
    (spans || []).forEach(function (s) {
      for (var k = Math.max(0, s[0]); k < Math.min(cs.length, s[1]); k++) {
        if (!mark[k] || s[2] !== 'hit2') mark[k] = s[2];
      }
    });
    var out = '', i = 0;
    while (i < cs.length) {
      var m = mark[i], j = i, inner = '';
      while (j < cs.length && mark[j] === m) j++;
      for (var k = i; k < j;) {
        var t = tint ? tint[k] : '', e = k, piece = '';
        while (e < j && (tint ? tint[e] : '') === t) piece += cs[e++];
        inner += t ? '<span class="scan-t' + t + '">' + wrap(piece) + '</span>' : wrap(piece);
        k = e;
      }
      out += m ? '<mark class="scan-m ' + m + '">' + inner + '</mark>' : inner;
      i = j;
    }
    return out;
  }

  /* ── The graded sample app ─────────────────────────────────────────── */

  var panel = document.getElementById('scan-panel-sample');
  var note = demo.querySelector('[data-scan-note]');
  var xray = demo.querySelector('[data-scan-xray]');
  var matrix = demo.querySelector('[data-scan-matrix]');
  var rates = demo.querySelector('[data-scan-rates]');
  var replay = demo.querySelector('[data-scan-replay]');
  var units = {};
  VERDICTS.forEach(function (v) { units[v] = matrix.querySelector('[data-units="' + v + '"]'); });
  var mapBox = demo.querySelector('[data-scan-map]');
  var canvas = demo.querySelector('[data-scan-minimap]');
  var well = demo.querySelector('[data-scan-code]');
  var inspect = demo.querySelector('[data-scan-inspect]');

  // g is a line's position in the whole app (all files in order, from 0).
  var S = {
    data: null, files: [], rows: [], byG: {}, total: 0,
    cs: [], tint: [], rowEls: [], tops: [], hs: [], enter: [], fileOfLine: [], names: [],
    lines: null, viewH: 0, anchor: null, flow: [],
    filter: 'all', selected: null,
    landed: 0, counts: {}, phase: 'idle', beam: 0, replayAt: 0,
    duration: 0, elapsed: 0, last: null, raf: 0, visible: false, seen: false, follow: true,
    map: null, layout: null, shade: null, beamEl: null, body: null, steps: null, patternOpen: false,
  };

  function inFilter(row) { return S.filter === 'all' || row.verdict === S.filter; }
  function visibleRows() { return S.rows.filter(inFilter); }

  function rowSpans(row, cs) {
    var t = row.trace, f = row.finding;
    var cls = row.verdict === 'correctly_ignored' ? 'clr' : row.verdict === 'true_positive' ? 'hit' : 'fa';
    if ((f && f.category === 'outdated_deps') || (t && t.category === 'outdated_deps')) {
      // A pin is matched whole: its name and version against the advisory table.
      if (!f && !(t && t.outcome === 'pin_ok')) return [];
      var a = 0, b = cs.length;
      while (a < b && /\s/.test(cs[a])) a++;
      while (b > a && /\s/.test(cs[b - 1])) b--;
      return [[a, b, cls]];
    }
    var spans = [];
    if (f && f.column) spans.push([f.column - 1, f.end_column - 1, cls]);
    if (f && t && t.also) spans.push([t.also.column - 1, t.also.end_column - 1, 'hit2']);
    if (!f && t && t.outcome === 'cleared') spans.push([t.column - 1, t.end_column - 1, 'clr']);
    return spans;
  }

  // A line's code as HTML: its own verdict marks, plus extra marks and a note
  // at its end while the missed injection is selected (see paintFlow).
  function codeHtml(g, extra, note) {
    var row = S.byG[g], cs = S.cs[g];
    var spans = (row ? rowSpans(row, cs) : []).concat(extra || []);
    return lineHtml(cs, S.tint[g], spans) + (note ? '<span class="scan-eol flow">' + P.esc(note) + '</span>' : '');
  }

  function markLabel(row) {
    var v = row.verdict;
    return row.file + ' line ' + row.line + ': ' + WORD[v] +
      (v === 'correctly_ignored' ? '' : ', ' + inSentence(label(row.expected || (row.finding && row.finding.category))));
  }

  function build(d) {
    S.data = d;
    if (d.labels) labels = d.labels;
    var g = 0, startOf = {}, lengthOf = {};
    S.files = d.files.map(function (f, index) {
      var file = { path: f.path, lines: f.lines, start: g, index: index };
      startOf[f.path] = g;
      lengthOf[f.path] = f.lines.length;
      g += f.lines.length;
      return file;
    });
    S.total = g;
    S.rows = d.lines.filter(function (r) {
      return startOf[r.file] != null && r.line >= 1 && r.line <= lengthOf[r.file];
    }).map(function (r) { r.g = startOf[r.file] + r.line - 1; return r; })
      .sort(function (a, b) { return a.g - b.g; });
    S.byG = {};
    S.rows.forEach(function (r) { S.byG[r.g] = r; });
    S.counts = {};
    VERDICTS.forEach(function (v) { S.counts[v] = 0; });

    var html = '';
    S.files.forEach(function (file) {
      var tint = tinter(file.path);
      file.runs = [];
      html += '<section class="scan-file" data-file="' + file.index + '"><h4 class="scan-file-head"><span>' + P.esc(file.path) +
        '<small>' + plural(file.lines.length, 'line') + '</small></span></h4>';
      file.lines.forEach(function (text, i) {
        var at = file.start + i, row = S.byG[at], cs = chars(text), lead = 0;
        S.fileOfLine[at] = file;
        S.cs[at] = cs;
        S.tint[at] = tint(cs);
        file.runs.push(runs(cs));
        // Where a wrapped line's continuation starts on a phone: under its own indent.
        while (lead < cs.length && cs[lead] === ' ') lead++;
        html += '<div class="scan-row' + (row ? ' is-graded v-' + row.verdict : '') + '" data-g="' + at + '"' +
          (lead ? ' style="--scan-lead:' + lead + 'ch"' : '') + '>' +
          '<span class="scan-num">' + (i + 1) + '</span><span class="scan-gut">' +
          (row ? '<button type="button" class="scan-mark" tabindex="-1" aria-pressed="false" data-g="' + at + '" aria-label="' +
            P.esc(markLabel(row)) + '">' + glyph(row.verdict) + '</button>' : '') +
          '</span><code class="scan-tx">' + codeHtml(at) + '</code></div>';
      });
      html += '</section>';
    });
    html += '<div class="scan-shade" aria-hidden="true"></div><div class="scan-beam" aria-hidden="true"></div>';
    var lines = document.createElement('div');
    lines.className = 'scan-lines';
    lines.innerHTML = html;
    well.innerHTML = '';
    well.appendChild(lines);
    S.lines = lines;
    S.shade = lines.querySelector('.scan-shade');
    S.beamEl = lines.querySelector('.scan-beam');
    S.rowEls = Array.prototype.slice.call(lines.querySelectorAll('.scan-row'));
    S.rows.forEach(function (r) {
      r.el = S.rowEls[r.g];
      r.mark = r.el.querySelector('.scan-mark');
    });
    if (S.rows.length) S.rows[0].mark.tabIndex = 0;

    // File names over the minimap double as a table of contents.
    S.names = S.files.map(function (file) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'scan-file-btn';
      b.textContent = file.path;
      b.setAttribute('aria-label', 'Show ' + file.path + ' in the code');
      b.addEventListener('click', function () {
        finishSweep(false);
        well.scrollTop = S.enter[file.index] || 0;
      });
      mapBox.appendChild(b);
      return b;
    });

    // The inspector keeps its controls, so focus stays on them while stepping.
    inspect.innerHTML = '<div class="scan-inspect-body"></div><div class="scan-steps">' +
      '<button type="button" class="btn btn-small" data-step="-1">Previous</button>' +
      '<button type="button" class="btn btn-small" data-step="1">Next</button><span class="scan-pos"></span></div>';
    S.body = inspect.querySelector('.scan-inspect-body');
    S.steps = inspect.querySelector('.scan-steps');
    S.body.innerHTML = '<p>The verdicts land as the scan line passes each graded line. Select a marked line to see the rule that fired, or why it did not.</p>';
    paintSteps();

    note.textContent = '';
    note.classList.remove('is-loading');
    xray.hidden = false;
    xray.classList.add('is-idle');
    measure();
    S.map = P.canvas2d(canvas, drawMap);
    paintScore(false);
    advance(0, false);
    // A new layout can move every line: keep the code at the same place in
    // the line that was at the top, and the selected line in view if it was.
    if (window.ResizeObserver) {
      new ResizeObserver(function () {
        var a = S.anchor, sel = S.selected, top = sel ? S.tops[sel.g] : null;
        var shown = top != null && top >= well.scrollTop && top + S.hs[sel.g] <= well.scrollTop + S.viewH;
        measure();
        if (a && S.tops[a.g] != null) well.scrollTop = Math.round(S.tops[a.g] + a.off * S.hs[a.g]);
        if (shown) reveal(sel);
        placeFlow();
        if (S.phase !== 'done') advance(S.beam, false);
        S.map.redraw();
      }).observe(well);
    }
    if (P.reducedMotion) finishSweep(true);
    else maybeStart();
  }

  // Runs of non-space characters, the shape a line casts on the minimap.
  function runs(cs) {
    var out = [], i = 0;
    while (i < cs.length) {
      while (i < cs.length && /\s/.test(cs[i])) i++;
      var a = i;
      while (i < cs.length && !/\s/.test(cs[i])) i++;
      if (i > a) out.push([a, i]);
    }
    return out;
  }

  // Row positions and heights inside the scrolling code, read from layout
  // (on a phone a long line wraps, so rows differ in height).
  function measure() {
    if (!S.rowEls.length || !S.lines.offsetHeight) return;
    for (var i = 0; i < S.total; i++) {
      S.tops[i] = S.rowEls[i].offsetTop;
      S.hs[i] = S.rowEls[i].offsetHeight;
    }
    S.tops[S.total] = S.tops[S.total - 1] + S.hs[S.total - 1];
    S.lineH = parseFloat(getComputedStyle(S.rowEls[0]).lineHeight) || S.hs[0];
    S.viewH = well.clientHeight;
    S.enter = S.files.map(function (f) { return S.rowEls[f.start] ? S.rowEls[f.start].parentNode.offsetTop : 0; });
  }

  // Where the scan line is for a position in lines; a file's first line
  // includes its header, so the line glides over it instead of jumping.
  function beamY(g) {
    if (!S.tops.length) return 0;
    if (g <= 0) return 0;
    if (g >= S.total) return S.tops[S.total];
    var i = Math.floor(g), file = S.fileOfLine[i];
    var top = i === file.start ? S.enter[file.index] : S.tops[i];
    return top + (S.tops[i] + S.hs[i] - top) * (g - i);
  }

  /* The sweep */

  function maybeStart() {
    if (S.phase !== 'idle' || !S.data || !S.seen || panel.hidden) return;
    if (P.reducedMotion) { finishSweep(true); return; }
    S.phase = 'sweeping';
    xray.classList.remove('is-idle');
    xray.classList.add('is-sweeping');
    S.duration = Math.max(2400, Math.min(4800, S.total * 42));
    S.elapsed = 0;
    S.last = null;
    S.follow = true;
    paintScore(false);
    paintReplay(0);
    if (S.visible && !S.raf) S.raf = requestAnimationFrame(frame);
  }

  function frame(now) {
    S.raf = 0;
    if (S.phase !== 'sweeping') return;
    // Real time, so a slow machine skips frames instead of stretching the
    // sweep; a pause while hidden resets S.last and is not counted.
    if (S.last != null) S.elapsed += Math.min(250, now - S.last);
    S.last = now;
    var p = Math.min(1, S.elapsed / S.duration);
    advance(p * S.total, S.follow);
    if (p >= 1) { finishSweep(S.follow); return; }
    if (S.visible) S.raf = requestAnimationFrame(frame);
  }

  function advance(g, follow) {
    S.beam = g;
    var landedNow = false;
    while (S.landed < S.rows.length && S.rows[S.landed].g + 0.5 <= g) { land(S.rows[S.landed++], true); landedNow = true; }
    if (landedNow) paintScore(false);
    if (S.phase === 'sweeping') paintReplay(g);
    var y = beamY(g), at = 'translateY(' + y.toFixed(1) + 'px)';
    S.shade.style.transform = at;
    S.beamEl.style.transform = at;
    if (follow) well.scrollTop = Math.max(0, y - well.clientHeight * 0.6);
    if (S.map) S.map.redraw();
  }

  // A verdict lands: its line lights up, and one mark for the line drops into
  // its cell of the table.
  function land(row, animate) {
    row.landed = true;
    S.counts[row.verdict] = (S.counts[row.verdict] || 0) + 1;
    row.el.classList.add('is-landed');
    // The glyph sits in a wrapper: the triangle and cross are cut out with
    // clip-path, which would cut away an outline drawn on the glyph itself.
    var unit = document.createElement('span');
    unit.className = 'scan-unit' + (animate ? ' is-new' : '') + (row === S.selected ? ' is-current' : '');
    unit.innerHTML = glyph(row.verdict);
    units[row.verdict].appendChild(unit);
    row.unit = unit;
    if (animate) {
      row.el.classList.add('is-new');
      setTimeout(function () { row.el.classList.remove('is-new'); }, 1000);
    }
  }

  // Show the end state. With pick, open on a line; a visitor's own action
  // instead leaves the choice, and the scroll position, to that action.
  function finishSweep(pick) {
    if (S.phase === 'done' || !S.data) return;
    if (S.raf) cancelAnimationFrame(S.raf);
    S.raf = 0;
    S.phase = 'done';
    while (S.landed < S.rows.length) land(S.rows[S.landed++], false);
    xray.classList.remove('is-idle', 'is-sweeping');
    xray.classList.add('is-done');
    paintScore(true);
    if (pick && !S.selected) {
      // Open on the line the scanner missed: the harder half of the question.
      var first = S.rows.filter(function (r) { return r.verdict === 'missed'; })[0] ||
        S.rows.filter(function (r) { return r.verdict === 'true_positive'; })[0] || S.rows[0];
      if (first) select(first, { scroll: true });
    } else if (!S.selected) {
      S.body.innerHTML = '<p>Every verdict is in. Select a marked line, a count in the table or a mark on the minimap to see the rule that fired, or why none did.</p>';
    }
    canvas.setAttribute('aria-label', mapSummary());
    if (S.map) S.map.redraw();
  }

  function mapSummary() {
    var c = S.counts;
    function shape(n, one, many) { return n ? ' (' + (n === 1 ? one : many) + ')' : ''; }
    return 'Minimap of the sample app, ' + plural(S.total, 'line') + ' in ' + plural(S.files.length, 'file') +
      '. Each graded line is marked: ' + plural(c.true_positive, 'caught flaw') + shape(c.true_positive, 'a red square', 'red squares') +
      ', ' + plural(c.missed, 'missed flaw') + shape(c.missed, 'an amber triangle', 'amber triangles') +
      ', ' + plural(c.false_positive, 'false alarm') + shape(c.false_positive, 'an amber cross', 'amber crosses') +
      ' and ' + plural(c.correctly_ignored, 'safe look-alike') + ' left alone' + shape(c.correctly_ignored, 'a green ring', 'green rings') + '.';
  }

  /* Score */

  // The four counts tick up as verdicts land. Precision and recall are the
  // result of the whole scan, so they show only once every verdict has
  // landed: a ratio over part of the app is not a number the scan measured
  // (recall would read 100% until the scan line reached the miss).
  function paintScore(final) {
    var c = S.counts, sum = S.data.summary, idle = S.phase === 'idle';
    VERDICTS.forEach(function (v) {
      var el = matrix.querySelector('[data-count="' + v + '"]'), cell = el.closest('.scan-cell');
      var text = idle ? '–' : P.num(c[v]);
      if (el.textContent !== text) {
        el.textContent = text;
        if (S.phase === 'sweeping') { el.classList.remove('is-tick'); void el.offsetWidth; el.classList.add('is-tick'); }
      }
      cell.classList.toggle('has-count', c[v] > 0);
      cell.setAttribute('aria-disabled', final && !c[v] ? 'true' : 'false');
    });
    matrix.querySelector('[data-count="all"]').textContent = P.num(S.rows.length);
    var tp = sum.true_positive, fp = sum.false_positive, fn = sum.missed;
    demo.querySelector('[data-precision]').textContent = final ? P.pct(sum.precision) : '–';
    demo.querySelector('[data-recall]').textContent = final ? P.pct(sum.recall) : '–';
    // Each rate is read off the table: precision down the flagged column,
    // recall along the planted-flaws row.
    demo.querySelector('[data-precision-sum]').textContent = final ? P.num(tp) + ' caught ÷ ' + P.num(tp + fp) + ' flagged' : '';
    demo.querySelector('[data-recall-sum]').textContent = final ? P.num(tp) + ' caught ÷ ' + P.num(tp + fn) + ' planted' : '';
    rates.classList.toggle('is-final', final);
    if (final) replay.textContent = '';
  }

  // While the scan line moves: what it is replaying, and how far it is.
  function paintReplay(g) {
    var n = Math.max(1, Math.min(S.total, Math.ceil(g)));
    if (n === S.replayAt) return;
    S.replayAt = n;
    var took = S.data.engine_ms >= 0.01 ? engineMs(S.data.engine_ms) + ' ' : '';
    replay.textContent = 'Replaying the ' + took + 'scan: ' + P.num(n) + ' of ' + P.num(S.total) + ' lines';
  }

  /* Selection and filters */

  function select(row, opts) {
    opts = opts || {};
    var prev = S.selected;
    if (prev && prev !== row) {
      prev.el.classList.remove('is-selected');
      prev.mark.setAttribute('aria-pressed', 'false');
      prev.mark.tabIndex = -1;
      if (prev.unit) prev.unit.classList.remove('is-current');
    }
    if (row.unit) row.unit.classList.add('is-current');   // where this line is counted
    S.rows.forEach(function (r) { if (r !== row && r.mark.tabIndex === 0) r.mark.tabIndex = -1; });
    S.selected = row;
    row.el.classList.add('is-selected');
    row.mark.setAttribute('aria-pressed', 'true');
    row.mark.tabIndex = 0;
    renderInspector(row);
    if (prev !== row) paintFlow(row);
    if (opts.scroll) reveal(row, opts.center);
    if (opts.focus) row.mark.focus({ preventScroll: true });
    if (S.map) S.map.redraw();
  }

  // Bring a line into view inside the code, never by scrolling the page. For
  // the missed injection that means the lines its halves come from as well.
  // HEAD is the file name that sticks to the top of the code.
  var HEAD = 32;
  function reveal(row, center) {
    var g0 = flowLines(row).reduce(function (a, g) { return Math.min(a, g); }, row.g);
    var top = S.tops[g0], bottom = S.tops[row.g] + S.hs[row.g], view = well.clientHeight;
    if (top == null) return;
    var shown = top >= well.scrollTop + HEAD && bottom <= well.scrollTop + view - 8;
    if (shown && !center) return;
    // All of it a little above the middle; if it is too tall for that, the
    // selected line at the bottom with as much of its sources as fit.
    var room = view - HEAD - (bottom - top);
    well.scrollTop = Math.max(0, room > 16 ? top - HEAD - Math.round(room * 0.4) : bottom + 8 - view);
  }

  /* The deliberate miss, traced. The SQL rule needs a statement and string
     building on one line; the missed line has neither, because each arrives
     in a name assigned on another line. The server finds those lines and
     runs the engine's own two patterns on them (trace.halves.sources). While
     the miss is selected, the code shows each half where it is, the names
     on the missed line, and a bracket from each source down to it. */

  function flowSources(row) {
    var h = row && row.verdict === 'missed' && row.trace && row.trace.halves;
    return h && h.sources ? h.sources : [];
  }
  function flowLines(row) {
    var file = row && S.fileOfLine[row.g];
    return flowSources(row).map(function (s) { return file.start + s.line - 1; })
      .filter(function (g) { return g >= file.start && g < row.g; });
  }

  function setCode(g, extra, note) { S.rowEls[g].querySelector('.scan-tx').innerHTML = codeHtml(g, extra, note); }

  function paintFlow(row) {
    S.flow.forEach(function (g) { setCode(g); });
    S.flow = [];
    var sources = flowSources(row), lines = flowLines(row);
    if (lines.length === sources.length && lines.length) {
      var uses = [];
      sources.forEach(function (s, i) {
        var marks = [s.statement, s.building].filter(Boolean).map(function (h) { return [h.column - 1, h.end_column - 1, 'flow']; });
        var what = s.statement && s.building ? 'SQL statement and string building' : s.statement ? 'SQL statement' : 'string building';
        setCode(lines[i], marks, what + ', held in ' + s.name);
        S.flow.push(lines[i]);
        uses.push([s.column - 1, s.end_column - 1, 'flow']);
      });
      setCode(row.g, uses, 'joined here, by name');
      S.flow.push(row.g);
    }
    measure();   // a note can wrap a line onto a second row on a phone
    placeFlow();
  }

  // The brackets, from the middle of each source line's first row to the
  // middle of the missed line's.
  function placeFlow() {
    if (!S.lines) return;
    Array.prototype.forEach.call(S.lines.querySelectorAll('.scan-flow'), function (el) { el.remove(); });
    var row = S.selected, lines = S.flow.length ? flowLines(row) : [];
    if (!lines.length || !S.tops.length) return;
    var mid = (S.lineH || 0) / 2, end = S.tops[row.g] + mid;
    lines.forEach(function (g) {
      var el = document.createElement('div'), top = S.tops[g] + mid;
      el.className = 'scan-flow';
      el.setAttribute('aria-hidden', 'true');
      el.style.top = top.toFixed(1) + 'px';
      el.style.height = (end - top).toFixed(1) + 'px';
      S.lines.appendChild(el);
    });
  }

  function setFilter(f) {
    S.filter = f;
    xray.setAttribute('data-filter', f);
    matrix.querySelectorAll('[data-filter]').forEach(function (b) {
      b.setAttribute('aria-pressed', b.getAttribute('data-filter') === f ? 'true' : 'false');
    });
    S.rows.forEach(function (r) { r.el.classList.toggle('is-out', !inFilter(r)); });
    var list = visibleRows();
    if (f !== 'all' && list.length) select(list[0], { scroll: true, center: true });
    else if (S.selected) renderInspector(S.selected);
    if (S.map) S.map.redraw();
  }

  function step(delta, focusMark) {
    var list = visibleRows(), i = list.indexOf(S.selected);
    var next = list[i < 0 ? 0 : Math.max(0, Math.min(list.length - 1, i + delta))];
    if (next && next !== S.selected) select(next, { scroll: true, focus: focusMark });
  }

  // A category inside a sentence: "hardcoded secret", but "SQL injection" and "XSS" keep their capitals.
  function inSentence(text) { return /^[A-Z][a-z]/.test(text) ? text.charAt(0).toLowerCase() + text.slice(1) : text; }

  function renderInspector(row) {
    var v = row.verdict, t = row.trace, f = row.finding;
    var html = '<div class="scan-head-row"><h4 class="scan-verdict" data-v="' + v + '">' + glyph(v) + '<span>' + WORD[v] + '</span></h4>' +
      '<span class="scan-loc">' + P.esc(row.file) + ':' + row.line + '</span></div>';
    var what = !row.labeled ? 'Not labeled as a flaw.'
      : row.expected ? 'Planted flaw: ' + P.esc(inSentence(label(row.expected))) + '.' : 'Safe look-alike.';
    html += '<p><b>' + what + '</b>' + (row.labeled ? ' ' + P.esc(row.why) : '') + '</p>';
    html += '<p>' + engineHtml(row) + '</p>';
    if (f && f.remediation && v !== 'missed') html += '<p><b>Fix.</b> ' + P.esc(f.remediation) + '</p>';
    var patterns = t && t.pattern ? [t.pattern] : t && t.halves && t.outcome === 'no_match' ? t.halves.patterns || [] : [];
    if (patterns.length) {
      html += '<details class="scan-rule"' + (S.patternOpen ? ' open' : '') + '><summary>' +
        (patterns.length === 1 ? 'The rule’s regular expression' : 'The rule’s regular expressions') + '</summary>' +
        patterns.map(function (p) { return '<p class="scan-pattern">' + P.esc(p) + '</p>'; }).join('') + '</details>';
    }
    S.body.innerHTML = html;
    S.body.scrollTop = 0;
    var rule = S.body.querySelector('.scan-rule');
    if (rule) rule.addEventListener('toggle', function () { S.patternOpen = rule.open; });
    paintSteps();
  }

  function engineHtml(row) {
    var t = row.trace, f = row.finding, v = row.verdict;
    var cls = v === 'true_positive' ? 'hit' : 'fa';
    var prefix = v === 'missed' && f ? 'Flagged as ' + P.esc(label(f.category)) + ' instead. ' : '';
    if (t && t.category === 'outdated_deps' && t.outcome !== 'no_match') return prefix + pinText(t);
    if (t && t.outcome === 'flagged') return prefix + firedText(t, cls);
    if (t && t.outcome === 'cleared') return clearedText(t);
    if (t && t.outcome === 'comment') return 'A comment line: the SQL injection and XSS rules skip comments, and no secrets rule matched.';
    if (t && t.outcome === 'no_match' && t.halves) return halvesText(t.halves);
    if (t && t.outcome === 'no_match') return 'No rule matched this line, so the engine did not flag it.';
    // No trace: the explanation could not be reproduced, so say only what the engine reported.
    if (f) {
      var cs = chars(row.code);
      return prefix + 'The engine flagged this line as ' + P.esc(label(f.category)) +
        (f.column ? ', matching ' + q(cs.slice(f.column - 1, f.end_column - 1).join(''), cls) : '') + '.';
    }
    return 'The engine did not flag this line.';
  }

  // aria-disabled rather than disabled: a button that is disabled while it
  // has focus drops the focus, and stepping should keep it on the button.
  function paintSteps() {
    if (!S.steps) return;
    var list = visibleRows(), i = S.selected ? list.indexOf(S.selected) : -1;
    var buttons = S.steps.querySelectorAll('[data-step]');
    buttons[0].setAttribute('aria-disabled', i <= 0 ? 'true' : 'false');
    buttons[1].setAttribute('aria-disabled', i >= list.length - 1 || !list.length ? 'true' : 'false');
    S.steps.querySelector('.scan-pos').textContent = i < 0
      ? plural(list.length, 'graded line')
      : (i + 1) + ' of ' + list.length + ' ' + (S.filter === 'all' ? 'graded lines' : GROUP[S.filter]);
  }

  /* Minimap */

  function mapLayout(w, h) {
    var names = w >= 70 && S.names.length && getComputedStyle(S.names[0]).display !== 'none';
    var nameH = names ? 17 : 0, gap = names ? 9 : 5, n = S.files.length;
    var avail = h - n * nameH - (n - 1) * gap - 4;
    var ppl = Math.max(1.4, Math.min(6, avail / Math.max(1, S.total)));
    var y = 2, blocks = [];
    S.files.forEach(function (f, i) {
      if (i) y += gap;
      blocks.push({ file: f, nameTop: y, top: y + nameH });
      y += nameH + f.lines.length * ppl;
    });
    return { names: names, ppl: ppl, blocks: blocks, w: w, h: h, x0: 11, cw: Math.max(0.2, (w - 13) / 100) };
  }

  // A verdict's mark on the minimap: the same shapes as in the code's gutter,
  // so the color is never the only difference between them.
  function mapGlyph(ctx, v, cx, cy, s) {
    var r = s / 2;
    ctx.fillStyle = ctx.strokeStyle = HUE[v];
    ctx.beginPath();
    if (v === 'true_positive') {
      ctx.fillRect(cx - r, cy - r, s, s);
    } else if (v === 'missed') {
      ctx.moveTo(cx, cy - r - 0.5); ctx.lineTo(cx + r + 0.5, cy + r); ctx.lineTo(cx - r - 0.5, cy + r); ctx.closePath(); ctx.fill();
    } else if (v === 'correctly_ignored') {
      ctx.lineWidth = 1.3; ctx.arc(cx, cy, Math.max(1, r - 0.65), 0, Math.PI * 2); ctx.stroke();
    } else {
      ctx.lineWidth = 1.4; ctx.moveTo(cx - r, cy - r); ctx.lineTo(cx + r, cy + r); ctx.moveTo(cx + r, cy - r); ctx.lineTo(cx - r, cy + r); ctx.stroke();
    }
  }

  function mapTop(L, g) {
    var line = Math.min(S.total - 1, Math.max(0, Math.floor(g)));
    var b = L.blocks[S.fileOfLine[line].index];
    return b.top + (g - b.file.start) * L.ppl;
  }

  function drawMap(ctx, w, h) {
    if (!S.files.length) return;
    var L = S.layout = mapLayout(w, h), C = P.color;
    var scanned = S.phase === 'done' ? S.total : S.beam, bar = Math.max(1, L.ppl - (L.ppl > 3 ? 1.4 : 0.6));
    L.blocks.forEach(function (b, fi) {
      if (S.names[fi]) S.names[fi].style.top = b.nameTop + 'px';
      b.file.runs.forEach(function (rs, i) {
        var g = b.file.start + i, y = b.top + i * L.ppl, row = S.byG[g];
        var lit = row && row.landed && inFilter(row);
        ctx.fillStyle = lit ? HUE[row.verdict] : C.ice;
        ctx.globalAlpha = lit ? 0.95 : g < scanned ? 0.3 : 0.11;
        rs.forEach(function (r) { ctx.fillRect(L.x0 + r[0] * L.cw, y, Math.max(1, (r[1] - r[0]) * L.cw), bar); });
        if (row && row.landed) {
          ctx.globalAlpha = lit ? 1 : 0.3;
          mapGlyph(ctx, row.verdict, 4.5, y + bar / 2, Math.max(3.5, Math.min(6, L.ppl - 0.5)));
        }
      });
    });
    // The part of the code in view.
    if (S.tops.length && well.clientHeight) {
      var a = lineAt(well.scrollTop + 30), z = lineAt(well.scrollTop + well.clientHeight - 4);
      var y0 = mapTop(L, a), y1 = mapTop(L, z) + L.ppl;
      ctx.globalAlpha = 0.06; ctx.fillStyle = C.ice; ctx.fillRect(0, y0, w, y1 - y0);
      ctx.globalAlpha = 0.45; ctx.strokeStyle = C.ice; ctx.lineWidth = 1;
      ctx.strokeRect(0.5, Math.round(y0) + 0.5, w - 1, Math.max(2, Math.round(y1 - y0) - 1));
    }
    if (S.selected) {
      var sy = mapTop(L, S.selected.g);
      ctx.globalAlpha = 1; ctx.strokeStyle = C.trace; ctx.lineWidth = 1;
      ctx.strokeRect(0.5, Math.round(sy) - 1.5, w - 1, Math.round(bar) + 3);
    }
    if (S.phase === 'sweeping') {
      ctx.globalAlpha = 1; ctx.fillStyle = C.trace;
      ctx.fillRect(0, Math.round(mapTop(L, Math.min(S.beam, S.total - 0.001))), w, 1);
    }
    ctx.globalAlpha = 1;
  }

  // The line at a y inside the scrolling code (binary search on row tops).
  function lineAt(y) {
    var lo = 0, hi = S.total - 1;
    while (lo < hi) {
      var mid = (lo + hi + 1) >> 1;
      if (S.tops[mid] <= y) lo = mid; else hi = mid - 1;
    }
    return lo;
  }

  // The line under a y on the minimap, and the nearest graded line within reach.
  function mapLine(y) {
    var L = S.layout;
    for (var i = L.blocks.length - 1; i >= 0; i--) {
      var b = L.blocks[i];
      if (y >= b.top - L.ppl || i === 0) {
        return Math.max(b.file.start, Math.min(b.file.start + b.file.lines.length - 1, b.file.start + Math.floor((y - b.top) / L.ppl)));
      }
    }
    return 0;
  }
  function nearestRow(y, reach) {
    var best = null, bestD = reach;
    visibleRows().forEach(function (r) {
      var d = Math.abs(mapTop(S.layout, r.g) + S.layout.ppl / 2 - y);
      if (d <= bestD) { best = r; bestD = d; }
    });
    return best;
  }

  function scrollToLine(g) {
    if (S.tops[g] == null) return;
    well.scrollTop = Math.max(0, S.tops[g] - well.clientHeight / 2);
  }

  var drag = null;
  canvas.addEventListener('pointerdown', function (e) {
    if (!S.layout) return;
    var y = e.clientY - canvas.getBoundingClientRect().top;
    if (e.pointerType === 'mouse') {
      finishSweep(false);
      var row = nearestRow(y, Math.max(6, S.layout.ppl * 1.5));
      if (row) { select(row, { scroll: true, center: true }); return; }
      drag = e.pointerId;
      canvas.setPointerCapture(e.pointerId);
      scrollToLine(mapLine(y));
    } else {
      drag = { y: y, id: e.pointerId };   // a tap, unless it turns into a scroll of the page
    }
  });
  canvas.addEventListener('pointermove', function (e) {
    if (drag == null || drag !== e.pointerId) return;
    scrollToLine(mapLine(e.clientY - canvas.getBoundingClientRect().top));
  });
  canvas.addEventListener('pointerup', function (e) {
    if (drag && typeof drag === 'object' && drag.id === e.pointerId) {
      var y = e.clientY - canvas.getBoundingClientRect().top;
      if (Math.abs(y - drag.y) < 10) {
        finishSweep(false);
        var row = nearestRow(y, Math.max(10, S.layout.ppl * 2.5));
        if (row) select(row, { scroll: true, center: true }); else scrollToLine(mapLine(y));
      }
    }
    drag = null;
  });
  canvas.addEventListener('pointercancel', function () { drag = null; });

  /* Events */

  matrix.addEventListener('click', function (e) {
    var b = e.target.closest('[data-filter]');
    if (!b || !S.data || b.getAttribute('aria-disabled') === 'true') return;
    var f = b.getAttribute('data-filter');
    setFilter(f === S.filter && f !== 'all' ? 'all' : f);   // a second press shows every line again
  });
  demo.querySelectorAll('[data-rate]').forEach(function (el) {
    var name = 'show-' + el.getAttribute('data-rate');
    el.addEventListener('mouseenter', function () { matrix.classList.add(name); });
    el.addEventListener('mouseleave', function () { matrix.classList.remove(name); });
  });

  well.addEventListener('click', function (e) {
    var el = e.target.closest('.scan-row.is-graded');
    if (!el) return;
    var sel = window.getSelection && window.getSelection();
    if (sel && !sel.isCollapsed && well.contains(sel.anchorNode)) return;   // the visitor is selecting text
    var row = S.byG[+el.getAttribute('data-g')];
    if (!row) return;
    if (!inFilter(row)) setFilter('all');
    select(row, { focus: !!e.target.closest('.scan-mark') });
  });
  well.addEventListener('keydown', function (e) {
    if (!e.target.closest || !e.target.closest('.scan-mark')) return;
    var list = visibleRows(), i = list.indexOf(S.selected), next = null;
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') next = list[Math.min(list.length - 1, i + 1)];
    else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') next = list[Math.max(0, i - 1)];
    else if (e.key === 'Home') next = list[0];
    else if (e.key === 'End') next = list[list.length - 1];
    if (!next) return;
    e.preventDefault();
    select(next, { scroll: true, focus: true });
  });
  well.addEventListener('scroll', function () {
    if (S.tops.length) {
      var g = lineAt(well.scrollTop);
      S.anchor = { g: g, off: (well.scrollTop - S.tops[g]) / (S.hs[g] || 1) };
    }
    if (S.map) S.map.redraw();
  }, { passive: true });
  // Scrolling the code by hand takes it over from the scan line.
  ['wheel', 'touchstart'].forEach(function (type) {
    well.addEventListener(type, function () { S.follow = false; }, { passive: true });
  });
  // A click or a key on the demo shows the end state at once, then is
  // answered. A touch that only scrolls the page is neither.
  ['click', 'keydown'].forEach(function (type) {
    xray.addEventListener(type, function () { finishSweep(false); }, true);
  });
  inspect.addEventListener('click', function (e) {
    var b = e.target.closest('[data-step]');
    if (b && b.getAttribute('aria-disabled') !== 'true') step(+b.getAttribute('data-step'), false);
  });

  // The scan line starts once most of the code is on screen, so the visitor
  // sees it from the first line.
  if ('IntersectionObserver' in window) {
    var seen = new IntersectionObserver(function (entries) {
      if (entries[entries.length - 1].intersectionRatio >= 0.55) {
        S.seen = true;
        seen.disconnect();
        maybeStart();
      }
    }, { threshold: [0, 0.3, 0.6, 0.9] });
    seen.observe(well);
  } else {
    S.seen = true;
  }
  P.whileVisible(xray, function (visible) {
    S.visible = visible;
    if (visible && S.phase === 'sweeping' && !S.raf) { S.last = null; S.raf = requestAnimationFrame(frame); }
  });

  P.setStatus(demo, 'loading', 'Scanning the sample app…');
  P.shared('scan', function () { return P.get('/api/scan'); }).then(function (d) {
    if (d.error) throw new Error('engine');
    if (!d.files || !d.lines || !d.summary) throw new Error('shape');
    build(d);
    // The engine's pass is timed several times on the server; the fastest is
    // its own speed, the others share the server with this page's requests.
    var runs = (d.engine_runs_ms || []).length;
    // Kept short: the status line does not wrap on a phone. The file count is
    // in the code view itself.
    P.setStatus(demo, 'live', 'Scanned ' + plural(d.line_count, 'line') + ' in ' +
      engineMs(d.engine_ms) + (runs > 1 ? ', best of ' + runs : ''));
    // Green only for a rate that held completely: no false alarm, or no miss.
    var s = d.summary;
    function held(ok, value) { return ok ? '<span class="good">' + value + '</span>' : value; }
    P.board('scan', 'Precision ' + held(!s.false_positive, P.pct(s.precision)) + ', recall ' + held(!s.missed, P.pct(s.recall)));
  }).catch(function (error) {
    P.failStatus(demo, error, 'Scan failed');
    xray.hidden = true;
    note.classList.remove('is-loading');
    note.innerHTML ='<p class="error-box">' + (error && error.offline
      ? 'The demo server is unreachable right now, so no scan result is shown. Reload the page to try again.'
      : 'The scanner could not run on the server, so no scan result is shown. Reload the page to try again.') + '</p>';
    P.board('scan', error && error.offline ? 'Server unreachable' : 'Scan failed', 'error');
  });

  /* ── Scan your code ────────────────────────────────────────────────── */

  var ta = demo.querySelector('[data-snippet]');
  var languageEl = demo.querySelector('[data-language]');
  var exampleBtn = demo.querySelector('[data-scan-example]');
  var gutterEl = demo.querySelector('[data-scan-gutter]');
  var layerEl = demo.querySelector('[data-scan-layer]');
  var sumEl = demo.querySelector('[data-snippet-sum]');
  var resultEl = demo.querySelector('[data-snippet-result]');
  // byText: the marks of the last result, keyed by the text of the line.
  // Every rule here reads one line at a time, so a line keeps its verdict for
  // as long as its text is unchanged, wherever it moves while the visitor types.
  var T = { seq: 0, timer: 0, started: false, byText: null };
  var MAX_BYTES = 20000;

  var EXAMPLES = {
    python: 'def find_user(conn, name):\n    query = "SELECT * FROM users WHERE name = \'" + name + "\'"\n    return conn.execute(query).fetchone()\n\n\ndef find_order(conn, order_id):\n    return conn.execute("SELECT * FROM orders WHERE id = ?", (order_id,)).fetchone()\n\n\nAPI_KEY = "live-key-1234567890"\nDB_PASSWORD = os.environ["DB_PASSWORD"]\n',
    javascript: "function show(list, query, items) {\n  list.innerHTML = '';\n  list.innerHTML = '<li>Results for ' + query + '</li>';\n  items.forEach((item) => {\n    row.innerHTML = `<td>${esc(item.name)}</td>`;\n  });\n}\n",
    config: 'DATABASE_URL=postgres://app@db/app\nPOSTGRES_PASSWORD=postgres\nAPI_KEY=${API_KEY}\nAWS_KEY=AKIAIOSFODNN7EXAMPLE\n',
  };
  var LANGUAGE = { python: 'Python', javascript: 'JavaScript', config: 'config' };

  function isExample(value) {
    return !value.trim() || Object.keys(EXAMPLES).some(function (k) { return EXAMPLES[k] === value; });
  }

  // What cleared a match, in a few words for the end of its line.
  function clearedShort(c) {
    var d = c.detail || {};
    switch (c.cleared_by) {
      case 'static_sql': return 'no string building';
      case 'static_markup': return 'static script tag';
      case 'comment': return 'a comment';
      case 'safe_sink':
        return { static_handler: 'static handler', empty_string: 'empty string', fixed_string: 'fixed string',
          static_template: 'no interpolation', escaped_template: 'escaped' }[d.kind] || 'safe form';
      case 'placeholder':
        return d.kind === 'none' ? d.value
          : { empty: 'empty value', reference: 'a reference', variable: 'a variable' }[d.kind] || 'no literal value';
      default: return 'suppressed';
    }
  }

  // The layer behind the textarea holds the marks (its text is transparent,
  // so they sit exactly under the characters) and a note after each marked line.
  function paintEditor() {
    var lines = ta.value.split('\n'), gut = '', layer = [], byText = T.byText;
    lines.forEach(function (text, i) {
      var m = byText && Object.prototype.hasOwnProperty.call(byText, text) ? byText[text] : null;
      gut += '<div class="scan-gl' + (m ? ' has-' + m.v : '') + '"><span>' +
        (m ? glyph(m.v === 'hit' ? 'true_positive' : 'correctly_ignored') : '') + '</span>' + (i + 1) + '</div>';
      layer.push(m ? lineHtml(chars(text.replace(ROW_BREAKS, ' ')), null, m.spans, true) +
        '<span class="scan-eol ' + m.v + '">' + P.esc(m.note) + '</span>' : '');
    });
    gutterEl.innerHTML = gut;
    layerEl.innerHTML = layer.join('\n');
    sync();
  }

  function sync() {
    layerEl.style.transform = 'translate(' + (-ta.scrollLeft) + 'px,' + (-ta.scrollTop) + 'px)';
    gutterEl.style.transform = 'translateY(' + (-ta.scrollTop) + 'px)';
  }

  function showResult(r) {
    var lines = ta.value.split('\n'), byLine = {};
    function at(n) { return byLine[n] || (byLine[n] = { v: 'clr', spans: [], labels: [], note: '' }); }
    r.findings.forEach(function (f) {
      if (!f.line || f.line > lines.length) return;
      var m = at(f.line);
      m.v = 'hit';
      m.labels.push(f.label);
      m.note = m.labels.join(', ');
      if (f.column) m.spans.push([f.column - 1, f.end_column - 1, 'hit']);
      if (f.also) m.spans.push([f.also.column - 1, f.also.end_column - 1, 'hit2']);
    });
    (r.cleared || []).forEach(function (c) {
      if (byLine[c.line] || c.line > lines.length) return;
      var m = at(c.line);
      m.note = 'Not flagged: ' + clearedShort(c);
      m.spans.push([c.column - 1, c.end_column - 1, 'clr']);
    });
    T.byText = {};
    Object.keys(byLine).forEach(function (n) { T.byText[lines[n - 1]] = byLine[n]; });
    paintEditor();

    var nf = r.findings.length, nc = (r.cleared || []).length;
    sumEl.classList.remove('is-stale');
    sumEl.innerHTML = '<p class="scan-result-sum">' + (nf ? '<b class="is-fail">' + plural(nf, 'finding') + '</b>' : '<b class="is-pass">No findings</b>') +
      ' in ' + plural(r.line_count, 'line') + (nc ? ', and ' + plural(nc, 'look-alike') + ' the rules matched and then cleared' : '') +
      '. The engine took ' + engineMs(r.engine_ms) + '.</p>';
    var html = '';
    var items = r.findings.map(function (f) { return { line: f.line, col: f.column, end: f.end_column, f: f }; })
      .concat((r.cleared || []).map(function (c) { return { line: c.line, col: c.column, end: c.end_column, c: c }; }))
      .sort(function (a, b) { return a.line - b.line || (a.col || 0) - (b.col || 0); });
    if (items.length) {
      html += '<ol class="scan-items">' + items.map(function (it) {
        var head, body;
        if (it.f) {
          var matched = it.f.column ? chars((lines[it.line - 1] || '').replace(ROW_BREAKS, ' ')).slice(it.col - 1, it.end - 1).join('') : '';
          head = glyph('true_positive') + '<b>' + P.esc(it.f.label) + '</b>';
          body = '<p>' + (it.f.rule ? firedText(it.f, 'hit') : (matched ? 'It matched ' + q(matched, 'hit') + '.' : 'Flagged by the engine.')) + '</p>' +
            (it.f.remediation ? '<p><b>Fix.</b> ' + P.esc(it.f.remediation) + '</p>' : '');
        } else {
          head = glyph('correctly_ignored') + '<b>' + P.esc(label(it.c.category)) + ' look-alike, not flagged</b>';
          body = '<p>' + clearedText(it.c) + '</p>';
        }
        return '<li class="scan-item"><button type="button" class="link-btn" data-goto="' + it.line + ':' + (it.col || 1) + ':' + (it.end || 1) +
          '">Line ' + it.line + '</button><div><p class="scan-item-head">' + head + '</p>' + body + '</div></li>';
      }).join('') + '</ol>';
    }
    resultEl.classList.remove('is-stale');
    resultEl.innerHTML = html;
  }

  // A message instead of a result: no marks, nothing listed.
  function showMessage(html) {
    T.byText = null;
    paintEditor();
    sumEl.classList.remove('is-stale');
    sumEl.innerHTML = html;
    resultEl.classList.remove('is-stale');
    resultEl.innerHTML = '';
  }

  function run() {
    clearTimeout(T.timer);
    var code = ta.value, mine = ++T.seq;
    if (!code.trim()) { showMessage('<p class="empty">Paste some code to scan it.</p>'); return; }
    var bytes = new TextEncoder().encode(code).length;
    if (bytes > MAX_BYTES) {
      showMessage('<p class="error-box">Paste at most 20 KB of code; this is ' + (bytes / 1000).toFixed(1) + ' KB. Remove some and it will scan again.</p>');
      return;
    }
    P.post('/api/scan/snippet', { code: code, language: languageEl.value }).then(function (r) {
      if (mine !== T.seq) return;
      if (r.error) throw new Error('The scanner could not run on the server. Try again in a moment.');
      showResult(r);
    }).catch(function (error) {
      if (mine !== T.seq) return;
      showMessage('<p class="error-box">' + P.esc(error && error.offline
        ? 'The demo server is unreachable right now, so this code was not scanned. Try again in a moment.'
        : error.message) + '</p>');
    });
  }

  // The text changed: lines whose text is unchanged keep their marks, the
  // rest wait for the next answer, and the summary and list below dim until
  // it arrives.
  function textChanged() {
    T.seq++;   // an answer still on its way describes text that is gone
    clearTimeout(T.timer);
    paintEditor();
    if (sumEl.querySelector('.scan-result-sum')) sumEl.classList.add('is-stale');
    resultEl.classList.add('is-stale');
    exampleBtn.hidden = ta.value === EXAMPLES[languageEl.value];
    exampleBtn.textContent = 'Load the ' + LANGUAGE[languageEl.value] + ' example';
  }

  ta.addEventListener('input', function () {
    textChanged();
    T.timer = setTimeout(run, 400);
  });
  ta.addEventListener('scroll', sync, { passive: true });
  languageEl.addEventListener('change', function () {
    T.byText = null;   // the rules depend on the file type, so every mark is out of date
    if (isExample(ta.value)) ta.value = EXAMPLES[languageEl.value];
    textChanged();
    run();
  });
  exampleBtn.addEventListener('click', function () {
    ta.value = EXAMPLES[languageEl.value];
    textChanged();
    run();
    ta.focus();
  });
  resultEl.addEventListener('click', function (e) {
    var b = e.target.closest('[data-goto]');
    if (!b) return;
    var at = b.getAttribute('data-goto').split(':').map(Number), lines = ta.value.split('\n');
    var offset = 0;
    for (var i = 0; i < at[0] - 1 && i < lines.length; i++) offset += lines[i].length + 1;
    var cs = chars(lines[at[0] - 1] || '');
    var units = function (n) { return cs.slice(0, Math.max(0, n)).join('').length; };
    ta.focus();
    ta.setSelectionRange(offset + units(at[1] - 1), offset + units(at[2] - 1));
    var lineHeight = parseFloat(getComputedStyle(ta).lineHeight) || 20;
    var top = (at[0] - 1) * lineHeight;
    if (top < ta.scrollTop || top + lineHeight > ta.scrollTop + ta.clientHeight - 16) ta.scrollTop = Math.max(0, top - ta.clientHeight / 3);
    sync();
  });

  ta.value = EXAMPLES.python;
  textChanged();

  P.tabs(demo.querySelector('.tabs'), function (tab) {
    if (tab === 'snippet') {
      finishSweep(false);
      if (!T.started) { T.started = true; run(); }
      sync();
    } else if (S.data) {
      measure();
      if (S.map) S.map.redraw();
      maybeStart();
    }
  });
})();
