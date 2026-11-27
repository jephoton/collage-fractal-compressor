/**
 * Pure geometry for the GPU encoder: domain grid, range grid, dispatch plan.
 * No WebGPU globals; importable in Node. See design D1 and D4.
 *
 * Domain index is raster order (dy outer, dx inner), identical to
 * `buildDomainPool` in src/core/encoder.ts, so indices agree with the CPU.
 */

/** Domain block edge for 8x8 ranges (domains are 2x the range, shrunk 2x). */
export const DOMAIN_SIZE = 16;
export const RANGE_SIZE = 8;

export interface DomainGrid {
  width: number;
  height: number;
  stride: number;
  /** Domains per row. 0 when no 16x16 domain fits. */
  cols: number;
  /** Domain rows. 0 when no 16x16 domain fits. */
  rows: number;
}

export interface Origin {
  x: number;
  y: number;
}

function assertStride(stride: number): void {
  if (!Number.isInteger(stride) || stride < 1) {
    throw new RangeError(`stride must be a positive integer, got ${stride}`);
  }
}

/**
 * The grid of domain origins for range blocks of `size`: every `stride` pixels
 * with a (2 * size) block inside (adaptive-blocks D3).
 */
export function domainGridFor(size: number, width: number, height: number, stride: number): DomainGrid {
  assertStride(stride);
  if (!Number.isInteger(size) || size < 1) throw new RangeError(`bad block size ${size}`);
  const dom = 2 * size;
  const fits = width >= dom && height >= dom;
  return {
    width,
    height,
    stride,
    cols: fits ? Math.floor((width - dom) / stride) + 1 : 0,
    rows: fits ? Math.floor((height - dom) / stride) + 1 : 0,
  };
}

/** The grid of domain origins: every `stride` pixels with a 16x16 block inside. */
export function domainGrid(width: number, height: number, stride: number): DomainGrid {
  return domainGridFor(RANGE_SIZE, width, height, stride);
}

export function domainCount(grid: DomainGrid): number {
  return grid.cols * grid.rows;
}

/** Top-left pixel of domain `i` (raster order). Throws if i is not a valid index. */
export function originOf(grid: DomainGrid, i: number): Origin {
  if (!Number.isInteger(i) || i < 0 || i >= domainCount(grid)) {
    throw new RangeError(`domain index ${i} out of range 0..${domainCount(grid) - 1}`);
  }
  return {
    x: (i % grid.cols) * grid.stride,
    y: Math.floor(i / grid.cols) * grid.stride,
  };
}

/** Inverse of `originOf`. Throws if (dx, dy) is not a grid origin. */
export function indexOf(grid: DomainGrid, dx: number, dy: number): number {
  const col = dx / grid.stride;
  const row = dy / grid.stride;
  if (!Number.isInteger(col) || !Number.isInteger(row) || col < 0 || row < 0 || col >= grid.cols || row >= grid.rows) {
    throw new RangeError(`(${dx}, ${dy}) is not a domain origin`);
  }
  return row * grid.cols + col;
}

export interface RangeGrid {
  cols: number;
  rows: number;
}

/** Range blocks of 8x8 in raster order. Image size must be a multiple of 8. */
export function rangeGrid(width: number, height: number): RangeGrid {
  if (width % RANGE_SIZE !== 0 || height % RANGE_SIZE !== 0) {
    throw new RangeError(`image ${width}x${height} is not a multiple of ${RANGE_SIZE}`);
  }
  return { cols: width / RANGE_SIZE, rows: height / RANGE_SIZE };
}

export function rangeCount(grid: RangeGrid): number {
  return grid.cols * grid.rows;
}

/** Top-left pixel of range block `r` (raster order). */
export function rangeOrigin(grid: RangeGrid, r: number): Origin {
  if (!Number.isInteger(r) || r < 0 || r >= rangeCount(grid)) {
    throw new RangeError(`range index ${r} out of range 0..${rangeCount(grid) - 1}`);
  }
  return { x: (r % grid.cols) * RANGE_SIZE, y: Math.floor(r / grid.cols) * RANGE_SIZE };
}

/**
 * One compute dispatch. It handles range indices `offset .. offset+count-1`.
 * The workgroup grid is dimX x dimY (dimX*dimY >= count); a workgroup (x, y)
 * has linear index `offset + y*dimX + x`. Indices >= offset+count (the tail of
 * the last row) are out of range for THIS dispatch, so the shader must compare
 * against the dispatch end, not only the global range count.
 */
export interface Dispatch {
  offset: number;
  count: number;
  dimX: number;
  dimY: number;
}

/**
 * Split `count` ranges into dispatches. Each dimension is <= `limit`
 * (maxComputeWorkgroupsPerDimension) and each dispatch covers at most
 * min(cap, limit*limit) ranges. Dispatches are contiguous and in order.
 */
export function planDispatches(count: number, limit: number, cap: number = Number.MAX_SAFE_INTEGER): Dispatch[] {
  if (!Number.isInteger(count) || count < 0) throw new RangeError(`bad count ${count}`);
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError(`bad limit ${limit}`);
  if (!Number.isInteger(cap) || cap < 1) throw new RangeError(`bad cap ${cap}`);
  const perDispatch = Math.min(cap, limit * limit);
  const plan: Dispatch[] = [];
  for (let offset = 0; offset < count; offset += perDispatch) {
    const n = Math.min(perDispatch, count - offset);
    const dimX = Math.min(n, limit);
    plan.push({ offset, count: n, dimX, dimY: Math.ceil(n / dimX) });
  }
  return plan;
}

/** Linear range index of workgroup (x, y) in a dispatch starting at `offset` with width `dimX`. */
export function linearIndex(offset: number, dimX: number, x: number, y: number): number {
  return offset + y * dimX + x;
}

/** Inverse of `linearIndex`: the workgroup (x, y) that handles `index`. */
export function workgroupOf(offset: number, dimX: number, index: number): { x: number; y: number } {
  const local = index - offset;
  return { x: local % dimX, y: Math.floor(local / dimX) };
}

/**
 * True when workgroup (x, y) of `dispatch` handles a real range: its linear
 * index is below the dispatch end `offset + count`. This is the shader's early
 * return test; comparing against the global range count alone would let a
 * workgroup past the end of a shorter dispatch write into the next dispatch.
 */
export function inDispatchRange(dispatch: Dispatch, x: number, y: number): boolean {
  return linearIndex(dispatch.offset, dispatch.dimX, x, y) < dispatch.offset + dispatch.count;
}

/** True when `index` does not name a real range (index >= count). */
export function isOutOfRange(index: number, count: number): boolean {
  return index >= count;
}
