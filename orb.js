// Jarvis orb: a calm glowing sphere with three tilted rings, drawn on one canvas.
// orbParams is pure (tested in Node); createOrb is browser-only. Per frame: a few gradients and a handful of strokes, no pixel loops.

const clamp = (n, a, b) => Math.min(b, Math.max(a, n));
const TAU = Math.PI * 2;

/** What the orb looks like right now. radius = scale (1 = resting size), glow 0..1, hue in degrees, ripple 0..1 (outward waves). */
export function orbParams(state, level, t) {
  const l = clamp(Number(level) || 0, 0, 1);
  const time = Number(t) || 0;
  switch (state) {
    case 'listening':
      return { radius: 1 + 0.012 * Math.sin(TAU * time / 3.2) + 0.08 * l, glow: 0.5 + 0.4 * l, hue: 200, ripple: 0 };
    case 'thinking':
      return { radius: 1 + 0.02 * Math.sin(TAU * time / 1.4), glow: 0.65, hue: 260, ripple: 0 };
    case 'speaking':
      return { radius: 1 + 0.03 * Math.sin(TAU * time / 2.4) + 0.07 * l, glow: 0.6 + 0.4 * l, hue: 200, ripple: l };
    case 'classic':
      return { radius: 1 + 0.03 * Math.sin(TAU * time / 2.4) + 0.07 * l, glow: 0.55 + 0.4 * l, hue: 35, ripple: l };
    case 'ended':
      return { radius: 1, glow: 0.2, hue: 200, ripple: 0 };
    case 'error':
      return { radius: 1, glow: 0.2, hue: 8, ripple: 0 };
    default: // connecting, idle
      return { radius: 1 + 0.03 * Math.sin(TAU * time / 2), glow: 0.55, hue: 200, ripple: 0 };
  }
}

const hsla = (h, s, l, a) => 'hsla(' + Math.round(h) + ',' + s + '%,' + l + '%,' + clamp(a, 0, 1).toFixed(3) + ')';

/** Draws the orb on `canvas` and keeps it alive. Returns { setState(s, text), setLevel(n0to1), destroy() }. */
export function createOrb(canvas) {
  const ctx = canvas.getContext('2d');
  const mq = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  let reduced = !!(mq && mq.matches);
  let state = 'connecting', level = 0, shown = 0;   // shown = smoothed level
  let hue = 200, gSm = 0.55, rSm = 1, spin = 0, clock = 0, last = 0;
  let size = 0, raf = 0, dirty = true, dead = false, classicTalking = false;

  const onMq = e => { reduced = e.matches; dirty = true; kick(); };
  if (mq && mq.addEventListener) mq.addEventListener('change', onMq);

  function resize() {
    const cssW = canvas.clientWidth || 300, cssH = canvas.clientHeight || cssW;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);   // 3x phones: 2x is plenty for soft gradients
    size = Math.min(cssW, cssH);
    const w = Math.round(cssW * dpr), h = Math.round(cssH * dpr);
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    dirty = true;
  }
  let ro = null;
  if (window.ResizeObserver) { ro = new ResizeObserver(resize); ro.observe(canvas); } else window.addEventListener('resize', resize);
  resize();

  function frame(now) {
    raf = 0;
    if (dead || document.hidden) return;
    const dt = last ? Math.min(0.1, (now - last) / 1000) : 0.016;
    last = now;
    const stopped = state === 'ended' || state === 'error';
    const k = 1 - Math.exp(-dt * 6);                       // easing toward the target values
    // synthetic voice for classic mode (browser speech gives us no level)
    const target = state === 'classic' && classicTalking ? 0.35 + 0.25 * Math.sin(clock * 7) * Math.sin(clock * 2.3) : level;
    shown += (clamp(target, 0, 1) - shown) * (target > shown ? Math.min(1, k * 2.5) : k);
    if (!stopped && !reduced) clock += dt;
    const p = orbParams(state, reduced ? shown * 0.5 : shown, reduced ? 0 : clock);
    // hue takes the short way round
    let dh = ((p.hue - hue + 540) % 360) - 180;
    hue += dh * k;
    const dg = p.glow - gSm;
    gSm += dg * k; rSm += (p.radius - rSm) * k;           // ended / error fades down instead of snapping
    if (!stopped && !reduced) spin += dt * (state === 'thinking' ? 1.6 : 0.22);
    draw({ radius: rSm, glow: gSm, ripple: p.ripple });
    // keep going unless fully settled in a stopped / reduced-motion state
    const settled = Math.abs(dh) < 0.5 && Math.abs(dg) < 0.003 && Math.abs(target - shown) < 0.002;
    dirty = false;
    if ((stopped || reduced) && settled) return;           // calm: no more frames until something changes
    raf = requestAnimationFrame(frame);
  }

  function draw(p) {
    const w = canvas.clientWidth || size, h = canvas.clientHeight || size;
    ctx.clearRect(0, 0, w, h);
    const cx = w / 2, cy = h / 2, base = size * 0.2, R = base * p.radius, g = p.glow;
    const H = hue;
    // 1. wide soft glow
    let gr = ctx.createRadialGradient(cx, cy, R * 0.6, cx, cy, size * 0.5);
    gr.addColorStop(0, hsla(H, 90, 60, 0.42 * g));
    gr.addColorStop(0.45, hsla(H, 90, 50, 0.14 * g));
    gr.addColorStop(1, hsla(H, 90, 50, 0));
    ctx.fillStyle = gr; ctx.fillRect(0, 0, w, h);
    // 2. ripples: two expanding circles while Jarvis speaks
    if (p.ripple > 0.02 && !reduced) {
      for (let i = 0; i < 2; i++) {
        const f = (clock * 0.55 + i * 0.5) % 1;
        ctx.beginPath(); ctx.arc(cx, cy, R * (1.1 + 0.9 * f), 0, TAU);
        ctx.lineWidth = 1.5 + 2 * p.ripple * (1 - f);
        ctx.strokeStyle = hsla(H, 90, 65, 0.55 * p.ripple * (1 - f));
        ctx.stroke();
      }
    }
    // 3. three tilted rings
    for (let i = 0; i < 3; i++) {
      const rot = spin * (i % 2 ? -1 : 1) + i * (Math.PI / 3);
      ctx.beginPath();
      ctx.ellipse(cx, cy, R * (1.45 + 0.12 * i), R * (0.5 + 0.1 * i), rot, 0, TAU);
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = hsla(H + 12 * i, 90, 70, (0.16 + 0.26 * g) / (1 + i * 0.35));
      ctx.stroke();
    }
    // 4. the sphere: lit from the upper left, darker rim
    gr = ctx.createRadialGradient(cx - R * 0.35, cy - R * 0.4, R * 0.08, cx, cy, R);
    gr.addColorStop(0, hsla(H, 95, 82, 0.95));
    gr.addColorStop(0.35, hsla(H, 90, 55, 0.92));
    gr.addColorStop(0.8, hsla(H, 85, 26, 0.95));
    gr.addColorStop(1, hsla(H, 80, 12, 0.98));
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, TAU);
    ctx.globalAlpha = 0.25 + 0.75 * clamp((g - 0.2) / 0.5 + 0.25, 0, 1);   // ended: ghost of an orb
    ctx.fillStyle = gr; ctx.fill();
    ctx.globalAlpha = 1;
    // 5. thin bright rim, brightens with voice
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, TAU);
    ctx.lineWidth = 1.2; ctx.strokeStyle = hsla(H, 95, 78, 0.25 + 0.5 * g * g);
    ctx.stroke();
  }

  function kick() { if (!raf && !dead && !document.hidden) raf = requestAnimationFrame(frame); }
  function onVis() { if (document.hidden) { if (raf) cancelAnimationFrame(raf); raf = 0; last = 0; } else { last = 0; kick(); } }
  document.addEventListener('visibilitychange', onVis);
  kick();

  return {
    setState(s, text) {
      state = String(s || 'connecting');
      classicTalking = state === 'classic' && /speaking/i.test(text || '');
      dirty = true; kick();
    },
    setLevel(n) { level = clamp(Number(n) || 0, 0, 1); if (reduced) kick(); },
    destroy() {
      dead = true;
      if (raf) cancelAnimationFrame(raf);
      document.removeEventListener('visibilitychange', onVis);
      if (ro) ro.disconnect(); else window.removeEventListener('resize', resize);
      if (mq && mq.removeEventListener) mq.removeEventListener('change', onMq);
    },
  };
}
