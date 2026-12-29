import { render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnimatedGrid } from "../components/AnimatedGrid";
import type { SortDirection } from "../sorting";

function grid(ids: string[], dir: SortDirection, scope = "video") {
  return (
    <AnimatedGrid scopeKey={scope} sort={{ field: "name", dir }}>
      {ids.map((id, i) => <div key={id} data-flip-key={id} data-index={i} />)}
    </AnimatedGrid>
  );
}

describe("Grid sorts with new or previously offscreen cards", () => {
  const original = Object.getOwnPropertyDescriptor(HTMLDivElement.prototype, "animate");
  const moves = new Map<string, { transform: string; delay: number; fill?: FillMode }>();

  beforeEach(() => {
    // Simulate two columns of 200px cards. Only nearby rows should be measured.
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(200);
    vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
      return 200 * Math.floor(Number(this.dataset.index) / 2);
    });
    Object.defineProperty(HTMLDivElement.prototype, "animate", {
      configurable: true,
      value(this: HTMLElement, frames: Keyframe[], options: KeyframeAnimationOptions) {
        moves.set(this.dataset.flipKey!, {
          transform: String(frames[0].transform), delay: options.delay ?? 0, fill: options.fill,
        });
        return { cancel: vi.fn() };
      },
    });
  });

  afterEach(() => {
    moves.clear();
    vi.restoreAllMocks();
    if (original) Object.defineProperty(HTMLDivElement.prototype, "animate", original);
    else Reflect.deleteProperty(HTMLDivElement.prototype, "animate");
  });

  it("gives disjoint pages a visible, directional entrance on every reversal", () => {
    const { container, rerender } = render(grid(["a", "b"], "asc"));
    container.querySelector<HTMLElement>("[data-animated-grid]")!.style.gridTemplateColumns = "200px 200px";
    expect(moves.size).toBe(0);
    rerender(grid(["z", "y"], "desc"));
    expect(moves.get("z")?.transform).toContain("0px, -120px, 0");
    expect(moves.get("z")?.delay).toBeGreaterThan(moves.get("y")!.delay);
    expect(moves.get("z")?.fill).toBe("backwards");
    rerender(grid(["a", "b"], "asc"));
    expect(moves.get("a")?.transform).toContain("0px, 120px, 0");
    expect(moves.get("a")?.delay).toBeLessThan(moves.get("b")!.delay);
  });

  it("preserves measured positions while animating items brought in from beyond the viewport", () => {
    const ids = Array.from({ length: 100 }, (_, i) => String(i));
    const { rerender } = render(grid(ids, "asc", "image"));
    rerender(grid(["99", "1", "0", ...ids.slice(2, -1)], "desc", "image"));
    expect(moves.get("99")?.transform).toContain("0px, -120px, 0");
    expect(moves.get("0")?.transform).toContain("0px, -200px, 0");
    expect(moves.has("1")).toBe(false);
    expect(moves.has("98")).toBe(false);
  });

  it("does not animate across categories or when a page refreshes without a sort", () => {
    const { rerender } = render(grid(["a"], "asc"));
    rerender(grid(["z"], "desc", "image"));
    rerender(grid(["y"], "desc", "image"));
    expect(moves.size).toBe(0);
  });
});
