/** Seeded generator, so a failing property prints a seed that replays it. */
export function rng(seed: number) {
  let state = seed >>> 0 || 1
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (n: number): number => Math.floor(next() * n)
  return { int, pick: <A>(items: ReadonlyArray<A>): A => items[int(items.length)]! }
}
export type Random = ReturnType<typeof rng>
