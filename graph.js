/* The Constellation — a 3D map of the Intellectual Encounters library.
 *
 * No libraries. Canvas 2D with hand-rolled perspective projection, a
 * force-directed layout solved in three dimensions, and an orbit camera.
 * Everything below is deliberately dependency-free so the page keeps working
 * offline and never fetches from a CDN.
 */
(function () {
  'use strict';

  var canvas = document.getElementById('stage');
  var ctx = canvas.getContext('2d');
  var tip = document.getElementById('tip');
  var hint = document.getElementById('hint');
  var panel = document.getElementById('panel');
  var panelBody = document.getElementById('panel-body');
  var searchInput = document.getElementById('search');

  var reduceMotion = window.matchMedia &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ------------------------------------------------------------------ *
   * Deterministic randomness — the layout should look the same for
   * everyone, so we seed our own generator instead of Math.random.
   * ------------------------------------------------------------------ */
  function makeRng(seed) {
    var s = seed >>> 0;
    return function () {
      s = (s + 0x6d2b79f5) >>> 0;
      var t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /* ------------------------------------------------------------------ *
   * State
   * ------------------------------------------------------------------ */
  var nodes = [], links = [], byId = {};
  var adjacency = {};              // node id -> array of neighbour ids
  var show = { chapter: true, theme: true };
  var spinning = !reduceMotion;
  var hovered = null, selected = null, matched = null;

  var cam = { yaw: 0.6, pitch: -0.25, dist: 900, targetDist: 900 };
  var camAnim = null;              // active fly-to tween
  var DPR = 1, W = 0, H = 0;
  var FOCAL = 780;
  var t0 = 0;
  var contentRadius = 480;         // bounding radius of the layout
  var fitDist = 900;               // distance at which the whole map fits
  var viewCX = 0, viewCY = 0;      // projection centre (shifts for the panel)

  /* ------------------------------------------------------------------ *
   * Load
   * ------------------------------------------------------------------ */
  fetch('data/graph.json')
    .then(function (r) { if (!r.ok) throw new Error('graph.json'); return r.json(); })
    .then(init)
    .catch(function () {
      hint.textContent = 'Could not load the map. If you opened this file directly, run a local server instead.';
      hint.classList.remove('hide');
    });

  function init(data) {
    nodes = data.nodes.map(function (n) {
      return {
        id: n.id, type: n.type, label: n.label, title: n.title,
        subject: n.subject, description: n.description, book: n.book,
        color: n.color, href: n.href, hrefs: n.hrefs, books: n.books,
        order: n.order, chapters: n.chapters,
        x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0,
        sx: 0, sy: 0, sr: 0, depth: 0, vis: true, phase: 0
      };
    });
    nodes.forEach(function (n) { byId[n.id] = n; });
    links = data.links.filter(function (l) { return byId[l.source] && byId[l.target]; });

    links.forEach(function (l) {
      (adjacency[l.source] = adjacency[l.source] || []).push(l.target);
      (adjacency[l.target] = adjacency[l.target] || []).push(l.source);
    });

    var c = data.counts;
    document.getElementById('counts').textContent = window.innerWidth < 620
      ? c.books + ' books · ' + c.chapters + ' chapters'
      : c.books + ' books · ' + c.chapters + ' chapters · ' + c.themes + ' themes';

    seedPositions();
    relax(420);
    buildFallbackLinks();
    resize();
    cam.dist = cam.targetDist = fitDist;
    bindEvents();
    requestAnimationFrame(frame);
    setTimeout(function () { hint.classList.add('hide'); }, 5200);
  }

  /* ------------------------------------------------------------------ *
   * Layout — books on a wide ring, their chapters clustered nearby,
   * themes lifted out of the plane so cross-links arc through the middle.
   * ------------------------------------------------------------------ */
  function seedPositions() {
    var rng = makeRng(20260730);
    var books = nodes.filter(function (n) { return n.type === 'book'; });
    var themes = nodes.filter(function (n) { return n.type === 'theme'; });

    books.forEach(function (b, i) {
      var a = (i / books.length) * Math.PI * 2;
      b.x = Math.cos(a) * 330;
      b.z = Math.sin(a) * 330;
      b.y = (rng() - 0.5) * 120;
    });
    themes.forEach(function (t, i) {
      var a = (i / themes.length) * Math.PI * 2 + 0.3;
      var up = i % 2 === 0 ? 1 : -1;
      t.x = Math.cos(a) * 150;
      t.z = Math.sin(a) * 150;
      t.y = up * (180 + rng() * 90);
    });
    nodes.filter(function (n) { return n.type === 'chapter'; }).forEach(function (c) {
      var parent = byId[(adjacency[c.id] || []).find(function (id) { return /^book:/.test(id); })];
      var base = parent || { x: 0, y: 0, z: 0 };
      c.x = base.x + (rng() - 0.5) * 190;
      c.y = base.y + (rng() - 0.5) * 190;
      c.z = base.z + (rng() - 0.5) * 190;
    });
    nodes.forEach(function (n) { n.phase = rng() * Math.PI * 2; });
  }

  function restLength(l) {
    return l.kind === 'contains' ? 105 : 340;
  }
  function nodeMass(n) {
    return n.type === 'book' ? 3.2 : n.type === 'theme' ? 3.4 : 1;
  }

  /* A few hundred iterations of spring/repulsion relaxation. 84 nodes makes
   * the naive O(n^2) pass free, and solving up front means no jitter later. */
  function relax(iterations) {
    var i, j, a, b, dx, dy, dz, d, f;
    for (var step = 0; step < iterations; step++) {
      var cool = 1 - step / iterations;

      for (i = 0; i < nodes.length; i++) {
        for (j = i + 1; j < nodes.length; j++) {
          a = nodes[i]; b = nodes[j];
          dx = b.x - a.x; dy = b.y - a.y; dz = b.z - a.z;
          d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 0.01;
          if (d > 900) continue;
          f = (14000 * nodeMass(a) * nodeMass(b)) / (d * d);
          // themes gravitate to the middle because they touch many books, so
          // push them apart from each other harder to keep that hub legible
          if (a.type === 'theme' && b.type === 'theme') f *= 2.6;
          f = Math.min(f, 60);
          dx /= d; dy /= d; dz /= d;
          a.vx -= dx * f; a.vy -= dy * f; a.vz -= dz * f;
          b.vx += dx * f; b.vy += dy * f; b.vz += dz * f;
        }
      }

      for (i = 0; i < links.length; i++) {
        a = byId[links[i].source]; b = byId[links[i].target];
        dx = b.x - a.x; dy = b.y - a.y; dz = b.z - a.z;
        d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 0.01;
        f = (d - restLength(links[i])) * 0.06;
        dx /= d; dy /= d; dz /= d;
        a.vx += dx * f; a.vy += dy * f; a.vz += dz * f;
        b.vx -= dx * f; b.vy -= dy * f; b.vz -= dz * f;
      }

      for (i = 0; i < nodes.length; i++) {
        a = nodes[i];
        a.vx -= a.x * 0.004; a.vy -= a.y * 0.003; a.vz -= a.z * 0.004;
        var damp = 0.72 * cool + 0.12;
        a.x += (a.vx *= damp); a.y += (a.vy *= damp); a.z += (a.vz *= damp);
      }
    }
    var radii = [];
    nodes.forEach(function (n) {
      n.hx = n.x; n.hy = n.y; n.hz = n.z;   // home position for the drift
      n.vx = n.vy = n.vz = 0;
      radii.push(Math.sqrt(n.x * n.x + n.y * n.y + n.z * n.z));
    });
    // 90th percentile, not the maximum: one flung-out chapter should not
    // decide the framing for the other eighty-three nodes.
    radii.sort(function (a, b) { return a - b; });
    contentRadius = Math.max(120, radii[Math.floor(radii.length * 0.9)] || 480);
  }

  /* ------------------------------------------------------------------ *
   * Projection
   * ------------------------------------------------------------------ */
  function project(n, time) {
    // gentle breathing so the map feels alive without the layout moving
    var bob = reduceMotion ? 0 : Math.sin(time * 0.0006 + n.phase) * 7;
    var x = n.hx, y = n.hy + bob, z = n.hz;

    var cy = Math.cos(cam.yaw), sy = Math.sin(cam.yaw);
    var x1 = x * cy - z * sy;
    var z1 = x * sy + z * cy;

    var cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch);
    var y2 = y * cp - z1 * sp;
    var z2 = y * sp + z1 * cp;

    var camZ = z2 + cam.dist;
    n.depth = camZ;
    if (camZ < 40) { n.sr = 0; return false; }

    var s = FOCAL / camZ;
    n.sx = viewCX + x1 * s;
    n.sy = viewCY + y2 * s;
    n.sr = baseRadius(n) * s;
    return true;
  }

  function baseRadius(n) {
    return n.type === 'book' ? 15 : n.type === 'theme' ? 9.5 : 5.2;
  }

  /* Depth haze: far nodes fade into the background. Measured relative to the
   * current camera distance so the effect holds at any zoom level. */
  function depthAlpha(camZ) {
    var span = contentRadius * 2 || 1;
    var k = (camZ - (cam.dist - contentRadius)) / span;   // 0 = nearest, 1 = farthest
    return Math.max(0.16, Math.min(1, 1 - 0.8 * k));
  }

  /* ------------------------------------------------------------------ *
   * Visibility, highlight sets
   * ------------------------------------------------------------------ */
  function applyVisibility() {
    nodes.forEach(function (n) {
      n.vis = n.type === 'book' ? true : !!show[n.type];
    });
    if (selected && !selected.vis) closePanel();
  }

  function activeId() {
    return (hovered && hovered.id) || (selected && selected.id) || null;
  }

  function isNear(id) {
    var act = activeId();
    if (!act) return true;
    if (id === act) return true;
    return (adjacency[act] || []).indexOf(id) !== -1;
  }

  /* ------------------------------------------------------------------ *
   * Render
   * ------------------------------------------------------------------ */
  var stars = null;
  function makeStars() {
    var rng = makeRng(7);
    stars = [];
    var count = Math.round((W * H) / 14000);
    for (var i = 0; i < count; i++) {
      stars.push({ x: rng() * W, y: rng() * H, r: rng() * 1.1 + 0.2, a: rng() * 0.5 + 0.08, p: rng() * 6.28 });
    }
  }

  function frame(time) {
    if (!t0) t0 = time;
    var t = time - t0;

    if (camAnim) stepCamAnim(t);
    else if (spinning) cam.yaw += 0.0013;

    cam.dist += (cam.targetDist - cam.dist) * 0.09;

    draw(t);
    requestAnimationFrame(frame);
  }

  function draw(time) {
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, W, H);

    // keep the map out from under the detail panel on wide screens
    var panelShift = (panel.classList.contains('open') && W > 620)
      ? Math.min(384, W * 0.24) / 2 : 0;
    viewCX += ((W / 2 - panelShift) - viewCX) * 0.12;
    viewCY += ((H * 0.45) - viewCY) * 0.12;

    // background wash
    var g = ctx.createRadialGradient(W / 2, H * 0.45, 0, W / 2, H * 0.45, Math.max(W, H) * 0.75);
    g.addColorStop(0, '#12121c');
    g.addColorStop(1, '#07070c');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);

    // starfield
    ctx.save();
    for (var i = 0; i < stars.length; i++) {
      var s = stars[i];
      var tw = reduceMotion ? 1 : 0.72 + 0.28 * Math.sin(time * 0.001 + s.p);
      ctx.globalAlpha = s.a * tw;
      ctx.fillStyle = '#cfd6e6';
      ctx.beginPath();
      ctx.arc(s.x, s.y, s.r, 0, 6.2832);
      ctx.fill();
    }
    ctx.restore();

    // project everything once
    var visible = [];
    for (i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (!n.vis) continue;
      if (project(n, time)) visible.push(n);
    }

    drawLinks(time);

    // painter's algorithm: far nodes first
    visible.sort(function (a, b) { return b.depth - a.depth; });
    for (i = 0; i < visible.length; i++) drawNode(visible[i], time);

    drawLabels(visible);
  }

  function drawLinks(time) {
    var act = activeId();
    ctx.lineCap = 'round';
    for (var i = 0; i < links.length; i++) {
      var a = byId[links[i].source], b = byId[links[i].target];
      if (!a.vis || !b.vis || a.sr <= 0 || b.sr <= 0) continue;

      var lit = act && (a.id === act || b.id === act);
      var dim = act && !lit;
      var avg = (a.depth + b.depth) / 2;
      var alpha = depthAlpha(avg) * (links[i].kind === 'contains' ? 0.3 : 0.42);
      if (lit) alpha = Math.min(1, alpha * 3.2);
      if (dim) alpha *= 0.16;

      ctx.globalAlpha = alpha;
      ctx.lineWidth = Math.max(0.4, (lit ? 1.7 : 0.85) * (FOCAL / avg));

      if (lit) {
        var lg = ctx.createLinearGradient(a.sx, a.sy, b.sx, b.sy);
        lg.addColorStop(0, a.color);
        lg.addColorStop(1, b.color);
        ctx.strokeStyle = lg;
      } else {
        ctx.strokeStyle = links[i].kind === 'contains' ? '#5d6478' : '#7d7f96';
      }

      // slight arc gives the field depth rather than a flat web
      var mx = (a.sx + b.sx) / 2, my = (a.sy + b.sy) / 2;
      var nx = -(b.sy - a.sy), ny = (b.sx - a.sx);
      var len = Math.sqrt(nx * nx + ny * ny) || 1;
      var lift = Math.min(38, len * 0.09);
      ctx.beginPath();
      ctx.moveTo(a.sx, a.sy);
      ctx.quadraticCurveTo(mx + (nx / len) * lift, my + (ny / len) * lift, b.sx, b.sy);
      ctx.stroke();

      // a travelling spark along lit edges
      if (lit && !reduceMotion) {
        var k = ((time * 0.0004) % 1);
        var px = a.sx + (b.sx - a.sx) * k, py = a.sy + (b.sy - a.sy) * k;
        ctx.globalAlpha = 0.85 * (1 - Math.abs(k - 0.5) * 1.2);
        ctx.fillStyle = '#fff';
        ctx.beginPath();
        ctx.arc(px, py, 1.9, 0, 6.2832);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
  }

  function drawNode(n, time) {
    var act = activeId();
    var lit = act ? isNear(n.id) : true;
    var isAct = n.id === act;
    var isMatch = matched && matched.indexOf(n.id) !== -1;
    var alpha = depthAlpha(n.depth) * (lit ? 1 : 0.2) * (matched && !isMatch ? 0.18 : 1);
    var r = n.sr * (isAct ? 1.35 : 1) * (isMatch ? 1.25 : 1);
    if (r <= 0.3) return;

    // halo — capped so nodes near the camera don't balloon into blobs
    var haloR = Math.min(r * (n.type === 'chapter' ? 3.2 : 4.4), Math.min(W, H) * 0.16);
    var hg = ctx.createRadialGradient(n.sx, n.sy, 0, n.sx, n.sy, haloR);
    hg.addColorStop(0, n.color);
    hg.addColorStop(0.35, n.color);
    hg.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.globalAlpha = alpha * (isAct ? 0.42 : n.type === 'book' ? 0.24 : 0.14);
    ctx.fillStyle = hg;
    ctx.beginPath();
    ctx.arc(n.sx, n.sy, haloR, 0, 6.2832);
    ctx.fill();

    // pulse ring on the active node
    if (isAct && !reduceMotion) {
      var pr = r * (1.9 + 0.5 * Math.sin(time * 0.004));
      ctx.globalAlpha = alpha * 0.5;
      ctx.strokeStyle = n.color;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(n.sx, n.sy, pr, 0, 6.2832);
      ctx.stroke();
    }

    // core
    ctx.globalAlpha = alpha;
    if (n.type === 'theme') {
      // themes read as diamonds so they are distinguishable from books
      ctx.fillStyle = '#0a0a12';
      ctx.strokeStyle = n.color;
      ctx.lineWidth = Math.max(1, r * 0.28);
      ctx.beginPath();
      ctx.moveTo(n.sx, n.sy - r); ctx.lineTo(n.sx + r, n.sy);
      ctx.lineTo(n.sx, n.sy + r); ctx.lineTo(n.sx - r, n.sy);
      ctx.closePath();
      ctx.fill(); ctx.stroke();
    } else {
      var cg = ctx.createRadialGradient(n.sx - r * 0.35, n.sy - r * 0.4, r * 0.1, n.sx, n.sy, r);
      cg.addColorStop(0, '#ffffff');
      cg.addColorStop(0.4, n.color);
      cg.addColorStop(1, shade(n.color, -0.45));
      ctx.fillStyle = cg;
      ctx.beginPath();
      ctx.arc(n.sx, n.sy, r, 0, 6.2832);
      ctx.fill();
      if (n.type === 'book') {
        ctx.globalAlpha = alpha * 0.75;
        ctx.strokeStyle = '#fff';
        ctx.lineWidth = 0.9;
        ctx.beginPath();
        ctx.arc(n.sx, n.sy, r * 1.32, 0, 6.2832);
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
  }

  function drawLabels(visible) {
    var act = activeId();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    // nearest-first so front labels win the crowding test
    var order = visible.slice().sort(function (a, b) { return a.depth - b.depth; });
    var placed = [];

    var narrow = W < 620;
    for (var i = 0; i < order.length; i++) {
      var n = order[i];
      var wantsLabel =
        n.id === act ||
        n.type === 'book' ||
        (n.type === 'theme' && !narrow && (cam.dist < fitDist * 0.9 || isNear(n.id))) ||
        (n.type === 'theme' && narrow && isNear(n.id) && act) ||
        (matched && matched.indexOf(n.id) !== -1);
      if (!wantsLabel || n.sr <= 0) continue;

      var size = n.type === 'book' ? (narrow ? 11 : 13) : (narrow ? 9.5 : 11);
      if (n.id === act) size += 1;
      ctx.font = '600 ' + size + 'px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

      var maxChars = narrow ? 24 : 34;
      var text = n.label.length > maxChars ? n.label.slice(0, maxChars - 2) + '…' : n.label;
      var w = ctx.measureText(text).width;
      // keep labels inside the viewport rather than running off the edge
      var lx = Math.max(w / 2 + 8, Math.min(W - w / 2 - 8, n.sx));
      var ly = n.sy + n.sr + size * 0.95;

      // skip labels that would collide with one already drawn
      // don't draw labels underneath the control bar at the bottom centre
      if (n.id !== act && ly > H - 78 && Math.abs(lx - W / 2) < Math.min(W * 0.42, 420)) continue;

      var box = { x: lx - w / 2, y: ly - size / 2, w: w, h: size };
      var clash = placed.some(function (p) {
        return !(box.x > p.x + p.w + 4 || box.x + box.w + 4 < p.x ||
                 box.y > p.y + p.h + 3 || box.y + box.h + 3 < p.y);
      });
      if (clash && n.id !== act) continue;
      placed.push(box);

      var alpha = depthAlpha(n.depth) * (act ? (isNear(n.id) ? 1 : 0.15) : 0.92);
      ctx.globalAlpha = alpha * 0.55;
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#07070c';
      ctx.strokeText(text, lx, ly);
      ctx.globalAlpha = alpha;
      ctx.fillStyle = n.type === 'chapter' ? '#bdb6aa' : '#f2ede4';
      ctx.fillText(text, lx, ly);
    }
    ctx.globalAlpha = 1;
  }

  function shade(hex, amt) {
    var m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
    if (!m) return hex;
    var c = [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)].map(function (v) {
      return Math.max(0, Math.min(255, Math.round(v + 255 * amt)));
    });
    return 'rgb(' + c.join(',') + ')';
  }

  /* ------------------------------------------------------------------ *
   * Picking
   * ------------------------------------------------------------------ */
  function pick(px, py) {
    var best = null, bestD = Infinity;
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (!n.vis || n.sr <= 0) continue;
      var dx = px - n.sx, dy = py - n.sy;
      var d = Math.sqrt(dx * dx + dy * dy);
      var hit = Math.max(n.sr + 7, 12);
      if (d < hit && n.depth < bestD) { best = n; bestD = n.depth; }
    }
    return best;
  }

  /* ------------------------------------------------------------------ *
   * Camera fly-to
   * ------------------------------------------------------------------ */
  function focusOn(n) {
    var r = Math.sqrt(n.hx * n.hx + n.hz * n.hz);
    var yaw = Math.atan2(n.hx, n.hz);
    var pitch = Math.atan2(n.hy, r || 0.001);
    var from = { yaw: cam.yaw, pitch: cam.pitch };
    // travel the short way round
    var dYaw = ((yaw - from.yaw + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
    camAnim = {
      start: null, dur: reduceMotion ? 1 : 620,
      fromYaw: from.yaw, dYaw: dYaw,
      fromPitch: from.pitch, dPitch: pitch - from.pitch
    };
    cam.targetDist = fitDist * (n.type === 'book' ? 0.72 : 0.62);
  }

  function stepCamAnim(t) {
    if (camAnim.start === null) camAnim.start = t;
    var k = Math.min(1, (t - camAnim.start) / camAnim.dur);
    var e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;  // easeInOutCubic
    cam.yaw = camAnim.fromYaw + camAnim.dYaw * e;
    cam.pitch = camAnim.fromPitch + camAnim.dPitch * e;
    if (k >= 1) camAnim = null;
  }

  /* ------------------------------------------------------------------ *
   * Panel
   * ------------------------------------------------------------------ */
  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function openPanel(n) {
    selected = n;
    var h = '';
    if (n.type === 'book') {
      h += '<div class="kind">Book ' + n.order + ' · ' + esc(n.subject) + '</div>';
      h += '<h2>' + esc(n.title) + '</h2>';
      h += '<p class="desc">' + esc(n.description) + '</p>';
      h += '<a class="go" href="' + esc(n.href) + '">Open this book →</a>';

      var chs = (adjacency[n.id] || []).map(function (id) { return byId[id]; })
        .filter(function (m) { return m && m.type === 'chapter'; })
        .sort(function (a, b) { return a.order - b.order; });
      if (chs.length) {
        h += '<h3>' + chs.length + ' chapters</h3><ul>';
        chs.forEach(function (c) {
          h += '<li><a href="' + esc(c.href) + '"><span class="dot" style="background:' + esc(c.color) + '"></span>' + esc(c.title) + '</a></li>';
        });
        h += '</ul>';
      }
      var ths = (adjacency[n.id] || []).map(function (id) { return byId[id]; })
        .filter(function (m) { return m && m.type === 'theme'; });
      if (ths.length) {
        h += '<h3>Themes running through it</h3><ul>';
        ths.forEach(function (t) {
          h += '<li><a href="#" data-focus="' + esc(t.id) + '"><span class="dot" style="background:' + esc(t.color) + '"></span>' + esc(t.label) + '</a></li>';
        });
        h += '</ul>';
      }
    } else if (n.type === 'chapter') {
      h += '<div class="kind">Chapter · ' + esc(n.book) + '</div>';
      h += '<h2>' + esc(n.title) + '</h2>';
      h += '<a class="go" href="' + esc(n.href) + '">Read this chapter →</a>';
      var parent = (adjacency[n.id] || []).map(function (id) { return byId[id]; })
        .filter(function (m) { return m && m.type === 'book'; })[0];
      if (parent) {
        h += '<h3>From</h3><ul><li><a href="#" data-focus="' + esc(parent.id) + '">' +
          '<span class="dot" style="background:' + esc(parent.color) + '"></span>' + esc(parent.title) + '</a></li></ul>';
      }
    } else {
      h += '<div class="kind">Theme · runs through ' + n.books.length + ' books</div>';
      h += '<h2>' + esc(n.label) + '</h2>';
      h += '<p class="desc">A thread that several disciplines pull on from different ends. ' +
        'Reading them side by side is the point of the library.</p>';
      h += '<h3>Where it appears</h3><ul>';
      n.hrefs.forEach(function (b) {
        var bn = byId['book:' + b.href.split('/').pop()];
        h += '<li><a href="' + esc(b.href) + '"><span class="dot" style="background:' +
          esc(bn ? bn.color : '#888') + '"></span>' + esc(b.label) + '</a></li>';
      });
      h += '</ul>';
    }
    panelBody.innerHTML = h;
    panel.classList.add('open');
    focusOn(n);

    Array.prototype.forEach.call(panelBody.querySelectorAll('[data-focus]'), function (a) {
      a.addEventListener('click', function (ev) {
        ev.preventDefault();
        var target = byId[a.getAttribute('data-focus')];
        if (target) openPanel(target);
      });
    });
  }

  function closePanel() {
    selected = null;
    panel.classList.remove('open');
  }

  /* ------------------------------------------------------------------ *
   * Search
   * ------------------------------------------------------------------ */
  function runSearch(q) {
    q = q.trim().toLowerCase();
    if (!q) { matched = null; return; }
    matched = nodes.filter(function (n) {
      return n.vis && ((n.label + ' ' + (n.title || '') + ' ' + (n.subject || '')).toLowerCase().indexOf(q) !== -1);
    }).map(function (n) { return n.id; });
  }

  /* ------------------------------------------------------------------ *
   * Fallback navigation (screen readers, no-JS crawlers)
   * ------------------------------------------------------------------ */
  function buildFallbackLinks() {
    var el = document.getElementById('fallback');
    var h = '<h2>All books and chapters</h2><ul>';
    nodes.filter(function (n) { return n.type === 'book'; }).forEach(function (b) {
      h += '<li><a href="' + esc(b.href) + '">' + esc(b.title) + '</a><ul>';
      (adjacency[b.id] || []).map(function (id) { return byId[id]; })
        .filter(function (m) { return m && m.type === 'chapter'; })
        .sort(function (a, b2) { return a.order - b2.order; })
        .forEach(function (c) { h += '<li><a href="' + esc(c.href) + '">' + esc(c.title) + '</a></li>'; });
      h += '</ul></li>';
    });
    el.innerHTML = h + '</ul>';
  }

  /* ------------------------------------------------------------------ *
   * Events
   * ------------------------------------------------------------------ */
  function resize() {
    DPR = Math.min(2, window.devicePixelRatio || 1);
    W = window.innerWidth; H = window.innerHeight;
    canvas.width = Math.round(W * DPR);
    canvas.height = Math.round(H * DPR);
    canvas.style.width = W + 'px';
    canvas.style.height = H + 'px';
    FOCAL = Math.max(520, Math.min(W, H) * 1.15);

    // distance at which the whole constellation fits the smaller screen axis
    var usable = Math.min(W, H) * (W < 620 ? 0.42 : 0.52);
    fitDist = Math.max(520, Math.min(1500, (FOCAL * contentRadius) / usable));
    if (!viewCX) { viewCX = W / 2; viewCY = H * 0.45; }
    makeStars();
  }

  function bindEvents() {
    window.addEventListener('resize', resize);

    var dragging = false, lastX = 0, lastY = 0, moved = 0;

    function down(x, y) { dragging = true; moved = 0; lastX = x; lastY = y; canvas.classList.add('dragging'); }
    function move(x, y) {
      if (!dragging) return false;
      var dx = x - lastX, dy = y - lastY;
      lastX = x; lastY = y;
      moved += Math.abs(dx) + Math.abs(dy);
      camAnim = null;
      cam.yaw -= dx * 0.006;
      cam.pitch = Math.max(-1.35, Math.min(1.35, cam.pitch - dy * 0.005));
      return true;
    }
    function up() { dragging = false; canvas.classList.remove('dragging'); return moved; }

    canvas.addEventListener('mousedown', function (e) { down(e.clientX, e.clientY); hint.classList.add('hide'); });
    window.addEventListener('mousemove', function (e) {
      if (move(e.clientX, e.clientY)) { tip.classList.remove('show'); return; }
      var n = pick(e.clientX, e.clientY);
      hovered = n;
      canvas.style.cursor = n ? 'pointer' : (dragging ? 'grabbing' : 'grab');
      if (n) {
        tip.textContent = n.type === 'theme' ? n.label + ' — theme'
          : n.type === 'book' ? n.label : n.title;
        tip.style.left = n.sx + 'px';
        tip.style.top = n.sy + 'px';
        tip.classList.add('show');
      } else tip.classList.remove('show');
    });
    window.addEventListener('mouseup', function (e) {
      var m = up();
      if (m < 6) {
        var n = pick(e.clientX, e.clientY);
        if (n) openPanel(n); else closePanel();
      }
    });

    canvas.addEventListener('wheel', function (e) {
      e.preventDefault();
      cam.targetDist = Math.max(260, Math.min(1900, cam.targetDist + e.deltaY * 0.8));
    }, { passive: false });

    // touch: one finger orbits, two fingers pinch-zoom, tap selects
    var pinchStart = 0, pinchDist0 = 0;
    canvas.addEventListener('touchstart', function (e) {
      hint.classList.add('hide');
      if (e.touches.length === 1) down(e.touches[0].clientX, e.touches[0].clientY);
      else if (e.touches.length === 2) {
        pinchStart = cam.targetDist;
        pinchDist0 = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY) || 1;
      }
    }, { passive: true });
    canvas.addEventListener('touchmove', function (e) {
      if (e.touches.length === 2 && pinchDist0) {
        var d = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY) || 1;
        cam.targetDist = Math.max(260, Math.min(1900, pinchStart * (pinchDist0 / d)));
        e.preventDefault();
      } else if (e.touches.length === 1) {
        move(e.touches[0].clientX, e.touches[0].clientY);
        e.preventDefault();
      }
    }, { passive: false });
    canvas.addEventListener('touchend', function (e) {
      var m = up();
      pinchDist0 = 0;
      if (m < 8 && e.changedTouches.length) {
        var tch = e.changedTouches[0];
        var n = pick(tch.clientX, tch.clientY);
        if (n) openPanel(n); else closePanel();
      }
    });

    // controls
    document.getElementById('t-spin').addEventListener('click', function () {
      spinning = !spinning;
      this.classList.toggle('on', spinning);
    });
    document.getElementById('t-reset').addEventListener('click', function () {
      camAnim = null;
      cam.yaw = 0.6; cam.pitch = -0.25; cam.targetDist = fitDist;
      closePanel();
      searchInput.value = ''; matched = null;
      hovered = null;
    });
    ['chapters', 'themes'].forEach(function (key) {
      var type = key === 'chapters' ? 'chapter' : 'theme';
      var label = document.getElementById('t-' + key);
      var box = label.querySelector('input');
      label.addEventListener('click', function (e) {
        if (e.target !== box) { e.preventDefault(); box.checked = !box.checked; }
        show[type] = box.checked;
        label.classList.toggle('on', box.checked);
        applyVisibility();
      });
    });

    document.getElementById('panel-close').addEventListener('click', closePanel);

    searchInput.addEventListener('input', function () { runSearch(this.value); });
    searchInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && matched && matched.length) {
        e.preventDefault();
        openPanel(byId[matched[0]]);
      }
    });

    window.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { closePanel(); searchInput.blur(); }
      if (e.key === '/' && document.activeElement !== searchInput) {
        e.preventDefault(); searchInput.focus();
      }
      if (e.key === 'ArrowLeft') { camAnim = null; cam.yaw -= 0.12; }
      if (e.key === 'ArrowRight') { camAnim = null; cam.yaw += 0.12; }
      if (e.key === 'ArrowUp') { cam.targetDist = Math.max(260, cam.targetDist - 60); }
      if (e.key === 'ArrowDown') { cam.targetDist = Math.min(1900, cam.targetDist + 60); }
    });
  }

  /* Expose a tiny hook so the render can be verified headlessly. */
  window.__constellation = {
    state: function () {
      return {
        nodes: nodes.length, links: links.length,
        visible: nodes.filter(function (n) { return n.vis && n.sr > 0; }).length,
        books: nodes.filter(function (n) { return n.type === 'book'; }).length,
        cam: { yaw: cam.yaw, pitch: cam.pitch, dist: Math.round(cam.dist) }
      };
    },
    select: function (id) { if (byId[id]) openPanel(byId[id]); },
    pickAt: function (x, y) { var n = pick(x, y); return n ? n.id : null; }
  };
})();
