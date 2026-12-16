import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";

afterEach(() => {
  cleanup();
});

// Provide jsdom polyfills for APIs used by RustVault UI
if (typeof window.matchMedia !== "function") {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

if (typeof window.IntersectionObserver !== "function") {
  class MockIntersectionObserver implements IntersectionObserver {
    readonly root = null;
    readonly rootMargin = "";
    readonly thresholds = [];
    private readonly targets = new Set<Element>();
    constructor(private readonly callback: IntersectionObserverCallback) {}
    private readonly intersect = (event: Event) => {
      this.callback([{ isIntersecting: true, target: event.target } as IntersectionObserverEntry], this);
    };
    disconnect() {
      for (const element of this.targets) this.unobserve(element);
    }
    observe(element: Element) {
      this.targets.add(element);
      element.addEventListener("test-visible", this.intersect);
    }
    takeRecords(): IntersectionObserverEntry[] {
      return [];
    }
    unobserve(element: Element) {
      this.targets.delete(element);
      element.removeEventListener("test-visible", this.intersect);
    }
  }
  Object.defineProperty(window, "IntersectionObserver", {
    writable: true,
    value: MockIntersectionObserver,
  });
}

// Stateful jsdom HTMLMediaElement harness (eliminates 37 `Not implemented` warnings while
// preserving spyability for explicit play-success, play-failure, pause, and load assertions)
if (typeof window.HTMLMediaElement !== "undefined") {
  const pausedState = new WeakMap<HTMLMediaElement, boolean>();

  Object.defineProperty(window.HTMLMediaElement.prototype, "paused", {
    configurable: true,
    get(this: HTMLMediaElement) {
      return pausedState.get(this) ?? true;
    },
  });

  Object.defineProperty(window.HTMLMediaElement.prototype, "play", {
    configurable: true,
    writable: true,
    value: function play(this: HTMLMediaElement): Promise<void> {
      pausedState.set(this, false);
      this.dispatchEvent(new Event("play"));
      return Promise.resolve();
    },
  });

  Object.defineProperty(window.HTMLMediaElement.prototype, "pause", {
    configurable: true,
    writable: true,
    value: function pause(this: HTMLMediaElement): void {
      const wasPlaying = pausedState.get(this) === false;
      pausedState.set(this, true);
      if (wasPlaying) {
        this.dispatchEvent(new Event("pause"));
      }
    },
  });

  Object.defineProperty(window.HTMLMediaElement.prototype, "load", {
    configurable: true,
    writable: true,
    value: function load(this: HTMLMediaElement): void {
      pausedState.set(this, true);
    },
  });
}
