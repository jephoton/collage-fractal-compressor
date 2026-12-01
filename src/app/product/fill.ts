/**
 * Filled slider tracks (polish pass, 2026-11-27). The CSS paints the part of a range input's track
 * left of the thumb from `--fill` on its `.slider` wrapper; this keeps `--fill` in step with the
 * value, including values set from code (Reset, zoom keys, the drawer's Play).
 */
export function syncFill(input: HTMLInputElement): void {
  const min = Number(input.min || 0);
  const max = Number(input.max || 100);
  const f = max > min ? (Number(input.value) - min) / (max - min) : 0;
  (input.parentElement ?? input).style.setProperty("--fill", `${(Math.min(1, Math.max(0, f)) * 100).toFixed(2)}%`);
}

export function syncAllFills(root: ParentNode = document): void {
  for (const el of root.querySelectorAll<HTMLInputElement>('.slider input[type="range"]')) syncFill(el);
}
