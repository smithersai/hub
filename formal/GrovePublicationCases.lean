import HubFormal.GrovePublication
open HubFormal.GrovePublication

-- Two writers have both staged their packs and sent a conditional PUT at
-- revision zero. Both callers lost their replies. Each original request may
-- reach storage late (A,B) or disappear (x,y). A retry (a,b) reads afresh.
def event (s : Store) (c : String) : Event :=
  match c with
  | "A" => .deliver 0 ⟨1,1⟩
  | "B" => .deliver 0 ⟨2,2⟩
  | "a" => .deliver s.log.length ⟨1,1⟩
  | "b" => .deliver s.log.length ⟨2,2⟩
  | _ => .drop

def main : IO Unit := do
  for first in ["A","x"] do
    for second in ["B","y"] do
      let actions := [first,second,"a","b"]
      for a in actions do
        for b in actions.erase a do
          for c in (actions.erase a).erase b do
            for d in ((actions.erase a).erase b).erase c do
              let mut s := run {} [.upload 1, .upload 2]
              let mut row := a ++ b ++ c ++ d
              for name in [a,b,c,d] do
                s := step s (event s name)
                row := row ++ " " ++ "-" ++ String.join (s.log.reverse.map fun p => toString p.id)
              IO.println row
