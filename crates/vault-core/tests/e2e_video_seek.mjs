import assert from "node:assert/strict";

// Native fullscreen needs a browser that permits requestFullscreen in headless
// mode. Set RV_E2E_BROWSER to its executable to require this check.
export async function checkFullscreenSwipe({ send, ev, waitFor, sleep }) {
  await send("Emulation.setDeviceMetricsOverride", {
    width: 800, height: 360, deviceScaleFactor: 2, mobile: true,
  });
  const touch = (type, point) => send("Input.dispatchTouchEvent", {
    type, touchPoints: point ? [point] : [],
  });
  const button = await waitFor(`() => {
    const b = document.querySelector('.art-control-fullscreen');
    const r = b.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (innerWidth < innerHeight || !b.contains(document.elementFromPoint(x, y))) return null;
    document.addEventListener('fullscreenerror', () => window.fsDenied = true, { once: true });
    return { x, y };
  }`, "native fullscreen control on landscape phone");
  await touch("touchStart", button);
  await touch("touchEnd");
  const mode = await waitFor(`() => document.fullscreenElement?.matches('.art-video-player.art-fullscreen')
    ? 'native' : window.fsDenied && 'denied'`, "native fullscreen request");
  if (mode === "denied" && !process.env.RV_E2E_BROWSER) {
    console.log("[SEEK-E2E] Browser denied fullscreen. Set RV_E2E_BROWSER to require native swipe checks.");
    return;
  }
  assert.equal(mode, "native");

  // The lock sits above the previous episode, leaving the middle free for swipes.
  const layout = await ev(`(() => {
    const p = document.fullscreenElement;
    const frame = p.getBoundingClientRect();
    const center = el => {
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2 - frame.left, y: r.top + r.height / 2 - frame.top };
    };
    return {
      width: frame.width, lock: center(p.querySelector('.art-layer-lock')),
      buttons: Array.from(p.querySelectorAll('.rv-episode-controls button'), center),
    };
  })()`);
  const { width, lock, buttons: [prev, next] } = layout;
  assert.ok(prev.x > width * 0.06 && prev.x < width * 0.13, JSON.stringify(layout));
  assert.ok(Math.abs(prev.x + next.x - width) < 1 && Math.abs(prev.y - next.y) < 1);
  assert.ok(Math.abs(prev.x - lock.x) < 1 && prev.y - lock.y >= 48);

  // Chromium can coalesce consecutive touch moves until the next frame.
  const painted = () => ev(`new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`);
  const read = () => ev(`(() => {
    const p = document.fullscreenElement, v = p.querySelector('video');
    const bar = p.querySelector('.art-progress-played').getBoundingClientRect();
    const track = p.querySelector('.art-control-progress-inner').getBoundingClientRect();
    return {
      bar: bar.width / track.width * v.duration,
      label: p.querySelector('.art-control-time').textContent,
      overlay: getComputedStyle(p, '::after').content,
      time: v.currentTime, paused: v.paused, duration: v.duration,
    };
  })()`);

  for (const playing of [true, false]) {
    await ev(`(async () => {
      const v = document.fullscreenElement.querySelector('video');
      v.currentTime = ${playing ? 1 : 5};
      ${playing ? "await v.play()" : "v.pause()"};
    })()`);
    const center = await waitFor(`() => {
      const p = document.fullscreenElement, v = p.querySelector('video'), r = p.getBoundingClientRect();
      // A paused player puts a play button over the exact center.
      const x = r.left + r.width / 2, y = r.top + r.height * (v.paused ? 0.32 : 0.5);
      if (v.seeking || v.readyState < 2 || v.paused === ${playing}) return null;
      if ((${playing} && v.currentTime <= 1.05) || document.elementFromPoint(x, y) !== v) return null;
      return { x, y, width: r.width, time: v.currentTime, duration: v.duration };
    }`, "unobstructed video center");
    const move = delta => ({ x: center.x + center.width * delta, y: center.y });
    const direction = playing ? 1 : -1;
    await touch("touchStart", move(0));
    await touch("touchMove", move(0.13 * direction));
    await touch("touchMove", move(0.35 * direction));
    await painted();
    const moving = await read();
    await sleep(1200); // Allow several timeupdate events if playback has drifted.
    const held = await read();
    const target = center.time + direction * center.duration * 0.35 * 0.5;
    for (const snap of [moving, held]) {
      assert.ok(Math.abs(snap.bar - target) < 0.15, JSON.stringify({ target, snap }));
      assert.ok(Math.abs(snap.time - snap.bar) < 0.05);
      assert.equal(snap.overlay, JSON.stringify(snap.label));
      const mmss = time => new Date(Math.floor(time) * 1000).toISOString().slice(14, 19);
      assert.equal(snap.label, `${mmss(snap.bar)} / ${mmss(snap.duration)}`);
    }
    assert.ok(Math.abs(moving.bar - held.bar) < 0.01);
    await touch("touchEnd");
    await sleep(100);
    const released = await read();
    assert.equal(released.paused, !playing);
    assert.equal(released.overlay, "none");
    assert.ok(Math.abs(released.time - held.bar) < 0.35);
    console.log("[SEEK-E2E]", JSON.stringify({
      playing, target, moving: moving.bar, held: held.bar, time: held.label, released: released.time,
    }));
  }
  // Direct timeline input still belongs to Artplayer, with no video swipe overlay.
  const track = await ev(`(() => {
    const r = document.fullscreenElement.querySelector('.art-control-progress-inner').getBoundingClientRect();
    return { x: r.left + r.width * 0.75, y: r.top + r.height / 2 };
  })()`);
  await touch("touchStart", track);
  await touch("touchMove", { ...track, x: track.x - 40 });
  await painted();
  const direct = await read();
  assert.equal(direct.overlay, "none");
  assert.ok(direct.time > 5.4 && direct.time < 5.8, JSON.stringify(direct));
  await touch("touchEnd");
  await ev(`document.exitFullscreen()`);
  await waitFor(`() => !document.fullscreenElement`, "left native fullscreen");
}
