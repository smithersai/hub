import HubFormal.GroveOverlay

/-!
Prints `zig/grove_overlay_cases.txt`.

The table visits every state that the actions below can reach, and tries every
action in each one. So it covers histories of any length over these actions.

    limits FILES BYTES
    actions ACTION ...
    world SEEDS SIZE LAST
    PARENT VIA ROWS SEEN STEP ...

An action is `e` with the indexes of its branch, head, path, original and body,
or `d` with the indexes of its branch and path.

A world starts with SEEDS edits of `main` at the first head. Each changes an
empty file to SIZE bytes, the last one to LAST bytes. They fill the branch up to
one of its limits and are not printed. An empty line ends a world.

States count from 0 in each world. Action VIA of state PARENT first reached the
state. ROWS holds branch, path, base, original and body of each edit. SEEN holds,
for each branch, `dirty`, then for each head `stale` and the text of each path.
STEP is the answer to one action and the state after it.
-/

namespace HubFormal.GroveOverlay

/-- Names that differ only in case must stay apart. -/
def branches : List String := ["main", "Main"]
def paths : List String := ["A", "a"]
def heads : List String :=
  [String.join (List.replicate 40 "a"), String.join (List.replicate 40 "b")]
def texts : List String := ["", "x", "yy"]

def badPath : String := ".git"
def badHead : String := "HEAD"

/-- The limits of `grove_overlay.zig`. `accepts` is exact for the inputs here. -/
def rules : Rules where
  accepts := fun _ h p _ _ => h != badHead && p != badPath
  files := 256
  bytes := 16 * 1024 * 1024

def edits (b : String) (ps : List String) (changes : List (String × String)) : List Action :=
  heads.flatMap fun h => ps.flatMap fun p =>
    changes.map fun change => Action.edit b h p change.1 change.2

/-- The changes on one path can save, save again, and revert. Two originals
occur, so a later save often sends one that must be ignored. -/
def actions : List Action :=
  edits "main" paths [("", "x"), ("x", ""), ("x", "yy")] ++
  paths.map (Action.discard "main") ++
  edits "Main" ["a"] [("", "x"), ("x", "")] ++
  [Action.discard "Main" "a",
    Action.edit "main" (heads.headD "") badPath "" "x",
    Action.edit "main" badHead "A" "" "x"]

def index (names : List String) (name : String) : String :=
  toString (names.findIdx fun n => n == name)

def branchIndex : String → String := index branches
def headIndex : String → String := index (heads ++ [badHead])
def pathIndex : String → String := index (paths ++ [badPath])
def textIndex : String → String := index texts

def Action.code : Action → String
  | .edit b h p o x =>
    String.join ["e", branchIndex b, headIndex h, pathIndex p, textIndex o, textIndex x]
  | .discard b p => String.join ["d", branchIndex b, pathIndex p]

def Row.code (r : Row) : String :=
  String.join [branchIndex r.branch, pathIndex r.path, headIndex r.base,
    textIndex r.original, textIndex r.body]

def rowsCode (t : Table) : String :=
  let rows := (branches.flatMap (exported t)).filter fun r => paths.contains r.path
  if rows.isEmpty then "-" else String.intercalate "," (rows.map Row.code)

def bit (b : Bool) : String := if b then "1" else "0"

def textCode : Except Refusal (Option String) → String
  | .ok none => "-"
  | .ok (some x) => textIndex x
  | .error _ => "s"

def seenCode (t : Table) : String :=
  String.join (branches.map fun b =>
    bit (dirty t b) ++ String.join (heads.map fun h =>
      bit (stale t b h) ++ String.join (paths.map fun p => textCode (readText t b h p))))

def answerCode : Option Refusal → String
  | none => "k"
  | some .invalid => "i"
  | some .stale => "s"
  | some .full => "f"

structure Node where
  table : Table
  rows : String
  origin : String
  deriving Inhabited

def filler (bytes : Nat) : String := String.join (List.replicate bytes "x")

def printWorld (seeds size last : Nat) : IO Unit := do
  IO.println s!"world {seeds} {size} {last}"
  let body := filler size
  let lastBody := filler last
  let start := run rules [] ((List.range seeds).map fun i =>
    Action.edit "main" (heads.headD "") s!"z{i}" "" (if i + 1 = seeds then lastBody else body))
  let mut nodes : Array Node := #[⟨start, rowsCode start, "- -"⟩]
  let mut id := 0
  while id < nodes.size do
    let node := nodes[id]!
    let mut line := s!"{node.origin} {node.rows} {seenCode node.table}"
    let mut via := 0
    for action in actions do
      let result := step rules node.table action
      let rows := rowsCode result.2
      let target := (nodes.findIdx? fun n => n.rows == rows).getD nodes.size
      if target = nodes.size then
        nodes := nodes.push ⟨result.2, rows, s!"{id} {via}"⟩
      line := line ++ s!" {answerCode result.1}{target}"
      via := via + 1
    IO.println line
    id := id + 1
  IO.println ""

end HubFormal.GroveOverlay

open HubFormal.GroveOverlay in
/-- An empty branch, one with room for one more file, and one with room for
three more bytes. -/
def main : IO Unit := do
  IO.println s!"limits {rules.files} {rules.bytes}"
  IO.println (String.intercalate " " ("actions" :: actions.map Action.code))
  printWorld 0 0 0
  printWorld 255 1 1
  printWorld 16 1048576 1048573
