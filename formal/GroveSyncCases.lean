import HubFormal.GroveSync

/-- Prints the 16 rows of `zig/grove_sync_cases.txt`. -/
def main : IO Unit := do
  for f in HubFormal.GroveSync.allFacts do
    IO.println (HubFormal.GroveSync.row f)
