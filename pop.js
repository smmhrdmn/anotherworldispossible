// Drops the site's pills into a physics pile; open one with a click, click
// again and it crumbles into pixel sand. Skipped for reduced motion
// (index.html only adds .physics otherwise), leaving the flat layout.
(function () {
  if (!document.documentElement.classList.contains('physics')) return;
  const GRAIN = 3;          // sand pixel size, px
  const RAPIER_SRC = 'https://cdn.jsdelivr.net/npm/@dimforge/rapier2d-compat@0.14.0/rapier.es.js';

  // Physics tunables, in one place.
  const P = {
    gravity: 1800,      // px/s²
    hz: 120,            // physics steps per second: more lets the pile make room faster
    contactHz: 150,     // how stiffly overlaps are pushed apart; lower is softer (Rapier's default is 30)
    iterations: 40,     // solver passes per step: more carries a push further up a stack each step
    holdMax: 1000,      // ms: the longest an open may wait for room before it grows anyway
    sepRest: 5,         // px: below this, overlaps between nearly-still pills are left alone
    sepFrom: 1.5,       // px: overlap Rapier's soft contacts may leave before the extra push starts
    sepSteps: 4,        // a deep overlap is given the speed to clear in about this many steps
    sepMax: 400,        // px/s: the most that extra separating speed can be
    pushReach: 1,       // px: how close a pill must be to a growing one to be shoved by it
    dropWidth: 760,     // px: pills drop into a centred band this wide (the whole screen when narrower)
    friction: 0.75,
    bounce: 0,
    massExp: 0.5,       // mass ∝ area^massExp: 0 = all equal, 1 = by area
    linDamp: 0.3,       // air drag, the same at every speed
    angDamp: 1,
    openMs: 280,        // how long a pill takes to open
    closeMs: 200,       // how long it takes to close (exits are quicker than entrances)
    pressScale: 0.97,   // a pressed pill dips to this size
    openBudget: 0.3,    // open pills may cover at most this share of the screen; past it the oldest closes
    narrow: 700,        // px: below this width only one pill is open at a time (there's no room beside an open one)
    sandGravity: 0.3,   // cells/step²
    sandMax: 10,        // cells/step
    sandFriction: 0.8,
    sandSmooth: 2,      // columns either side averaged into each surface point
    sandCollapse: 6,    // px the sand under a resting pill must drop before the pill feels it
    splashOut: 0.6,     // cells/step, plus up to 0.8 random
    splashUp: 0.6,      // cells/step, plus up to 0.9 random
    popNudge: 0.5,      // m/s sideways given to neighbours when a pill pops
    knockFrom: 220,     // px/s of speed lost in one step that counts as a hit
    knockFull: 1400,    // px/s more than that is a full-volume hit
    knockEach: 140,     // ms: one pill knocks at most this often
    knockGap: 45,       // ms: and the whole pile at most this often
    dragStrength: 12,
  };

  // ?seed=N makes the drop repeatable, so settings can be compared fairly
  const seed = parseInt(new URLSearchParams(location.search).get('seed'));
  if (seed) {
    let t = seed >>> 0;
    Math.random = () => { t += 0x6D2B79F5; let r = Math.imul(t ^ (t >>> 15), 1 | t); r ^= r + Math.imul(r ^ (r >>> 7), 61 | r); return ((r ^ (r >>> 14)) >>> 0) / 4294967296; };
  }

  // ?debug&set=key:value,key:value overrides tunables, for comparing settings
  new URLSearchParams(location.search).get('set')?.split(',').forEach(kv => {
    const [k, v] = kv.split(':');
    if (k in P) P[k] = v === 'true' ? true : v === 'false' ? false : isNaN(parseFloat(v)) ? v : parseFloat(v);
  });

  async function loadRapier() {
    const R = (await import(RAPIER_SRC)).default;
    await R.init();
    return R;
  }

  // A closed pill shows a teaser: the first bit of its content the
  // data-teaser selector picks out, minus any "(…)" aside.
  function setTeaser(el) {
    const slot = el.querySelector('.pill-teaser'), sel = el.dataset.teaser;
    if (!slot || !sel) return;
    const src = [...el.querySelectorAll('.pill-body ' + sel)].find(n => !n.closest('[hidden]'));
    slot.textContent = src ? src.textContent.replace(/\s*\(.*\)$/, '').trim() : '';
  }

  // A pill's unrotated size, rounded up: offsetWidth rounds to whole pixels,
  // and a width even a fraction too narrow rewraps the text and clips a line.
  function natural(el) {
    const t = el.style.transform;
    el.style.transform = 'none';
    const r = el.getBoundingClientRect();
    el.style.transform = t;
    return { w: Math.ceil(r.width), h: Math.ceil(r.height) };
  }

  // Lay an open pill's text out at its final width, measured unrotated and
  // rounded up, so it holds still while the pill grows or shrinks around it.
  function lockBody(el) {
    const body = el.querySelector('.pill-body');
    if (!body) return;
    body.style.width = '';
    const t = el.style.transform;
    el.style.transform = 'none';
    body.style.width = Math.ceil(body.getBoundingClientRect().width) + 'px';
    el.style.transform = t;
  }
  function unlockBody(el) {
    const body = el.querySelector('.pill-body');
    if (body) body.style.width = '';
  }

  // Load the sound cues up front: a cue has to play inside the click or tap
  // itself, and Safari stays silent for one played after waiting on a load.
  // Same pinned URL as the hover cues in index.html, so both share one module.
  let cues = null;
  const cuesReady = import('https://esm.sh/cuelume@0.2.10').then(m => (cues = m), () => null);
  function playCue(name) {
    if (cues) cues.play(name);
    else cuesReady.then(m => m && m.play(name));
  }

  // Haptics, for phones on silent: the Vibration API (Android browsers).
  // Where it doesn't exist, such as iPhone Safari, there's simply none.
  const HAPTICS = { open: [8], pop: [14, 50, 22] };
  function haptic(kind) {
    if (navigator.vibrate) navigator.vibrate(HAPTICS[kind]);
  }

  function build(R) {
    const stage = document.querySelector('.pills');
    const sandCanvas = document.createElement('canvas');
    sandCanvas.className = 'pills-sand';
    stage.prepend(sandCanvas);
    const controls = document.createElement('div');
    controls.className = 'pills-controls';
    const button = (label, onClick) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.addEventListener('pointerdown', e => e.stopPropagation());
      b.addEventListener('click', onClick);
      controls.appendChild(b);
    };
    button('reset', () => location.reload());
    stage.appendChild(controls);

    const pills = [...stage.querySelectorAll('.pill:not([hidden])')];
    pills.forEach(el => {
      setTeaser(el);
      // links open in a new tab, so following one doesn't lose the pile
      el.querySelectorAll('a').forEach(a => { a.target = '_blank'; a.rel = 'noopener noreferrer'; });
      el.tabIndex = 0;
      el.setAttribute('role', 'button');
      el.setAttribute('aria-expanded', 'false');
    });

    // --- physics (Rapier) ------------------------------------------------
    // World units are metres at S px each; y points down, like the screen.
    const S = 50;
    const world = new R.World({ x: 0, y: P.gravity / S });
    world.timestep = 1 / P.hz;
    const ip = world.integrationParameters;
    ip.numSolverIterations = P.iterations;
    ip.contact_natural_frequency = P.contactHz;

    // Collision groups (membership << 16 | filter). Pills start above the
    // screen and drop in, so the ceiling only applies to a pill once it's in.
    const G_WALL = 0x1, G_CEIL = 0x2, G_PILL = 0x4;
    const groups = (member, filter) => (member << 16) | filter;
    const PILL_ARRIVING = groups(G_PILL, G_WALL | G_PILL);
    const PILL_IN = groups(G_PILL, G_WALL | G_CEIL | G_PILL);

    let W = innerWidth, H = innerHeight;
    const WALL = 400;
    const SPAN = 20000;  // px: walls long enough for any window size
    function wall(hw, hh, friction, group) {
      const body = world.createRigidBody(R.RigidBodyDesc.fixed());
      world.createCollider(R.ColliderDesc.cuboid(hw / S, hh / S).setFriction(friction).setCollisionGroups(groups(group, 0xffff)), body);
      return body;
    }
    const floor = wall(SPAN, WALL / 2, 0.8, G_WALL);
    // side walls and ceiling are frictionless: pills slide along them (grip made them wedge)
    const left = wall(WALL / 2, SPAN, 0, G_WALL), right = wall(WALL / 2, SPAN, 0, G_WALL);
    const ceiling = wall(SPAN, WALL / 2, 0, G_CEIL);
    function placeWalls() {
      floor.setTranslation({ x: W / 2 / S, y: (H + WALL / 2) / S }, true);
      left.setTranslation({ x: -WALL / 2 / S, y: H / S }, true);
      right.setTranslation({ x: (W + WALL / 2) / S, y: H / S }, true);
      ceiling.setTranslation({ x: W / 2 / S, y: -WALL / 2 / S }, true);
    }
    placeWalls();

    // A pill's collider is a rounded rectangle matching its CSS box exactly.
    function pillRadius(entry) {
      const r = entry.open ? entry.openRadius : entry.h / 2;
      return Math.max(0.5, Math.min(r, entry.h / 2 - 0.5, entry.w / 2 - 0.5));
    }
    // Mass grows with area^massExp (default: square root), so big pills are
    // heavier but don't crush the small ones (solvers handle big mass ratios badly).
    const density = entry => Math.pow(entry.w * entry.h / (S * S), P.massExp - 1);
    function shapeDesc(entry) {
      const r = pillRadius(entry);
      return R.ColliderDesc.roundCuboid((entry.w / 2 - r) / S, (entry.h / 2 - r) / S, r / S)
        .setFriction(P.friction).setRestitution(P.bounce).setDensity(density(entry))
        .setCollisionGroups(entry.entered ? PILL_IN : PILL_ARRIVING);
    }
    function reshape(entry) {
      const r = pillRadius(entry);
      entry.collider.setHalfExtents({ x: (entry.w / 2 - r) / S, y: (entry.h / 2 - r) / S });
      entry.collider.setRoundRadius(r / S);
      entry.collider.setDensity(density(entry));
    }

    const order = pills.map((_, i) => i).sort(() => Math.random() - 0.5);
    const entries = pills.map((el, n) => {
      const i = order[n];
      const { w, h } = natural(el);
      const band = Math.min(W, P.dropWidth), left = (W - band) / 2;
      const x = w >= band ? W / 2 : left + w / 2 + Math.random() * (band - w);
      const body = world.createRigidBody(R.RigidBodyDesc.dynamic()
        .setTranslation(x / S, (-h - i * 70) / S)
        .setRotation((Math.random() - 0.5) * 0.6)
        .setLinearDamping(P.linDamp).setAngularDamping(P.angDamp)
        .setCcdEnabled(true));
      el.style.width = w + 'px'; el.style.height = h + 'px';
      const entry = { el, body, w, h, open: false };
      entry.collider = world.createCollider(shapeDesc(entry), body);
      return entry;
    });
    const pos = e => { const t = e.body.translation(); return { x: t.x * S, y: t.y * S }; };

    // Point-in-pill test in screen px (rounded rectangle, rotated).
    function inside(entry, px, py) {
      const c = pos(entry), a = entry.body.rotation();
      const dx = px - c.x, dy = py - c.y;
      const lx = Math.abs(dx * Math.cos(a) + dy * Math.sin(a)), ly = Math.abs(-dx * Math.sin(a) + dy * Math.cos(a));
      const hw = entry.w / 2, hh = entry.h / 2, r = pillRadius(entry);
      if (lx > hw || ly > hh) return false;
      const qx = lx - (hw - r), qy = ly - (hh - r);
      return qx <= 0 || qy <= 0 || qx * qx + qy * qy <= r * r;
    }

    // --- sand ------------------------------------------------------------
    let cols, rows, grid, vel, solid, owner, ctx, img, img32;
    function sizeSand() {
      const nc = Math.ceil(W / GRAIN), nr = Math.ceil(H / GRAIN);
      const next = new Uint32Array(nc * nr);
      if (grid) {
        // keep the pile anchored to the bottom-left on resize
        for (let y = 0; y < Math.min(rows, nr); y++) {
          for (let x = 0; x < Math.min(cols, nc); x++) {
            next[(nr - 1 - y) * nc + x] = grid[(rows - 1 - y) * cols + x];
          }
        }
      }
      cols = nc; rows = nr; grid = next;
      vel = new Float32Array(cols * rows);
      solid = new Uint8Array(cols * rows);
      owner = new Array(cols * rows);
      if (typeof entries !== 'undefined') entries.forEach(e => { e.cells = null; e.maskKey = null; });
      sandCanvas.width = cols; sandCanvas.height = rows;
      ctx = sandCanvas.getContext('2d');
      img = ctx.createImageData(cols, rows);
      img32 = new Uint32Array(img.data.buffer);
    }
    sizeSand();

    const flying = [];                   // displaced grains in the air: {x, y, vx, vy, c} in cells

    // Rasterize every pill into the solid mask so sand piles on pills and gets
    // shoved aside when a pill moves into it.
    // Each pill's cells are re-marked only when it has moved or changed size
    // (most of the pile is still most of the time), within its tight bounds.
    function unmark(e) {
      if (!e.cells) return;
      for (const i of e.cells) if (solid[i]) solid[i]--;
      e.cells = null;
    }
    function markSolids() {
      const fresh = [];
      for (const e of entries) {
        const c = pos(e), a = e.body.rotation();
        const key = `${Math.round(c.x * 2)},${Math.round(c.y * 2)},${Math.round(a * 500)},${Math.round(e.w)},${Math.round(e.h)}`;
        if (key === e.maskKey) continue;
        e.maskKey = key;
        unmark(e);
        const { hx, hy } = extent(e);
        const x0 = Math.max(0, Math.floor((c.x - hx * S) / GRAIN)), x1 = Math.min(cols - 1, Math.floor((c.x + hx * S) / GRAIN));
        const y0 = Math.max(0, Math.floor((c.y - hy * S) / GRAIN)), y1 = Math.min(rows - 1, Math.floor((c.y + hy * S) / GRAIN));
        const cells = [];
        for (let gy = y0; gy <= y1; gy++) {
          for (let gx = x0; gx <= x1; gx++) {
            if (!inside(e, (gx + 0.5) * GRAIN, (gy + 0.5) * GRAIN)) continue;
            const i = gy * cols + gx;
            solid[i]++;
            owner[i] = e;
            cells.push(i);
          }
        }
        e.cells = cells;
        fresh.push(cells);
      }
      // Grains a pill moved into get kicked out as flying grains: away from
      // its centre, up a little, plus some of its own motion.
      for (const cells of fresh) {
        for (const i of cells) {
          if (!grid[i]) continue;
          const x = i % cols, y = (i / cols) | 0;
          const e = owner[i], c = pos(e), v = e.body.linvel();
          const vx = v.x * S / 60 / GRAIN, vy = v.y * S / 60 / GRAIN;  // cells per sand step
          let dx = (x + 0.5) * GRAIN - c.x, dy = (y + 0.5) * GRAIN - c.y;
          const d = Math.hypot(dx, dy) || 1;
          dx /= d; dy /= d;
          flying.push({
            x: x + 0.5, y: y + 0.5, c: grid[i],
            vx: dx * (P.splashOut + Math.random() * 0.8) + vx * 0.5,
            vy: Math.min(dy, 0) * 0.8 - P.splashUp - Math.random() * 0.9 + Math.min(0, vy * 0.3),
          });
          grid[i] = 0; vel[i] = 0;
        }
      }
    }

    function stepFlying() {
      for (let n = flying.length - 1; n >= 0; n--) {
        const f = flying[n];
        f.vy = Math.min(P.sandMax, f.vy + P.sandGravity);
        let nx = f.x + f.vx;
        const ny = f.y + f.vy;
        if (nx < 0 || nx >= cols) { f.vx *= -0.3; nx = Math.max(0, Math.min(cols - 0.01, nx)); }
        const gx = nx | 0, gy = ny | 0;
        const hit = gy >= rows || (gy >= 0 && (grid[gy * cols + gx] || solid[gy * cols + gx]));
        if (!hit) { f.x = nx; f.y = ny; continue; }
        // landed: settle at the last free spot, stepping up if it's taken
        let j = (Math.min(rows - 1, Math.max(0, f.y | 0))) * cols + (f.x | 0);
        for (let up = 0; up < 20 && j >= 0 && (grid[j] || solid[j]); up++) j -= cols;
        if (j >= 0) { grid[j] = f.c; vel[j] = 0; }
        flying.splice(n, 1);
      }
    }

    let flip = false;
    function stepSand() {
      flip = !flip;
      for (let y = rows - 2; y >= 0; y--) {
        const row = y * cols;
        for (let k = 0; k < cols; k++) {
          const x = flip ? k : cols - 1 - k;
          const i = row + x;
          const c = grid[i];
          if (!c) continue;
          // fall up to v cells this step; v grows each step it keeps falling
          const v = Math.min(P.sandMax, vel[i] + P.sandGravity);
          let j = i;
          for (let n = Math.max(1, v | 0), yy = y; n > 0 && yy < rows - 1; n--, yy++) {
            const nb = j + cols;
            if (grid[nb] || solid[nb]) break;
            j = nb;
          }
          if (j !== i) { grid[j] = c; vel[j] = v; grid[i] = 0; vel[i] = 0; continue; }
          // blocked: slide diagonally, losing most of the speed
          const below = i + cols;
          const d = Math.random() < 0.5 ? -1 : 1;
          let slid = false;
          for (const dx of [d, -d]) {
            const nx = x + dx;
            if (nx < 0 || nx >= cols) continue;
            const k2 = below + dx;
            if (!grid[k2] && !solid[k2]) { grid[k2] = c; vel[k2] = v * 0.3; grid[i] = 0; vel[i] = 0; slid = true; break; }
          }
          if (!slid) vel[i] = 0;
        }
      }
    }

    // The pile's surface is one smooth line the pills rest on: per column, the
    // top of the sand stacked up from the floor (grains riding on a pill don't
    // count), lightly smoothed, and never above a pill sitting in that column —
    // so sand can never push a pill up. Split into short chunks so only the
    // stretch that changed gets rebuilt.
    const CHUNK = 16;   // grain columns per surface collider
    const sandBody = world.createRigidBody(R.RigidBodyDesc.fixed());
    let raw, ceil, surf, chunks;
    function sizeSurface() {
      if (chunks) chunks.forEach(ch => ch.collider && world.removeCollider(ch.collider, false));
      raw = new Float32Array(cols); ceil = new Float32Array(cols); surf = new Float32Array(cols);
      chunks = [];
      for (let k = 0; k * CHUNK < cols; k++) chunks.push({ collider: null, ys: null });
    }
    sizeSurface();

    function updateSurface() {
      for (let gx = 0; gx < cols; gx++) {
        let gy = rows - 1;
        while (gy >= 0 && grid[gy * cols + gx] && !solid[gy * cols + gx]) gy--;
        raw[gx] = Math.min(H, (gy + 1) * GRAIN);
        ceil[gx] = gy >= 0 && solid[gy * cols + gx] ? raw[gx] : -Infinity;  // a pill sits right there
      }
      const SMOOTH = Math.round(P.sandSmooth);
      for (let gx = 0; gx < cols; gx++) {
        let sum = 0, n = 0, hold = -Infinity;
        for (let k = Math.max(0, gx - SMOOTH); k <= Math.min(cols - 1, gx + SMOOTH); k++) { sum += raw[k]; n++; }
        // also held down beside a pill, so the line can't ramp up under its edge
        for (let k = Math.max(0, gx - SMOOTH - 1); k <= Math.min(cols - 1, gx + SMOOTH + 1); k++) hold = Math.max(hold, ceil[k]);
        surf[gx] = Math.max(sum / n, hold);
      }
      // The ground under a resting pill only changes when the sand really
      // collapses (more than sandCollapse); grains trickling around its edges
      // never reshape it, so they can't keep nudging the pill.
      const pinned = new Uint8Array(chunks.length);
      for (const e of entries) {
        if (e.tween || !(e.body.isSleeping() || Math.hypot(e.body.linvel().x, e.body.linvel().y) * S < 30)) continue;
        const c = pos(e), reach = Math.hypot(e.w, e.h) / 2;
        const k0 = Math.max(0, Math.floor((c.x - reach) / GRAIN / CHUNK)), k1 = Math.min(chunks.length - 1, Math.floor((c.x + reach) / GRAIN / CHUNK));
        for (let k = k0; k <= k1; k++) pinned[k] = 1;
      }
      chunks.forEach((ch, k) => {
        const a = k * CHUNK, b = Math.min(cols - 1, a + CHUNK);
        if (b <= a) return;
        const limit = pinned[k] ? P.sandCollapse : 1.5;
        let changed = !ch.ys;
        for (let gx = a; gx <= b && !changed; gx++) if (Math.abs(ch.ys[gx - a] - surf[gx]) > limit) changed = true;
        if (!changed) return;
        const verts = new Float32Array((b - a + 1) * 2);
        ch.ys = new Float32Array(b - a + 1);
        for (let gx = a; gx <= b; gx++) {
          verts[(gx - a) * 2] = (gx + 0.5) * GRAIN / S;
          verts[(gx - a) * 2 + 1] = surf[gx] / S;
          ch.ys[gx - a] = surf[gx];
        }
        if (ch.collider) world.removeCollider(ch.collider, false);
        ch.collider = world.createCollider(R.ColliderDesc.polyline(verts).setFriction(P.sandFriction), sandBody);
      });
    }

    function drawSand() {
      img32.set(grid);
      for (const f of flying) {
        const gx = f.x | 0, gy = f.y | 0;
        if (gy >= 0 && gy < rows && gx >= 0 && gx < cols) img32[gy * cols + gx] = f.c;
      }
      ctx.putImageData(img, 0, 0);
    }

    // --- popping ---------------------------------------------------------
    function rasterize(entry) {
      const { el } = entry;
      el.style.transform = 'none';
      el.style.height = 'auto';
      const base = el.getBoundingClientRect();
      const w = Math.ceil(base.width), h = Math.ceil(base.height);
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const x = c.getContext('2d');
      const cs = getComputedStyle(el);
      x.fillStyle = cs.backgroundColor;
      x.beginPath();
      x.roundRect(0, 0, w, h, Math.min(parseFloat(cs.borderTopLeftRadius) || 0, h / 2));
      x.fill();
      el.querySelectorAll(el.classList.contains('is-open') ? '.pill-body .chip' : '.pill-teaser .chip').forEach(wd => {
        x.fillStyle = getComputedStyle(wd).backgroundColor;
        for (const r of wd.getClientRects()) x.fillRect(r.left - base.left, r.top - base.top, r.width, r.height);
      });
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      x.textBaseline = 'middle';
      const open = el.classList.contains('is-open');
      for (let n; (n = walker.nextNode());) {
        // only what's showing: the body when open, the teaser when closed
        if (n.parentElement.closest(open ? '.pill-teaser' : '.pill-body')) continue;
        const pcs = getComputedStyle(n.parentElement);
        x.font = `${pcs.fontStyle} ${pcs.fontWeight} ${pcs.fontSize} ${pcs.fontFamily}`;
        x.fillStyle = pcs.color;
        const re = /\S+/g;
        for (let m; (m = re.exec(n.data));) {
          range.setStart(n, m.index);
          range.setEnd(n, m.index + m[0].length);
          const r = range.getClientRects()[0];
          if (r) x.fillText(m[0], r.left - base.left, r.top - base.top + r.height / 2);
        }
      }
      const gw = Math.max(1, Math.round(w / GRAIN)), gh = Math.max(1, Math.round(h / GRAIN));
      const s = document.createElement('canvas');
      s.width = gw; s.height = gh;
      const sx = s.getContext('2d');
      sx.drawImage(c, 0, 0, gw, gh);
      return { data: sx.getImageData(0, 0, gw, gh).data, gw, gh };
    }

    function pop(entry) {
      const { data, gw, gh } = rasterize(entry);
      const a = entry.body.rotation(), cos = Math.cos(a), sin = Math.sin(a);
      const { x: cx, y: cy } = pos(entry);

      if (grab && grab.entry === entry) grab = null;
      const hadFocus = entry.el.contains(document.activeElement);
      unmark(entry);
      entries.splice(entries.indexOf(entry), 1);
      world.removeRigidBody(entry.body);
      entry.el.remove();
      if (hadFocus && entries.length) entries[0].el.focus({ preventScroll: true });

      for (let j = 0; j < gh; j++) {
        for (let i = 0; i < gw; i++) {
          const p = (j * gw + i) * 4;
          if (data[p + 3] < 60) continue;
          const lx = (i - gw / 2 + 0.5) * GRAIN, ly = (j - gh / 2 + 0.5) * GRAIN;
          const gx = Math.floor((cx + lx * cos - ly * sin) / GRAIN);
          const gy = Math.floor((cy + lx * sin + ly * cos) / GRAIN);
          if (gx < 0 || gx >= cols || gy < 0 || gy >= rows) continue;
          const idx = gy * cols + gx;
          if (grid[idx]) continue;
          const jit = 0.88 + Math.random() * 0.24;
          const r = Math.min(255, data[p] * jit), g = Math.min(255, data[p + 1] * jit), b = Math.min(255, data[p + 2] * jit);
          grid[idx] = ((255 << 24) | (b << 16) | (g << 8) | r) >>> 0;
        }
      }

      // whatever rested on it falls; close neighbours get a small nudge
      for (const other of entries) {
        const o = pos(other), dx = o.x - cx, dy = o.y - cy, dist = Math.hypot(dx, dy);
        other.body.wakeUp();
        if (dist > 260 || dist === 0) continue;
        const k = other.body.mass() * P.popNudge * (1 - dist / 260);
        other.body.applyImpulse({ x: Math.sign(dx) * k, y: 0 }, true);
      }
      playCue('tap');      // pop: the glassy tap
      haptic('pop');
    }

    // First click opens a pill right where it sits: its shape grows a little
    // every physics step, up from whatever it rests on, so the solver pushes
    // its neighbours aside with real force and the push travels on through
    // the pile, exactly as it would between real objects.
    function expand(entry) {
      const { el } = entry;
      el.classList.remove('is-closing');
      el.classList.add('is-open');
      el.setAttribute('aria-expanded', 'true');
      el.style.width = el.style.height = '';
      unlockBody(el);
      const { w: w1, h: h1 } = natural(el);
      lockBody(el);
      el.style.width = entry.w + 'px';
      el.style.height = entry.h + 'px';
      entry.open = true;
      entry.openRadius = Math.min(parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0, h1 / 2);
      entry.tween = { w0: entry.w, h0: entry.h, w1, h1, p: 0 };
      entry.body.wakeUp();
      entry.openedAt = performance.now();
      playCue('select');   // open: the same detent as hovering a link
      haptic('open');
      fitBudget(entry);
    }

    // Closing shrinks a pill back to its teaser, settling onto what it rests on.
    function collapse(entry) {
      const { el } = entry;
      el.setAttribute('aria-expanded', 'false');
      // measure the closed size, then keep the open layout while it shrinks
      el.classList.remove('is-open');
      el.style.width = el.style.height = '';
      const { w: w1, h: h1 } = natural(el);
      el.classList.add('is-open', 'is-closing');
      el.style.width = entry.w + 'px';
      el.style.height = entry.h + 'px';
      entry.open = false;
      entry.tween = { w0: entry.w, h0: entry.h, w1, h1, p: 0, ms: P.closeMs };
      entry.body.wakeUp();
    }

    // On a small screen everything open won't fit, and a crammed pile can only
    // overlap and jostle. So open pills share a budget of the screen's area:
    // past it, the longest-open ones close (never the one just opened).
    function fitBudget(keep) {
      const area = e => e.tween && e.open ? e.tween.w1 * e.tween.h1 : e.w * e.h;
      const open = entries.filter(e => e.open && e !== keep).sort((a, b) => a.openedAt - b.openedAt);
      if (W < P.narrow) { open.forEach(collapse); return; }
      const budget = W * H * P.openBudget;
      let used = entries.filter(e => e.open).reduce((n, e) => n + area(e), 0);
      for (const e of open) {
        if (used <= budget) break;
        used -= area(e);
        collapse(e);
      }
    }

    // How deep a pill is pressed into its neighbours, px.
    function pressDepth(e) {
      let d = 0;
      world.contactPairsWith(e.collider, other => {
        world.contactPair(e.collider, other, m => { for (let k = 0; k < m.numContacts(); k++) d = Math.max(d, -m.contactDist(k)); });
      });
      return d * S;
    }

    // One physics step of growth. An opening pill grows only as fast as the
    // pile gives way: at full speed in the clear, slower against a load.
    function growStep(dtMs) {
      for (const entry of entries) {
        const tw = entry.tween;
        if (!tw) continue;
        const c = entry.body.translation();
        const w0 = entry.w, h0 = entry.h, c0 = { x: c.x, y: c.y }, p0 = tw.p;
        const bottom = c.y + extent(entry).hy;
        // the pill's shape at progress p: grows upward from whatever it rests on,
        // at any tilt (its lowest point stays put), and away from a wall it's against
        const shapeAt = p => {
          const k = p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;   // ease in and out
          entry.w = tw.w0 + (tw.w1 - tw.w0) * k; entry.h = tw.h0 + (tw.h1 - tw.h0) * k;
          reshape(entry);
          const { hx, hy } = extent(entry);
          const x = Math.max(Math.min(c0.x, W / S - hx), Math.min(hx, W / S / 2));
          entry.body.setTranslation({ x, y: bottom - hy }, true);
          return { x, y: bottom - hy };
        };
        const want = Math.min(1, p0 + dtMs / (tw.ms || P.openMs));
        if (!entry.open) { tw.p = want; shapeAt(want); if (want === 1) entry.tween = null; continue; }   // closing: shrinks freely
        // opening: shove the neighbours at the speed it wants to grow…
        const before = deepest(entry);
        const c1 = shapeAt(want);
        pushFromSurface(entry, c0, w0, h0, c1, dtMs / 1000);
        // …but only grow as far as they've actually made room
        let p = want;
        if ((tw.held || 0) < P.holdMax) {
          const room = q => { shapeAt(q); return deepest(entry) <= Math.max(before, P.sepFrom); };
          if (!room(p)) {
            p = p0 + (want - p0) / 2;
            if (!room(p)) { p = p0 + (want - p0) / 4; if (!room(p)) p = p0; }
          }
          if (p < want) tw.held = (tw.held || 0) + dtMs * (1 - (p - p0) / (want - p0));
        }
        tw.p = p;
        shapeAt(p);
        if (p === 1) { entry.tween = null; for (const o of entries) if (o.riding === entry) o.riding = null; }
      }
    }
    // How deep a pill presses into any other pill, in px.
    function deepest(e) {
      const t = e.body.translation(), a = e.body.rotation();
      let d = 0;
      for (const o of entries) {
        if (o === e) continue;
        const ot = o.body.translation();
        if (Math.abs(t.x - ot.x) * S > (e.w + o.w) / 2 || Math.abs(t.y - ot.y) * S > (e.w + o.w) / 2) continue;
        const hit = e.collider.shape.contactShape(t, a, o.collider.shape, ot, o.body.rotation(), 0);
        if (hit) d = Math.max(d, -hit.distance * S);
      }
      return d;
    }
    // A growing pill's edge is a moving surface. Anything it touches is given
    // at least that surface's speed along the contact (never more, never
    // sideways), as a real inflating object would shove it; Rapier carries the
    // push on through the rest of the pile.
    function pushFromSurface(op, c0, w0, h0, c1, dt) {
      const a = op.body.rotation(), cs = Math.cos(a), sn = Math.sin(a);
      const sx = op.w / w0, sy = op.h / h0;
      for (const o of entries) {
        if (o === op) continue;
        const ot = o.body.translation();
        const hit = op.collider.shape.contactShape(c1, a, o.collider.shape, ot, o.body.rotation(), P.pushReach / S);
        if (!hit) continue;
        // already squeezed against something else: forcing it would drive it
        // through that, so leave it to the collisions
        if (jammed(o, op)) {
          // and stop what it was already given: carried on, it would tunnel into the jam
          o.riding = null;
          const n = hit.normal1, v = o.body.linvel(), vn = v.x * n.x + v.y * n.y;
          if (vn > 0) o.body.setLinvel({ x: v.x - n.x * vn, y: v.y - n.y * vn }, true);
          continue;
        }
        const pt = hit.point1, n = hit.normal1;
        // where that point of the surface was a step ago: undo this step's growth
        const lx = (pt.x - c1.x) * cs + (pt.y - c1.y) * sn, ly = -(pt.x - c1.x) * sn + (pt.y - c1.y) * cs;
        const px = lx / sx, py = ly / sy;
        const was = { x: c0.x + px * cs - py * sn, y: c0.y + px * sn + py * cs };
        const vs = Math.max(0, ((pt.x - was.x) * n.x + (pt.y - was.y) * n.y) / dt);   // surface speed along the contact
        const v = o.body.linvel(), vn = v.x * n.x + v.y * n.y;
        // slower than the surface: shoved up to its speed. Faster, but only because
        // this surface shoved it last step: it rides the surface as it slows, so it
        // stops when the pill stops instead of being flung on.
        const target = vn < vs ? vs : (o.riding === op ? vs : vn);
        o.riding = op;
        if (target !== vn) o.body.setLinvel({ x: v.x + n.x * (target - vn), y: v.y + n.y * (target - vn) }, true);
      }
    }

    // Rapier's contacts are soft, so in a squeezed stack two pills can sink into
    // each other. Any pair deeper than sepFrom is given a separating speed in
    // proportion to the depth, split by weight; a velocity, not a jump, so the
    // solver carries it on into whatever else they touch.
    function jammed(o, except) {
      const t = o.body.translation(), a = o.body.rotation();
      for (const x of entries) {
        if (x === o || x === except) continue;
        const tx = x.body.translation();
        if (Math.abs(t.x - tx.x) * S > (o.w + x.w) / 2 || Math.abs(t.y - tx.y) * S > (o.w + x.w) / 2) continue;
        const hit = o.collider.shape.contactShape(t, a, x.collider.shape, tx, x.body.rotation(), 0);
        if (hit && -hit.distance * S > P.sepFrom) return true;
      }
      const { hx, hy } = extent(o);
      return t.x - hx < -P.sepFrom / S || t.x + hx > (W + P.sepFrom) / S || (o.entered && t.y - hy < -P.sepFrom / S);
    }
    function separateDeep() {
      const dt = STEP / 1000, from = P.sepFrom / S;
      for (let i = 0; i < entries.length; i++) for (let j = i + 1; j < entries.length; j++) {
        const A = entries[i], B = entries[j];
        if (A.body.isSleeping() && B.body.isSleeping()) continue;
        const ta = A.body.translation(), tb = B.body.translation();
        if (Math.abs(ta.x - tb.x) * S > (A.w + B.w) / 2 || Math.abs(ta.y - tb.y) * S > (A.w + B.w) / 2) continue;
        const hit = A.collider.shape.contactShape(ta, A.body.rotation(), B.collider.shape, tb, B.body.rotation(), 0);
        if (!hit || -hit.distance <= from) continue;
        // a small overlap between pills that are nearly still is left to Rapier:
        // pushing against the pile's weight there only makes them creep
        const va0 = A.body.linvel(), vb0 = B.body.linvel();
        if (-hit.distance * S < P.sepRest && Math.hypot(va0.x, va0.y) * S < 40 && Math.hypot(vb0.x, vb0.y) * S < 40) continue;
        const n = hit.normal1;                       // from A toward B
        const want = Math.min(P.sepMax / S, (-hit.distance - from) / (P.sepSteps * dt));
        const va = A.body.linvel(), vb = B.body.linvel();
        const sep = (vb.x - va.x) * n.x + (vb.y - va.y) * n.y;
        if (sep >= want) continue;
        const ma = A.body.mass(), mb = B.body.mass(), dv = want - sep;
        const ka = mb / (ma + mb), kb = ma / (ma + mb);
        A.body.setLinvel({ x: va.x - n.x * dv * ka, y: va.y - n.y * dv * ka }, true);
        B.body.setLinvel({ x: vb.x + n.x * dv * kb, y: vb.y + n.y * dv * kb }, true);
      }
    }

    // A pill dropping in from above meets the ceiling once it's fully on screen.
    function arrive() {
      for (const e of entries) {
        if (e.entered) continue;
        const { hy } = extent(e);
        if (e.body.translation().y - hy >= 0) { e.entered = true; e.collider.setCollisionGroups(PILL_IN); }
      }
    }
    // Exact half-extents of the rotated rounded rectangle, in world units.
    function extent(e) {
      const a = e.body.rotation(), r = pillRadius(e), c = Math.abs(Math.cos(a)), sn = Math.abs(Math.sin(a));
      return { hx: (c * (e.w / 2 - r) + sn * (e.h / 2 - r) + r) / S, hy: (sn * (e.w / 2 - r) + c * (e.h / 2 - r) + r) / S };
    }
    // After a resize the walls move; anything now outside is set back inside, once.
    function containAfterResize() {
      for (const e of entries) {
        const t = e.body.translation(), { hx, hy } = extent(e);
        const x = Math.max(hx, Math.min(W / S - hx, t.x));
        const y = e.entered ? Math.max(hy, Math.min(H / S - hy, t.y)) : Math.min(H / S - hy, t.y);
        if (x !== t.x || y !== t.y) { e.body.setTranslation({ x, y }, true); e.body.setLinvel({ x: 0, y: 0 }, true); }
      }
    }

    // --- input -----------------------------------------------------------
    // Dragging is a soft spring on the grabbed point, so pills swing from it.
    let grab = null, pointer = null;
    const topAt = (x, y) => [...entries].reverse().find(e => inside(e, x, y));
    function stepGrab() {
      if (!grab || !pointer) return;
      const { body } = grab.entry;
      const c = body.translation(), a = body.rotation();
      const rx = (grab.lx * Math.cos(a) - grab.ly * Math.sin(a)) / S, ry = (grab.lx * Math.sin(a) + grab.ly * Math.cos(a)) / S;
      const ax = c.x + rx, ay = c.y + ry;
      const v = body.linvel(), w = body.angvel();
      const pvx = v.x - w * ry, pvy = v.y + w * rx;          // velocity of the grabbed point
      // the pointer may leave the window mid-drag; the pill stops at the edge
      const px = Math.max(0, Math.min(W, pointer.x)), py = Math.max(0, Math.min(H, pointer.y));
      const tx = (px / S - ax) * P.dragStrength, ty = (py / S - ay) * P.dragStrength;  // where it should head
      const m = body.mass() * 0.25;
      body.applyImpulseAtPoint({ x: (tx - pvx) * m, y: (ty - pvy) * m }, { x: ax, y: ay }, true);
      body.setAngvel(w * 0.96, true);
    }

    const liveLink = e => e.target.closest('.pill.is-open a');
    let down = null, dragged = false, pressed = null;
    stage.addEventListener('pointerdown', e => {
      down = { x: e.clientX, y: e.clientY };
      pointer = { x: e.clientX, y: e.clientY };
      const entry = liveLink(e) ? null : topAt(e.clientX, e.clientY);
      if (!entry) return;
      const c = pos(entry), a = entry.body.rotation(), dx = e.clientX - c.x, dy = e.clientY - c.y;
      grab = { entry, lx: dx * Math.cos(a) + dy * Math.sin(a), ly: -dx * Math.sin(a) + dy * Math.cos(a) };
      pressed = entry;
      stage.setPointerCapture(e.pointerId);
    });
    stage.addEventListener('pointermove', e => {
      pointer = { x: e.clientX, y: e.clientY };
      if (pressed && down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 6) pressed = null;  // a drag, not a press
    });
    stage.addEventListener('pointerup', e => {
      const wasGrab = grab;
      grab = null;
      pressed = null;
      if (!down) return;
      dragged = Math.hypot(e.clientX - down.x, e.clientY - down.y) > 6;
      down = null;
      if (dragged || liveLink(e)) return;
      const entry = (wasGrab && entries.includes(wasGrab.entry)) ? wasGrab.entry : topAt(e.clientX, e.clientY);
      if (!entry) return;
      if (entry.open) pop(entry);
      else expand(entry);
    });
    stage.addEventListener('pointercancel', () => { grab = null; down = null; pressed = null; });
    // Links in open pills work; everything else (and drag-releases) doesn't navigate.
    stage.addEventListener('click', e => { if (dragged || !liveLink(e)) e.preventDefault(); });

    addEventListener('resize', () => {
      W = innerWidth; H = innerHeight;
      placeWalls();
      sizeSand();
      sizeSurface();
      // pill widths are capped to the window, so their colliders follow it
      entries.forEach(remeasure);
      containAfterResize();
      fitBudget(null);
    });
    // live data that lands after the pile is built can change a pill's size
    addEventListener('pills:update', () => entries.forEach(e => { setTeaser(e.el); remeasure(e); }));
    function remeasure(e) {
      if (e.tween) return;
      e.el.style.width = e.el.style.height = '';
      if (e.open) unlockBody(e.el);
      const { w, h } = natural(e.el);
      if (e.open) lockBody(e.el);
      e.el.style.width = w + 'px'; e.el.style.height = h + 'px';
      if (w === e.w && h === e.h) return;
      e.w = w; e.h = h;
      if (e.open) e.openRadius = Math.min(parseFloat(getComputedStyle(e.el).borderTopLeftRadius) || 0, h / 2);
      reshape(e);
      e.body.wakeUp();
    }

    // Keyboard: Enter or Space does what a click does (open, then pop).
    stage.addEventListener('keydown', e => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const entry = entries.find(x => x.el === e.target);
      if (!entry) return;
      e.preventDefault();
      if (entry.open) pop(entry);
      else expand(entry);
    });

    // ?debug exposes the simulation for measuring in the console
    if (new URLSearchParams(location.search).has('debug')) {
      window.__pills = { entries, world, S, GRAIN, get grid() { return grid; }, get flying() { return flying; }, get cols() { return cols; }, get rows() { return rows; }, get solid() { return solid; }, get surf() { return surf; } };
    }

    // --- loop ------------------------------------------------------------
    // Fixed timestep against real time, so 60Hz and 120Hz displays run the
    // same simulation speed. Physics at 120Hz, sand at 60Hz.
    const STEP = 1000 / P.hz;
    // A pill that suddenly loses speed has hit something: it knocks, louder
    // the harder it landed. Browsers keep audio off until the first click or
    // tap, so the very first drop is silent; after that, pops, drags and
    // throws make the pile clatter. Rate-limited so a settling pile murmurs
    // rather than buzzes.
    let lastKnock = 0;
    function knocks(now) {
      for (const e of entries) {
        if (e.tween || (grab && grab.entry === e)) continue;
        const v = e.body.linvel(), hit = e.vPrev - Math.hypot(v.x, v.y) * S;
        if (hit < P.knockFrom) continue;
        if (now - (e.knockedAt || 0) < P.knockEach || now - lastKnock < P.knockGap) continue;
        e.knockedAt = lastKnock = now;
        const volume = Math.min(1, 0.15 + 0.85 * (hit - P.knockFrom) / P.knockFull);
        const emphasis = hit > P.knockFrom + P.knockFull * 0.6 ? 'strong' : hit < P.knockFrom * 2 ? 'subtle' : 'normal';
        if (cues) cues.play('tap', { theme: 'bubble', volume, emphasis });
      }
    }

    const SAND_EVERY = Math.max(1, Math.round(P.hz / 60));   // sand runs at 60Hz
    let last = performance.now(), acc = 0, tick = 0;
    function frame(now) {
      acc += Math.min(50, now - last);
      last = now;
      while (acc >= STEP) {
        for (const e of entries) { const t = e.body.translation(), v = e.body.linvel(); e.prev = { x: t.x, y: t.y, a: e.body.rotation() }; e.vPrev = Math.hypot(v.x, v.y) * S; }
        growStep(STEP);
        stepGrab();
        separateDeep();
        world.step();
        knocks(now);
        arrive();
        if (++tick % SAND_EVERY === 0) {
          markSolids();
          stepSand(); stepFlying();
          updateSurface();
        }
        acc -= STEP;
      }
      // the DOM box follows the collider; a closed pill drops its open layout once shrunk
      for (const e of entries) {
        const dw = e.w, dh = e.h;
        if (e.cssW !== dw || e.cssH !== dh) {
          e.cssW = dw; e.cssH = dh;
          e.el.style.width = dw + 'px';
          e.el.style.height = dh + 'px';
        }
        if (!e.tween && !e.open && e.el.classList.contains('is-closing')) { e.el.classList.remove('is-open', 'is-closing'); unlockBody(e.el); }
      }
      // Draw between the last two physics steps, so motion is even no matter
      // how the steps line up with display frames.
      const alpha = acc / STEP;
      for (const e of entries) {
        const { el, body, prev, w, h } = e;
        // press feedback: ease toward the pressed size while held, back on release
        const target = pressed === e ? P.pressScale : 1;
        e.press = (e.press ?? 1) + (target - (e.press ?? 1)) * 0.35;
        if (Math.abs(e.press - target) < 0.001) e.press = target;
        const t = body.translation(), a1 = body.rotation();
        let x = t.x, y = t.y, a = a1;
        if (prev) {
          let da = a1 - prev.a;
          da -= Math.round(da / (2 * Math.PI)) * 2 * Math.PI;
          x = prev.x + (t.x - prev.x) * alpha;
          y = prev.y + (t.y - prev.y) * alpha;
          a = prev.a + da * alpha;
        }
        el.style.transform = `translate(${x * S - w / 2}px, ${y * S - h / 2}px) rotate(${a}rad)` + (e.press !== 1 ? ` scale(${e.press.toFixed(4)})` : '');
        el.style.setProperty('--lx', Math.sin(a).toFixed(3));
        el.style.setProperty('--ly', Math.cos(a).toFixed(3));
      }
      // Layer by height: whatever rests on top is drawn on top, so its
      // shadow falls on the pill below rather than the other way round.
      if (tick % (SAND_EVERY * 6) === 0) {
        [...entries].sort((a, b) => b.body.translation().y - a.body.translation().y)
          .forEach((e, i) => { if (e.z !== i + 1) { e.z = i + 1; e.el.style.zIndex = e.z; } });
        if (grab) { grab.entry.el.style.zIndex = entries.length + 1; grab.entry.z = -1; }
      }
      drawSand();
      stage.classList.add('is-live');
      requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  }

  // index.html resolves window.pillsReady once live data has landed (or
  // timed out). If anything fails, fall back to the flat layout.
  // measure pills only once the web font is in, or the text outgrows them
  Promise.all([loadRapier(), window.pillsReady, document.fonts.ready])
    .then(([R]) => build(R))
    .catch(err => {
      console.error('pills physics failed', err);
      document.documentElement.classList.remove('physics');
      document.querySelectorAll('.pills-sand, .pills-controls').forEach(n => n.remove());
      document.querySelectorAll('.pill').forEach(el => {
        el.style.transform = el.style.width = el.style.height = '';
        el.classList.remove('is-open');
      });
    });
})();
