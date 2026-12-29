import HubFormal.GroveSync

open HubFormal.GroveSync.Check

-- x toggles off, y toggles on. A and B complete checks started at generation
-- zero. F starts a fresh check and completes it immediately if enabled.
def action (s : Row) : String → Command
  | "x" => .set false
  | "y" => .set true
  | "A" => .finish 0 1
  | "B" => .finish 0 2
  | _ => .finish s.generation 3

def main : IO Unit := do
  let alphabet := ["x","y","A","B","F"]
  for a in alphabet do
    for b in alphabet do
      for c in alphabet do
        for d in alphabet do
          let mut s : Row := ⟨true, 0, none⟩
          let mut line := a ++ b ++ c ++ d
          for name in [a,b,c,d] do
            s := apply s (action s name)
            line := line ++ s!" {s.enabled.toNat}{s.generation}{s.agreed.getD 0}"
          IO.println line
