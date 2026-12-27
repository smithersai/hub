import type { Client } from "./fsClient.ts"

// A and B are successive commits on the base. Only C1 exists when work starts.
export const histories = [
  { label: "adopts the exact base tip", tip: "B", common: "B" },
  { label: "adds a local commit on top of the new tip", tip: "local", common: "B" },
  { label: "adopts only the first base change", tip: "A", common: "A" },
  { label: "branches from an intermediate base commit", tip: "fork", common: "A" },
  { label: "keeps a divergent branch behind", tip: "own", common: "C1" },
] as const

export function history(client: Client) {
  const C1 = client.commit({ file: "initial" }, [])
  const A = client.commit({ file: "first" }, [C1])
  const B = client.commit({ file: "second" }, [A])
  const local = client.commit({ file: "second", topic: "answer" }, [B])
  const fork = client.commit({ file: "first", topic: "answer" }, [A])
  const own = client.commit({ file: "initial", topic: "answer" }, [C1])
  return { C1, A, B, local, fork, own }
}
