import Artplayer from "artplayer";
import { afterEach, beforeEach, expect, it } from "vitest";
import { bindFullscreenVideoSwipe } from "../fullscreenVideoSwipe";

let art: Artplayer;
let native: boolean;
let finish: ReturnType<typeof bindFullscreenVideoSwipe>;

beforeEach(async () => {
  const container = document.body.appendChild(document.createElement("div"));
  art = new Artplayer({ container, url: "/test.mp4", gesture: true });
  native = true;
  finish = bindFullscreenVideoSwipe(art, () => native);
  Object.defineProperty(art.video, "duration", { configurable: true, value: 7200 });
  await art.video.play();
});

afterEach(() => {
  const container = art.template.$container;
  art.destroy(true);
  container.remove();
});

// Deliver the same originating event that Artplayer passes with a gesture seek.
function move(target: HTMLElement, fraction = 0.5) {
  const event = new Event("touchmove");
  target.dispatchEvent(event);
  art.currentTime = fraction * art.duration;
  art.emit("setBar", "played", fraction, event);
}

it("ignores direct timeline input, ordinary playback updates and web fullscreen swipes", () => {
  move(art.template.$progress);
  art.emit("setBar", "played", 0.25);
  native = false;
  move(art.video);
  expect(art.video.paused).toBe(false);
  expect(art.template.$player).not.toHaveAttribute("data-rv-swipe-time");
});

it("keeps the latest target through late media events and resumes once on touch cancellation", () => {
  move(art.video, 0.25);
  move(art.video);
  expect(art.video.paused).toBe(true);
  art.currentTime = 12;
  art.video.dispatchEvent(new Event("timeupdate"));
  art.video.dispatchEvent(new Event("progress"));
  const player = art.template.$player;
  expect(player).toHaveAttribute("data-rv-swipe-time", "01:00:00 / 02:00:00");
  expect(player.querySelector(".art-control-time")).toHaveTextContent("01:00:00 / 02:00:00");
  expect(player.querySelector<HTMLElement>(".art-progress-played")?.style.width).toBe("50%");
  art.video.dispatchEvent(new Event("touchcancel"));
  expect(player).not.toHaveAttribute("data-rv-swipe-time");
  expect(art.video.paused).toBe(false);
  expect(art.currentTime).toBe(3600);
  art.video.pause();
  art.video.dispatchEvent(new Event("touchend"));
  expect(art.video.paused).toBe(true);
});

it("does not restart playback after backgrounding or replacing the media", async () => {
  move(art.video);
  finish(false);
  art.video.dispatchEvent(new Event("touchend"));
  expect(art.video.paused).toBe(true);
  expect(art.template.$player).not.toHaveAttribute("data-rv-swipe-time");
  await art.video.play();
  move(art.video);
  art.video.dispatchEvent(new Event("emptied"));
  art.video.dispatchEvent(new Event("touchend"));
  expect(art.video.paused).toBe(true);
  expect(art.template.$player).not.toHaveAttribute("data-rv-swipe-time");
});

it("keeps paused video paused and does not replay at the end without loop", () => {
  move(art.video, 1);
  art.video.dispatchEvent(new Event("touchend"));
  expect(art.video.paused).toBe(true);
  move(art.video, 0);
  art.video.dispatchEvent(new Event("touchend"));
  expect(art.video.paused).toBe(true);
  expect(art.currentTime).toBe(0);
});
