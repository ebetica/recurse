// Keep slide browsing independent of both canvas gestures and presentation.
export function navigation(go: (delta: number) => void) {
  const bar = document.createElement("div");
  bar.className = "slide-nav";
  bar.innerHTML = `<button type="button" class="btn" title="Previous slide (←)">Previous</button>
    <span role="status"></span>
    <button type="button" class="btn" title="Next slide (→)">Next</button>
    <button type="button" class="btn primary">Present</button>`;
  const [previous, next, present] = bar.querySelectorAll("button");
  previous.onclick = () => go(-1);
  next.onclick = () => go(1);
  return {
    bar,
    present,
    update(index: number, count: number) {
      previous.disabled = index === 0;
      next.disabled = index === count - 1;
      const label = `Slide ${index + 1} of ${count}`;
      bar.querySelector("span")!.textContent = label;
      return label;
    },
  };
}
