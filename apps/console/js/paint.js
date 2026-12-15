/* FUO blueprint painter.
 * Takes one photo of a WHITE car and repaints the body panels in another colour.
 * Pure pixel maths on {data,width,height} (canvas ImageData shape), no libraries.
 * Used by the staff console (vehicle library) and by the seed generator; the demo inlines a copy.
 *
 * How it works: the body of a white car is bright, colourless and smooth. Those pixels are
 * grouped into connected areas; big areas away from the photo's edge are the body, small ones
 * next to it are mirrors and handles. Glass, tyres, grille, lights and the background are left
 * alone. Each body pixel keeps its shading (lightness relative to the typical body lightness)
 * and bright highlights stay as reflections. Shaded corners can stay white: an admin checks
 * every painted colour before saving it.
 */
(function (root) {
  'use strict';

  // Paint colours, sRGB. White is the blueprint itself.
  var PAINT = {
    black: [22, 23, 26], silver: [178, 182, 188], grey: [112, 116, 122], red: [172, 22, 28],
    blue: [28, 64, 150], green: [28, 92, 52], yellow: [226, 180, 20], orange: [214, 96, 20],
    brown: [92, 60, 38], beige: [200, 184, 150], gold: [176, 140, 60], maroon: [98, 20, 34]
  };

  function dilate(m, w, h, it, within) {
    var cur = m, nxt;
    for (var k = 0; k < it; k++) {
      nxt = new Uint8Array(cur);
      for (var y = 0; y < h; y++) {
        var row = y * w;
        for (var x = 0; x < w; x++) {
          var i = row + x;
          if (cur[i]) continue;
          if ((x > 0 && cur[i - 1]) || (x < w - 1 && cur[i + 1]) || (y > 0 && cur[i - w]) || (y < h - 1 && cur[i + w])) {
            if (!within || within[i]) nxt[i] = 1;
          }
        }
      }
      cur = nxt;
    }
    return cur;
  }

  function erode(m, w, h, it) {
    var cur = m, nxt;
    for (var k = 0; k < it; k++) {
      nxt = new Uint8Array(cur);
      for (var y = 0; y < h; y++) {
        for (var x = 0; x < w; x++) {
          var i = y * w + x;
          if (!cur[i]) continue;
          // outside the image counts as empty (same as scipy's default border)
          if (x === 0 || x === w - 1 || y === 0 || y === h - 1 || !cur[i - 1] || !cur[i + 1] || !cur[i - w] || !cur[i + w]) nxt[i] = 0;
        }
      }
      cur = nxt;
    }
    return cur;
  }

  // 4-connected components. Returns {lab, n, size, edge, minY, maxY} (labels start at 1).
  function label(m, w, h) {
    var lab = new Int32Array(w * h), stack = new Int32Array(w * h), n = 0;
    var size = [0], edge = [false], minY = [0], maxY = [0];
    for (var s = 0; s < w * h; s++) {
      if (!m[s] || lab[s]) continue;
      n++; var sp = 0, cnt = 0, ed = false, y0 = h, y1 = 0;
      stack[sp++] = s; lab[s] = n;
      while (sp) {
        var i = stack[--sp], x = i % w, y = (i - x) / w; cnt++;
        if (x === 0 || y === 0 || x === w - 1 || y === h - 1) ed = true;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
        if (x > 0 && m[i - 1] && !lab[i - 1]) { lab[i - 1] = n; stack[sp++] = i - 1; }
        if (x < w - 1 && m[i + 1] && !lab[i + 1]) { lab[i + 1] = n; stack[sp++] = i + 1; }
        if (y > 0 && m[i - w] && !lab[i - w]) { lab[i - w] = n; stack[sp++] = i - w; }
        if (y < h - 1 && m[i + w] && !lab[i + w]) { lab[i + w] = n; stack[sp++] = i + w; }
      }
      size.push(cnt); edge.push(ed); minY.push(y0); maxY.push(y1);
    }
    return { lab: lab, n: n, size: size, edge: edge, minY: minY, maxY: maxY };
  }

  function fillHoles(m, w, h) {
    var out = new Uint8Array(w * h), seen = new Uint8Array(w * h), stack = new Int32Array(w * h), sp = 0, i, x, y;
    function push(j) { if (!m[j] && !seen[j]) { seen[j] = 1; stack[sp++] = j; } }
    for (x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
    for (y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
    while (sp) {
      i = stack[--sp]; x = i % w; y = (i - x) / w;
      if (x > 0) push(i - 1); if (x < w - 1) push(i + 1); if (y > 0) push(i - w); if (y < h - 1) push(i + w);
    }
    for (i = 0; i < w * h; i++) out[i] = seen[i] ? 0 : 1;
    return out;
  }

  // Local standard deviation of v over a (2r+1)^2 window, using integral images.
  function localStd(v, w, h, r) {
    var W = w + 1, s1 = new Float64Array(W * (h + 1)), s2 = new Float64Array(W * (h + 1)), out = new Float32Array(w * h);
    for (var y = 0; y < h; y++) {
      var a = 0, b = 0;
      for (var x = 0; x < w; x++) {
        var t = v[y * w + x]; a += t; b += t * t;
        s1[(y + 1) * W + x + 1] = s1[y * W + x + 1] + a;
        s2[(y + 1) * W + x + 1] = s2[y * W + x + 1] + b;
      }
    }
    for (y = 0; y < h; y++) {
      var y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
      for (x = 0; x < w; x++) {
        var x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1), n = (y1 - y0) * (x1 - x0);
        var m1 = (s1[y1 * W + x1] - s1[y0 * W + x1] - s1[y1 * W + x0] + s1[y0 * W + x0]) / n;
        var m2 = (s2[y1 * W + x1] - s2[y0 * W + x1] - s2[y1 * W + x0] + s2[y0 * W + x0]) / n;
        out[y * w + x] = Math.sqrt(Math.max(m2 - m1 * m1, 0));
      }
    }
    return out;
  }

  function blur1(a, w, h) {
    var k = [0.054, 0.244, 0.403, 0.244, 0.054], t = new Float32Array(w * h), o = new Float32Array(w * h), x, y, j, s;
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
      s = 0; for (j = -2; j <= 2; j++) s += k[j + 2] * a[y * w + Math.min(w - 1, Math.max(0, x + j))]; t[y * w + x] = s;
    }
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
      s = 0; for (j = -2; j <= 2; j++) s += k[j + 2] * t[Math.min(h - 1, Math.max(0, y + j)) * w + x]; o[y * w + x] = s;
    }
    return o;
  }

  /* Finds the painted body of a white car. Returns {alpha, ref, coverage, ok, reason}. */
  function mask(img) {
    var w = img.width, h = img.height, d = img.data, N = w * h, i;
    var L = new Float32Array(N), S = new Float32Array(N);
    for (i = 0; i < N; i++) {
      var r = d[i * 4] / 255, g = d[i * 4 + 1] / 255, b = d[i * 4 + 2] / 255;
      var mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      L[i] = (mx + mn) / 2; S[i] = (mx - mn) / Math.max(mx, 1e-6);
    }
    var sd = localStd(L, w, h, 3);
    var cand = new Uint8Array(N);
    // Transparent pixels (a cut-out photo) are never paint.
    for (i = 0; i < N; i++) cand[i] = (d[i * 4 + 3] >= 128 && L[i] > 0.62 && S[i] < 0.14 && sd[i] < 0.06) ? 1 : 0;
    var c = label(cand, w, h), bigMin = 0.004 * N, big = new Uint8Array(c.n + 1), keep = new Uint8Array(N), k;
    // The car is the largest bright area; other large areas count only if they are within 24 px of it
    // (hood, doors and boot are split by panel lines; bright patches of background are further away).
    var bm = new Uint8Array(N), first = 0, near;
    for (k = 1; k <= c.n; k++) if (c.size[k] >= bigMin && !c.edge[k] && (!first || c.size[k] > c.size[first])) first = k;
    if (!first) return { ok: false, reason: 'no_body', alpha: new Float32Array(N), ref: 1, coverage: 0 };
    big[first] = 1;
    for (var grew = true; grew;) {
      for (i = 0; i < N; i++) bm[i] = big[c.lab[i]];
      near = dilate(bm, w, h, 24); grew = false;
      for (i = 0; i < N; i++) { k = c.lab[i]; if (k && near[i] && !big[k] && c.size[k] >= bigMin && !c.edge[k]) { big[k] = 1; grew = true; } }
    }
    // small areas (mirrors, handles) count if at least half of them lies within 24 px of the body, or within
    // 40 px when they are as colourless as white paint (a mirror sticks out further; beige background is not grey)
    var near40 = dilate(near, w, h, 16), inNear = new Int32Array(c.n + 1), in40 = new Int32Array(c.n + 1), sumS = new Float64Array(c.n + 1);
    for (i = 0; i < N; i++) { k = c.lab[i]; if (k) { if (near[i]) inNear[k]++; if (near40[i]) in40[k]++; sumS[k] += S[i]; } }
    for (i = 0; i < N; i++) {
      k = c.lab[i];
      if (k && !c.edge[k] && (big[k] || (c.size[k] >= 40 && c.size[k] < bigMin &&
          (inNear[k] * 2 >= c.size[k] || (in40[k] * 2 >= c.size[k] && sumS[k] / c.size[k] < 0.04))))) keep[i] = 1;
    }
    // second pass: curved bright parts with more shading (mirror caps), right next to the body, not low down
    var c2m = new Uint8Array(N);
    for (i = 0; i < N; i++) c2m[i] = (!keep[i] && d[i * 4 + 3] >= 128 && L[i] > 0.66 && S[i] < 0.14 && sd[i] < 0.11) ? 1 : 0;
    var c2 = label(c2m, w, h), nearb = dilate(keep, w, h, 6), touch = new Uint8Array(c2.n + 1);
    for (i = 0; i < N; i++) if (c2.lab[i] && nearb[i]) touch[c2.lab[i]] = 1;
    var lowY = Math.floor(0.55 * h);
    for (i = 0; i < N; i++) { k = c2.lab[i]; if (k && touch[k] && c2.size[k] >= 30 && c2.maxY[k] < lowY) keep[i] = 1; }
    keep = fillHoles(keep, w, h);
    var bright = new Uint8Array(N);
    for (i = 0; i < N; i++) bright[i] = (d[i * 4 + 3] >= 128 && L[i] > 0.64 && S[i] < 0.16) ? 1 : 0;
    keep = dilate(keep, w, h, 4, bright);
    keep = erode(dilate(keep, w, h, 2), w, h, 2);
    var a = new Float32Array(N), ls = [];
    for (i = 0; i < N; i++) if (keep[i]) { a[i] = Math.min(1, Math.max(0, (L[i] - 0.56) / 0.12)); ls.push(L[i]); }
    a = blur1(a, w, h);
    ls.sort(function (p, q) { return p - q; });
    var ref = ls[Math.floor(0.6 * (ls.length - 1))], coverage = ls.length / N;
    var ok = coverage >= 0.08 && ref >= 0.8, reason = ok ? null : (ref < 0.8 ? 'not_white' : 'too_small');
    return { ok: ok, reason: reason, alpha: a, ref: ref, coverage: coverage };
  }

  /* Repaints into a new {data,width,height}; rgb is [r,g,b] 0-255. */
  function paint(img, m, rgb, out) {
    var w = img.width, h = img.height, d = img.data, N = w * h, o = out || { width: w, height: h, data: new Uint8ClampedArray(d.length) };
    var C = [rgb[0] / 255, rgb[1] / 255, rgb[2] / 255], ref = m.ref, span = 1 / ref - 1;
    for (var i = 0; i < N; i++) {
      var p = i * 4, al = m.alpha[i];
      o.data[p + 3] = d[p + 3];
      if (al <= 0.002) { o.data[p] = d[p]; o.data[p + 1] = d[p + 1]; o.data[p + 2] = d[p + 2]; continue; }
      var r = d[p] / 255, g = d[p + 1] / 255, b = d[p + 2] / 255;
      var f = ((Math.max(r, g, b) + Math.min(r, g, b)) / 2) / ref;
      var hi = Math.min(1, Math.max(0, (f - 1) / span)), hs = Math.pow(hi, 1.6) * 0.85, base = Math.min(f, 1);
      for (var c = 0; c < 3; c++) {
        var nv = C[c] * base + (1 - C[c]) * hs, ov = d[p + c] / 255;
        o.data[p + c] = Math.round(255 * Math.min(1, Math.max(0, ov * (1 - al) + nv * al)));
      }
    }
    return o;
  }

  var api = { PAINT: PAINT, mask: mask, paint: paint };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.FuoPaint = api;
})(typeof self !== 'undefined' ? self : this);
