// d3-force-3d ships no types; only the pieces graph-layout.ts uses are declared.
/* eslint-disable @typescript-eslint/no-explicit-any */
declare module 'd3-force-3d' {
  export function forceSimulation(nodes?: unknown[]): any
  export function forceLink(links?: unknown[]): any
  export function forceManyBody(): any
  export function forceCenter(): any
}
