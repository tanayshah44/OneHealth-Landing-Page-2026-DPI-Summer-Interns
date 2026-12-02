/*
  Live Dashboards charts — interactive-center.html

  Draws the three West Nile virus panels from the small JSON files in data/
  (written by scripts/fetch_data.py). No third-party APIs are called from the
  browser and there are no dependencies: charts are plain SVG.

  Accessibility (README > Accessibility):
    - each chart is an <svg role="img"> with a <title> and a <desc> that
      states what the chart shows in words
    - every number in the chart is also in a real <table>, inside a native
      <details> toggle (keyboard operable with no extra JS)
    - colors come from tokens.css; every mark and text color used here was
      checked for >= 4.5:1 contrast on the white chart card
    - the only animation (bars growing in) is defined in CSS behind
      prefers-reduced-motion: no-preference
    - charts are drawn at the real container width (redrawn on resize), so
      text stays readable on phones instead of being scaled down

  Tab switching stays in js/main.js. Hidden panels have zero width, so each
  chart waits (via ResizeObserver) until its panel is shown to draw itself.
*/

(function () {
  'use strict';

  var SVG_NS = 'http://www.w3.org/2000/svg';
  var idCounter = 0;

  /* ---------------- small helpers ---------------- */

  function el(tag, attrs, text) {
    var node = document.createElement(tag);
    setAttrs(node, attrs);
    if (text != null) node.textContent = text;
    return node;
  }

  function svgEl(tag, attrs, text) {
    var node = document.createElementNS(SVG_NS, tag);
    setAttrs(node, attrs);
    if (text != null) node.textContent = text;
    return node;
  }

  function setAttrs(node, attrs) {
    if (!attrs) return;
    Object.keys(attrs).forEach(function (key) {
      if (attrs[key] != null) node.setAttribute(key, attrs[key]);
    });
  }

  function uid(prefix) {
    idCounter += 1;
    return prefix + '-' + idCounter;
  }

  function fmt(n) {
    return Number(n).toLocaleString('en-US');
  }

  // ISO "YYYY-MM-DD" -> Date at UTC midnight (avoids timezone day shifts)
  function parseDate(iso) {
    var p = iso.split('-');
    return new Date(Date.UTC(+p[0], +p[1] - 1, +p[2]));
  }

  function fmtDate(iso, opts) {
    return parseDate(iso).toLocaleDateString('en-US', Object.assign(
      { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }, opts || {}
    ));
  }

  function plural(n, one, many) {
    return fmt(n) + ' ' + (n === 1 ? one : many);
  }

  // A "nice" axis maximum (1, 2, 2.5, 5 x 10^n) and a tick step for it
  function niceScale(max, tickCount) {
    if (max <= 0) return { max: 1, step: 1 };
    var rough = max / tickCount;
    var mag = Math.pow(10, Math.floor(Math.log10(rough)));
    var step = [1, 2, 2.5, 5, 10].map(function (m) { return m * mag; })
      .filter(function (s) { return s >= rough; })[0];
    step = Math.max(1, step); // whole people/horses/batches only
    return { max: Math.ceil(max / step) * step, step: step };
  }

  /* ---------------- shared building blocks ---------------- */

  function statRow(stats) {
    var dl = el('dl', { class: 'viz__stats' });
    stats.forEach(function (s) {
      var item = el('div', { class: 'viz__stat' + (s.muted ? ' viz__stat--muted' : '') });
      item.appendChild(el('dt', { class: 'viz__stat-label' }, s.label));
      item.appendChild(el('dd', { class: 'viz__stat-value' }, s.value));
      dl.appendChild(item);
    });
    return dl;
  }

  function dataTable(caption, headers, rows) {
    var details = el('details', { class: 'viz__table-toggle' });
    details.appendChild(el('summary', null, 'Show the numbers as a table'));
    // Scrollable, so it must be focusable for keyboard users to scroll it
    var wrap = el('div', {
      class: 'viz__table-wrap', tabindex: '0', role: 'region', 'aria-label': caption
    });
    var table = el('table', { class: 'viz__table' });
    table.appendChild(el('caption', null, caption));
    var thead = el('thead');
    var tr = el('tr');
    headers.forEach(function (h) { tr.appendChild(el('th', { scope: 'col' }, h)); });
    thead.appendChild(tr);
    table.appendChild(thead);
    var tbody = el('tbody');
    rows.forEach(function (r) {
      var row = el('tr');
      r.forEach(function (cell, i) {
        row.appendChild(el(i === 0 ? 'th' : 'td', i === 0 ? { scope: 'row' } : null, cell));
      });
      tbody.appendChild(row);
    });
    table.appendChild(tbody);
    wrap.appendChild(table);
    details.appendChild(wrap);
    return details;
  }

  function legend(items) {
    var ul = el('ul', { class: 'viz__legend' });
    items.forEach(function (item) {
      var li = el('li', { class: 'viz__legend-item' });
      li.appendChild(el('span', {
        class: 'viz__swatch viz__swatch--' + item.kind,
        'aria-hidden': 'true'
      }));
      li.appendChild(document.createTextNode(item.label));
      ul.appendChild(li);
    });
    return ul;
  }

  function noteList(notes) {
    var ul = el('ul', { class: 'viz__notes' });
    notes.forEach(function (n) { ul.appendChild(el('li', null, n)); });
    return ul;
  }

  /**
   * Make an SVG sized to the figure, with an accessible name/description.
   * Returns { svg, plot } where plot is the inner drawing area.
   */
  function makeSvg(figure, title, desc, margin) {
    var width = Math.round(figure.clientWidth);
    var narrow = width < 480;
    var height = narrow ? 240 : 300;
    var titleId = uid('viz-title');
    var descId = uid('viz-desc');

    var svg = svgEl('svg', {
      class: 'viz__svg',
      width: width,
      height: height,
      viewBox: '0 0 ' + width + ' ' + height,
      role: 'img',
      'aria-labelledby': titleId + ' ' + descId
    });
    svg.appendChild(svgEl('title', { id: titleId }, title));
    svg.appendChild(svgEl('desc', { id: descId }, desc));

    var m = margin;
    return {
      svg: svg,
      narrow: narrow,
      left: m.left,
      top: m.top,
      width: width - m.left - m.right,
      height: height - m.top - m.bottom,
      totalHeight: height
    };
  }

  // Horizontal gridlines + y-axis numbers
  function yAxis(c, scale) {
    var g = svgEl('g', { class: 'viz__axis', 'aria-hidden': 'true' });
    for (var v = 0; v <= scale.max; v += scale.step) {
      var y = c.top + c.height - (v / scale.max) * c.height;
      g.appendChild(svgEl('line', {
        class: v === 0 ? 'viz__baseline' : 'viz__grid',
        x1: c.left, x2: c.left + c.width, y1: y, y2: y
      }));
      g.appendChild(svgEl('text', {
        x: c.left - 8, y: y, 'text-anchor': 'end', 'dominant-baseline': 'middle'
      }, fmt(v)));
    }
    c.svg.appendChild(g);
  }

  // Month labels under a date-based x axis. `xFor` maps a Date to x.
  function monthAxis(c, start, end, xFor) {
    var g = svgEl('g', { class: 'viz__axis', 'aria-hidden': 'true' });
    var d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
    var every = c.narrow ? 2 : 1; // skip months on small screens
    var i = 0;
    while (d <= end) {
      if (i % every === 0) {
        var x = xFor(d);
        g.appendChild(svgEl('line', {
          class: 'viz__tick', x1: x, x2: x, y1: c.top + c.height, y2: c.top + c.height + 5
        }));
        g.appendChild(svgEl('text', {
          x: x, y: c.top + c.height + 20, 'text-anchor': 'middle'
        }, d.toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short' })));
      }
      d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
      i += 1;
    }
    c.svg.appendChild(g);
  }

  /* ---------------- 1. Human: cumulative cases, this year vs last ---------------- */

  function humanView(data) {
    var weeks = data.illinois.weeks;
    var last = weeks[weeks.length - 1];
    var year = data.year;
    var asOf = fmtDate(data.latest_week_ending);

    return {
      updated: 'Data last updated ' + fmtDate(data.source.updated) +
        ', covering cases through the week ending ' + asOf + '.',

      stats: statRow([
        { label: 'Illinois, ' + year + ' so far', value: fmt(last.ytd) },
        { label: 'Illinois, same point in ' + (year - 1), value: fmt(last.prev_ytd), muted: true },
        { label: 'Whole U.S., ' + year + ' so far', value: fmt(data.us.ytd), muted: true }
      ]),

      legend: legend([
        { kind: 'human', label: String(year) },
        { kind: 'previous', label: (year - 1) + ' (same week)' }
      ]),

      table: dataTable(
        'People in Illinois reported sick with West Nile virus, added up week by week',
        ['Week ending', String(year), (year - 1) + ' (same week)'],
        weeks.map(function (w) {
          return [
            fmtDate(w.week_ending),
            w.ytd == null ? 'Not available' : fmt(w.ytd),
            w.prev_ytd == null ? 'Not available' : fmt(w.prev_ytd)
          ];
        })
      ),

      notes: noteList(data.notes),

      draw: function (figure) {
        var maxVal = Math.max.apply(null, weeks.map(function (w) {
          return Math.max(w.ytd || 0, w.prev_ytd || 0);
        }));
        var scale = niceScale(maxVal, 4);
        var desc = 'Line chart. By the week ending ' + asOf + ', ' +
          plural(last.ytd, 'person', 'people') + ' in Illinois had been reported sick with West Nile virus in ' +
          year + ', compared with ' + fmt(last.prev_ytd) + ' at the same point in ' + (year - 1) +
          '.';

        var c = makeSvg(figure, 'Illinois West Nile virus cases in people, ' + year + ' compared with ' + (year - 1), desc,
          { top: 16, right: 76, bottom: 32, left: 44 });

        var start = parseDate(weeks[0].week_ending);
        var end = parseDate(last.week_ending);
        var span = end - start || 1;
        function xFor(d) { return c.left + ((d - start) / span) * c.width; }
        function yFor(v) { return c.top + c.height - (v / scale.max) * c.height; }

        yAxis(c, scale);
        monthAxis(c, start, end, xFor);

        // Step lines: a running total only changes when a new week is reported.
        // Weeks CDC marked unavailable (null) break the line rather than guess.
        function stepPath(key) {
          var d = '';
          var prev = null;
          weeks.forEach(function (w) {
            var v = w[key];
            var x = xFor(parseDate(w.week_ending));
            if (v == null) { prev = null; return; }
            d += prev == null ? 'M' + x + ',' + yFor(v) : 'H' + x + 'V' + yFor(v);
            prev = v;
          });
          return d;
        }

        [['prev_ytd', 'viz__line viz__line--previous'], ['ytd', 'viz__line viz__line--human']]
          .forEach(function (s) {
            c.svg.appendChild(svgEl('path', { class: s[1], d: stepPath(s[0]), 'aria-hidden': 'true' }));
          });

        // Direct labels at the end of each line (so color isn't the only cue)
        var labels = [
          { v: last.ytd, text: String(year) + ': ' + fmt(last.ytd), cls: 'viz__end-label--human' },
          { v: last.prev_ytd, text: String(year - 1) + ': ' + fmt(last.prev_ytd), cls: 'viz__end-label--previous' }
        ];
        var y0 = yFor(labels[0].v);
        var y1 = yFor(labels[1].v);
        if (Math.abs(y0 - y1) < 16) { // keep the two labels from overlapping
          if (y0 >= y1) { y0 = y1 + 16; } else { y1 = y0 + 16; }
        }
        var g = svgEl('g', { 'aria-hidden': 'true' });
        [y0, y1].forEach(function (y, i) {
          g.appendChild(svgEl('text', {
            class: 'viz__end-label ' + labels[i].cls,
            x: c.left + c.width + 6, y: y, 'dominant-baseline': 'middle'
          }, c.narrow ? fmt(labels[i].v) : labels[i].text));
        });
        c.svg.appendChild(g);
        return c.svg;
      }
    };
  }

  /* ---------------- 2. Animal: horses and birds per year ---------------- */

  function animalView(data) {
    var years = data.years;
    var latest = years[years.length - 1];
    var counties = data.horse_counties;
    var zeroBirdYears = years.filter(function (y) { return y.birds === 0; })
      .map(function (y) { return y.year; });

    var notes = data.notes.slice();
    if (zeroBirdYears.length) {
      notes.push('IDPH reports no positive birds for ' + zeroBirdYears.join(' and ') + '.');
    }

    return {
      updated: 'Data last updated ' + fmtDate(data.source.updated) + '.',

      stats: statRow([
        { label: 'Horses, ' + latest.year, value: fmt(latest.horses) },
        { label: 'Counties with sick horses', value: fmt(counties.length), muted: true },
        { label: 'Birds, ' + latest.year, value: fmt(latest.birds), muted: true }
      ]),

      legend: legend([
        { kind: 'animal', label: 'Horses' },
        { kind: 'birds', label: 'Wild birds' }
      ]),

      table: (function () {
        var wrap = document.createDocumentFragment();
        wrap.appendChild(dataTable(
          'Horses and wild birds in Illinois that tested positive for West Nile virus, by year',
          ['Year', 'Horses', 'Wild birds'],
          years.map(function (y) { return [String(y.year), fmt(y.horses), fmt(y.birds)]; })
        ));
        if (counties.length) {
          var t = dataTable(
            'Horses that tested positive in ' + latest.year + ', by county',
            ['County', 'Horses'],
            counties.map(function (c) { return [c.county, fmt(c.horses)]; })
          );
          t.querySelector('summary').textContent = 'Show ' + latest.year + ' horses by county';
          wrap.appendChild(t);
        }
        return wrap;
      })(),

      notes: noteList(notes),

      draw: function (figure) {
        var maxVal = Math.max.apply(null, years.map(function (y) { return Math.max(y.horses, y.birds); }));
        var scale = niceScale(maxVal, 4);
        var desc = 'Bar chart of ' + years[0].year + ' to ' + latest.year + '. ' +
          years.map(function (y) {
            return y.year + ': ' + plural(y.horses, 'horse', 'horses') + ', ' + plural(y.birds, 'bird', 'birds');
          }).join('; ') + '.';

        var c = makeSvg(figure, 'Horses and wild birds with West Nile virus in Illinois by year', desc,
          { top: 22, right: 8, bottom: 32, left: 40 });
        function yFor(v) { return c.top + c.height - (v / scale.max) * c.height; }

        yAxis(c, scale);

        var band = c.width / years.length;
        var barW = Math.max(4, Math.min(28, band * 0.36));
        var gap = 2;
        var g = svgEl('g', { 'aria-hidden': 'true' });

        years.forEach(function (y, i) {
          var cx = c.left + band * i + band / 2;
          [['horses', 'viz__bar--animal', cx - barW - gap / 2],
           ['birds', 'viz__bar--birds', cx + gap / 2]].forEach(function (s) {
            var v = y[s[0]];
            var top = yFor(v);
            if (v > 0) {
              g.appendChild(svgEl('rect', {
                class: 'viz__bar ' + s[1], x: s[2], y: top, width: barW, height: c.top + c.height - top
              }));
            }
            // Value labels only where there's room for them
            if (!c.narrow || band >= 44) {
              g.appendChild(svgEl('text', {
                class: 'viz__value', x: s[2] + barW / 2, y: top - 5, 'text-anchor': 'middle'
              }, fmt(v)));
            }
          });
          var label = c.narrow ? "'" + String(y.year).slice(2) : String(y.year);
          g.appendChild(svgEl('text', {
            class: 'viz__axis-text', x: cx, y: c.top + c.height + 20, 'text-anchor': 'middle'
          }, label));
        });
        c.svg.appendChild(g);
        return c.svg;
      }
    };
  }

  /* ---------------- 3. Environment: positive mosquito batches per week ---------------- */

  function environmentView(data) {
    var weekly = data.weekly;
    var years = data.years;
    var latest = years[years.length - 1];
    var prev = years[years.length - 2];

    var peak = weekly.reduce(function (best, w) { return w.batches > best.batches ? w : best; },
      weekly[0] || { batches: 0 });

    return {
      updated: 'Data last updated ' + fmtDate(data.source.updated) + '.',

      stats: statRow([
        { label: 'Positive batches, ' + latest.year, value: fmt(latest.batches) },
        { label: 'Positive batches, ' + prev.year, value: fmt(prev.batches), muted: true },
        { label: 'Counties with positives', value: fmt(data.counties_with_positives), muted: true }
      ]),

      legend: null,

      table: (function () {
        var wrap = document.createDocumentFragment();
        if (weekly.length) {
          wrap.appendChild(dataTable(
            'Positive mosquito batches in Illinois in ' + latest.year + ', by week collected',
            ['Week starting', 'Positive batches'],
            weekly.map(function (w) { return [fmtDate(w.week_start), fmt(w.batches)]; })
          ));
        }
        var t = dataTable(
          'Positive mosquito batches in Illinois, by year',
          ['Year', 'Positive batches'],
          years.map(function (y) { return [String(y.year), fmt(y.batches)]; })
        );
        t.querySelector('summary').textContent = 'Show totals for every year';
        wrap.appendChild(t);
        if (data.top_counties.length) {
          var tc = dataTable(
            'Counties with the most positive batches in ' + latest.year,
            ['County', 'Positive batches'],
            data.top_counties.map(function (c) { return [c.county, fmt(c.batches)]; })
          );
          tc.querySelector('summary').textContent = 'Show the top ' + data.top_counties.length + ' counties';
          wrap.appendChild(tc);
        }
        return wrap;
      })(),

      notes: noteList(data.notes),

      draw: function (figure) {
        if (!weekly.length) return null; // fetch script dropped it; stats + table still show
        var scale = niceScale(peak.batches, 4);
        var desc = 'Bar chart of positive mosquito batches in Illinois for each week of ' + latest.year +
          ', from the week of ' + fmtDate(weekly[0].week_start) + ' to the week of ' +
          fmtDate(weekly[weekly.length - 1].week_start) + '. The highest week was ' +
          fmtDate(peak.week_start) + ' with ' + plural(peak.batches, 'positive batch', 'positive batches') +
          '. ' + fmt(latest.batches) + ' positive batches in total.';

        var c = makeSvg(figure, 'Positive mosquito batches in Illinois by week, ' + latest.year, desc,
          { top: 22, right: 8, bottom: 32, left: 44 });

        var start = parseDate(weekly[0].week_start);
        var end = new Date(parseDate(weekly[weekly.length - 1].week_start).getTime() + 7 * 864e5);
        var span = end - start;
        function xFor(d) { return c.left + ((d - start) / span) * c.width; }
        function yFor(v) { return c.top + c.height - (v / scale.max) * c.height; }

        yAxis(c, scale);
        monthAxis(c, start, end, xFor);

        var band = c.width / weekly.length;
        var barW = Math.max(2, band - Math.max(1, band * 0.2));
        var g = svgEl('g', { 'aria-hidden': 'true' });
        weekly.forEach(function (w, i) {
          if (w.batches <= 0) return;
          var top = yFor(w.batches);
          g.appendChild(svgEl('rect', {
            class: 'viz__bar viz__bar--environment',
            x: c.left + band * i + (band - barW) / 2, y: top, width: barW, height: c.top + c.height - top
          }));
        });
        // Label only the peak week, so the chart stays readable
        var pi = weekly.indexOf(peak);
        g.appendChild(svgEl('text', {
          class: 'viz__value', x: c.left + band * pi + band / 2, y: yFor(peak.batches) - 6, 'text-anchor': 'middle'
        }, 'Peak: ' + fmt(peak.batches)));
        c.svg.appendChild(g);
        return c.svg;
      }
    };
  }

  var VIEWS = { human: humanView, animal: animalView, environment: environmentView };

  /* ---------------- mount ---------------- */

  function showError(viz) {
    var body = viz.querySelector('.viz__body');
    body.textContent = '';
    body.appendChild(el('p', { class: 'viz__status viz__status--error' },
      'Sorry, this chart couldn’t load. Try refreshing the page, or use the source link below to see the data.'));
  }

  function mount(viz, data) {
    var view = VIEWS[viz.getAttribute('data-viz')](data);
    var body = viz.querySelector('.viz__body');
    body.textContent = '';

    body.appendChild(view.stats);
    if (view.legend) body.appendChild(view.legend);

    var figure = el('div', { class: 'viz__figure' });
    body.appendChild(figure);
    body.appendChild(view.table);
    body.appendChild(view.notes);

    var updated = viz.querySelector('[data-updated]');
    if (updated) updated.textContent = view.updated;

    // Draw at the real width; redraw when it changes (tab shown, rotation, resize).
    // Bars animate in on the first draw only (and only without reduced motion — see CSS).
    var lastWidth = 0;
    var firstDraw = true;
    function draw() {
      var w = Math.round(figure.clientWidth);
      if (!w || w === lastWidth) return;
      lastWidth = w;
      figure.textContent = '';
      var svg = view.draw(figure);
      if (!svg) { figure.hidden = true; return; }
      if (firstDraw) { svg.classList.add('viz__svg--enter'); firstDraw = false; }
      figure.appendChild(svg);
    }

    if ('ResizeObserver' in window) {
      new ResizeObserver(draw).observe(figure);
    } else {
      window.addEventListener('resize', draw);
      document.querySelectorAll('.dashboard__tab').forEach(function (t) {
        t.addEventListener('click', function () { setTimeout(draw, 0); });
      });
    }
    draw();
  }

  function init() {
    var panels = document.querySelectorAll('.viz[data-src]');
    Array.prototype.forEach.call(panels, function (viz) {
      if (!VIEWS[viz.getAttribute('data-viz')]) return;
      fetch(viz.getAttribute('data-src'))
        .then(function (res) {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          return res.json();
        })
        .then(function (data) { mount(viz, data); })
        .catch(function (err) {
          showError(viz);
          if (window.console) console.error('Dashboard data failed to load:', err);
        });
    });
  }

  init();
})();
