import Artplayer from "artplayer";

// Artplayer seeks on each horizontal movement. Keep its sensitivity and preview
// frames, but don't let the media clock run ahead while the finger is still.
export function bindFullscreenVideoSwipe(art: Artplayer, inFullscreen: () => boolean) {
  const { $player, $video, $noticeInner } = art.template;
  const clock = $player.querySelector<HTMLElement>(".art-control-time");
  const { secondToTime } = Artplayer.utils;
  let swipe: { resume: boolean; fraction: number; label: string } | null = null;

  const syncClock = () => {
    if (swipe && clock && clock.textContent !== swipe.label) clock.textContent = swipe.label;
  };

  art.on("setBar", (type, fraction, event) => {
    // Timeline drags also emit setBar, but originate on the progress control.
    if (type !== "played" || event?.type !== "touchmove" || event.target !== $video || !inFullscreen()) {
      return;
    }
    const resume = swipe?.resume ?? !$video.paused;
    if (!$video.paused) $video.pause();
    const label = `${secondToTime(fraction * art.duration)} / ${secondToTime(art.duration)}`;
    swipe = { resume, fraction, label };
    $player.dataset.rvSwipeTime = label;
    syncClock();
  });

  // A pending seek or buffer update can still refresh the controls after pause.
  art.on("video:timeupdate", () => {
    if (!swipe) return;
    art.emit("setBar", "played", swipe.fraction);
    syncClock();
  });
  art.on("video:progress", syncClock);

  function finish(allowResume = true) {
    if (!swipe) return;
    const { resume, label, fraction } = swipe;
    swipe = null;
    delete $player.dataset.rvSwipeTime;
    $player.classList.remove("art-progress-hover");
    if ($noticeInner.textContent === label) art.notice.show = "";
    if (!allowResume || document.hidden || !art.duration) return;

    // A delayed seek can report an earlier frame. Avoid a second seek in the usual case.
    const target = fraction * art.duration;
    if (Math.abs(art.currentTime - target) > 0.05) art.currentTime = target;
    if (resume && (fraction < 1 || $video.loop)) {
      void $video.play().catch(() => {});
    }
  }

  art.proxy($video, ["touchend", "touchcancel"], () => finish(), { passive: true });
  art.on("video:emptied", () => finish(false));
  return finish;
}
