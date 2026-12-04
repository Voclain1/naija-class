import { expect, type Locator } from "@playwright/test";

/** Check layout inside the shell, including clipping that document width misses. */
export async function expectFinanceBounds(component: Locator, label: string) {
  await expect(component, label).toBeVisible();
  const failures = await component.evaluate((root) => {
    const viewport = document.documentElement.clientWidth;
    const errors: string[] = [];
    const candidates = [root, ...Array.from(root.querySelectorAll(
      "svg[role=img], [data-finance-measure], button, a[href], input, select, [role=progressbar]",
    ))];
    for (const element of candidates) {
      const rect = element.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      const name = element.getAttribute("aria-label") || element.textContent?.trim().slice(0, 80) || element.tagName;
      let left = 0;
      let right = viewport;
      for (let parent = element.parentElement; parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        if (style.display === "contents") continue;
        if (parent === root || ["hidden", "clip", "auto", "scroll"].includes(style.overflowX)) {
          const bounds = parent.getBoundingClientRect();
          left = Math.max(left, bounds.left);
          right = Math.min(right, bounds.right);
        }
      }
      if (rect.left < left - 1 || rect.right > right + 1) {
        errors.push(`${name} [${rect.left}, ${rect.right}] exceeds [${left}, ${right}]`);
      }
      if (!(element instanceof SVGElement) && element.clientWidth && element.scrollWidth > element.clientWidth + 1) {
        errors.push(`${name} content ${element.scrollWidth}px exceeds ${element.clientWidth}px`);
      }
    }
    return errors;
  });
  expect(failures, label).toEqual([]);
}
