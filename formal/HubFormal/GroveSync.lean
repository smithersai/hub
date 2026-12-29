/-!
Model of `decide` in `zig/grove_sync.zig`.

The first part covers all 16 inputs. The second part derives the inputs from a
commit history and proves that no move drops a commit or undoes a rewind.
The Zig test compares production with the table at the end of this file.
-/

namespace HubFormal.GroveSync

/-- `kept` means that a side still contains the last agreed commit. -/
structure Facts where
  localBehind : Bool
  remoteBehind : Bool
  localKept : Bool
  remoteKept : Bool

inductive Move where
  | pull
  | push
  | diverged
  | localRewound
  | remoteRewound
  deriving DecidableEq

def nextMove (f : Facts) : Move :=
  if f.localBehind then
    if f.localKept then .pull else .localRewound
  else if f.remoteBehind then
    if f.remoteKept then .push else .remoteRewound
  else .diverged

/-! ## Exact conditions for each move -/

theorem pull_iff (f : Facts) :
    nextMove f = .pull ↔ f.localBehind = true ∧ f.localKept = true := by
  obtain ⟨a, b, c, d⟩ := f
  cases a <;> cases b <;> cases c <;> cases d <;> decide

theorem push_iff (f : Facts) :
    nextMove f = .push ↔
      f.localBehind = false ∧ f.remoteBehind = true ∧ f.remoteKept = true := by
  obtain ⟨a, b, c, d⟩ := f
  cases a <;> cases b <;> cases c <;> cases d <;> decide

theorem diverged_iff (f : Facts) :
    nextMove f = .diverged ↔ f.localBehind = false ∧ f.remoteBehind = false := by
  obtain ⟨a, b, c, d⟩ := f
  cases a <;> cases b <;> cases c <;> cases d <;> decide

theorem localRewound_iff (f : Facts) :
    nextMove f = .localRewound ↔ f.localBehind = true ∧ f.localKept = false := by
  obtain ⟨a, b, c, d⟩ := f
  cases a <;> cases b <;> cases c <;> cases d <;> decide

theorem remoteRewound_iff (f : Facts) :
    nextMove f = .remoteRewound ↔
      f.localBehind = false ∧ f.remoteBehind = true ∧ f.remoteKept = false := by
  obtain ⟨a, b, c, d⟩ := f
  cases a <;> cases b <;> cases c <;> cases d <;> decide

def Facts.swap (f : Facts) : Facts :=
  ⟨f.remoteBehind, f.localBehind, f.remoteKept, f.localKept⟩

def Move.swap : Move → Move
  | .pull => .push
  | .push => .pull
  | .diverged => .diverged
  | .localRewound => .remoteRewound
  | .remoteRewound => .localRewound

/-- Both sides follow the same rule. Different heads always meet the
condition, as `not_both_behind` shows. -/
theorem swap_sides (f : Facts)
    (one : ¬(f.localBehind = true ∧ f.remoteBehind = true)) :
    nextMove f.swap = (nextMove f).swap := by
  revert one
  obtain ⟨a, b, c, d⟩ := f
  cases a <;> cases b <;> cases c <;> cases d <;> decide

/-! ## Commit histories -/

/-- `contains new old` means that `old` is `new` or one of its ancestors. -/
structure History (C : Type) where
  contains : C → C → Bool
  trans : ∀ a b c : C, contains a b = true → contains b c = true → contains a c = true
  antisymm : ∀ a b : C, contains a b = true → contains b a = true → a = b

variable {C : Type}

/-- Without an earlier agreement there is nothing to keep. -/
def keeps (h : History C) (head : C) : Option C → Bool
  | none => true
  | some agreed => h.contains head agreed

/-- The facts that `advance` passes to `decide`. -/
def observe (h : History C) (l r : C) (agreed : Option C) : Facts where
  localBehind := h.contains r l
  remoteBehind := h.contains l r
  localKept := keeps h l agreed
  remoteKept := keeps h r agreed

/-- `advance` handles equal heads before it calls `decide`. -/
theorem not_both_behind (h : History C) {l r : C} (different : l ≠ r)
    (agreed : Option C) :
    ¬((observe h l r agreed).localBehind = true ∧
      (observe h l r agreed).remoteBehind = true) :=
  fun ⟨behind, ahead⟩ => different (h.antisymm l r ahead behind)

/-- The head that a pull installs contains the old local head and the last
agreed commit. -/
theorem pull_loses_nothing (h : History C) {l r : C} {agreed : Option C}
    (m : nextMove (observe h l r agreed) = .pull) :
    h.contains r l = true ∧ ∀ a, agreed = some a → h.contains r a = true := by
  obtain ⟨behind, kept⟩ := (pull_iff _).mp m
  refine ⟨behind, ?_⟩
  intro a e
  subst e
  exact h.trans r l a behind kept

/-- The head that a push sends contains the old remote head and the last
agreed commit. -/
theorem push_loses_nothing (h : History C) {l r : C} {agreed : Option C}
    (m : nextMove (observe h l r agreed) = .push) :
    h.contains l r = true ∧ ∀ a, agreed = some a → h.contains l a = true := by
  obtain ⟨_, behind, kept⟩ := (push_iff _).mp m
  refine ⟨behind, ?_⟩
  intro a e
  subst e
  exact h.trans l r a behind kept

/-- If either side lost the agreed commit, neither side moves. -/
theorem rewind_blocks_both (h : History C) {l r a : C}
    (lost : h.contains l a = false ∨ h.contains r a = false) :
    nextMove (observe h l r (some a)) ≠ .pull ∧
      nextMove (observe h l r (some a)) ≠ .push := by
  constructor
  · intro m
    have onLocal : h.contains l a = true := ((pull_iff _).mp m).2
    have onRemote : h.contains r a = true := (pull_loses_nothing h m).2 a rfl
    cases lost with
    | inl x => exact absurd (x.symm.trans onLocal) (by decide)
    | inr x => exact absurd (x.symm.trans onRemote) (by decide)
  · intro m
    have onRemote : h.contains r a = true := ((push_iff _).mp m).2.2
    have onLocal : h.contains l a = true := (push_loses_nothing h m).2 a rfl
    cases lost with
    | inl x => exact absurd (x.symm.trans onLocal) (by decide)
    | inr x => exact absurd (x.symm.trans onRemote) (by decide)

/-- The first check never reports a rewind. -/
theorem first_check_has_no_rewind (h : History C) (l r : C) :
    nextMove (observe h l r none) ≠ .localRewound ∧
      nextMove (observe h l r none) ≠ .remoteRewound := by
  constructor
  · intro m
    have lost : true = false := ((localRewound_iff _).mp m).2
    exact absurd lost (by decide)
  · intro m
    have lost : true = false := ((remoteRewound_iff _).mp m).2.2
    exact absurd lost (by decide)

/-- Divergence depends only on the two heads. -/
theorem diverged_iff_unrelated (h : History C) (l r : C) (agreed : Option C) :
    nextMove (observe h l r agreed) = .diverged ↔
      h.contains r l = false ∧ h.contains l r = false :=
  diverged_iff _

/-! ## Reachable witnesses -/

/-- Two commits on one base. -/
inductive Commit where
  | base
  | left
  | right

def Commit.contains : Commit → Commit → Bool
  | _, .base => true
  | .left, .left => true
  | .right, .right => true
  | _, _ => false

def fork : History Commit where
  contains := Commit.contains
  trans := by
    intro a b c
    cases a <;> cases b <;> cases c <;>
      first
        | exact fun _ _ => rfl
        | exact fun x => absurd x (by decide)
        | exact fun _ x => absurd x (by decide)
  antisymm := by
    intro a b
    cases a <;> cases b <;>
      first
        | exact fun _ _ => rfl
        | exact fun x => absurd x (by decide)
        | exact fun _ x => absurd x (by decide)

/-- A real history with different heads reaches every move. -/
theorem every_move_is_reachable :
    nextMove (observe fork .base .left (some .base)) = .pull ∧
    nextMove (observe fork .left .base (some .base)) = .push ∧
    nextMove (observe fork .left .right (some .base)) = .diverged ∧
    nextMove (observe fork .base .left (some .left)) = .localRewound ∧
    nextMove (observe fork .left .base (some .left)) = .remoteRewound :=
  ⟨rfl, rfl, rfl, rfl, rfl⟩

/-! ## Table for the Zig test -/

def both : List Bool := [false, true]

theorem mem_both (b : Bool) : b ∈ both := by
  cases b <;> simp [both]

/-- Binary order from 0000 to 1111. `localBehind` is the highest bit and
`remoteKept` is the lowest. -/
def allFacts : List Facts :=
  both.flatMap fun a => both.flatMap fun b => both.flatMap fun c =>
    both.map (Facts.mk a b c)

theorem allFacts_length : allFacts.length = 16 := rfl

theorem allFacts_complete (f : Facts) : f ∈ allFacts := by
  unfold allFacts
  exact List.mem_flatMap.mpr ⟨f.localBehind, mem_both _,
    List.mem_flatMap.mpr ⟨f.remoteBehind, mem_both _,
      List.mem_flatMap.mpr ⟨f.localKept, mem_both _,
        List.mem_map.mpr ⟨f.remoteKept, mem_both _, rfl⟩⟩⟩⟩

/-- The tag names of the Zig enum. -/
def Move.name : Move → String
  | .pull => "pull"
  | .push => "push"
  | .diverged => "diverged"
  | .localRewound => "local_rewound"
  | .remoteRewound => "remote_rewound"

def bit (b : Bool) : String := if b then "1" else "0"

/-- `localBehind remoteBehind localKept remoteKept move`, with single spaces. -/
def row (f : Facts) : String :=
  String.intercalate " "
    [bit f.localBehind, bit f.remoteBehind, bit f.localKept, bit f.remoteKept,
      (nextMove f).name]

end HubFormal.GroveSync

/- Publication of a branch check is separate from the Git operation. We
   model the generation and agreement columns of a single existing row.
   Each command corresponds to one atomic SQL update. -/
namespace HubFormal.GroveSync.Check

structure Row where
  enabled : Bool
  generation : Nat
  agreed : Option Nat

inductive Command where
  | set (enabled : Bool)
  | finish (observed agreement : Nat)

def apply (s : Row) : Command → Row
  | .set b =>
      if s.enabled = b then s else ⟨b, s.generation + 1, if b then none else s.agreed⟩
  | .finish g a =>
      if s.enabled ∧ s.generation = g then ⟨true, g + 1, some a⟩ else s

def run (s : Row) (cs : List Command) := cs.foldl apply s

theorem monotone (s : Row) (cs : List Command) :
    s.generation ≤ (run s cs).generation := by
  induction cs generalizing s with
  | nil => exact Nat.le_refl _
  | cons c cs ih =>
    apply Nat.le_trans _ (ih (apply s c))
    cases c <;> simp only [apply] <;> split <;> simp_all

theorem retired (s : Row) (g a : Nat) (later : List Command)
    (old : g < s.generation) :
    apply (run s later) (.finish g a) = run s later := by
  have neq := Nat.ne_of_gt (Nat.lt_of_lt_of_le old (monotone s later))
  simp [apply, neq]

/-- After one check wins, no sibling can change ANY field, even when
    the head and wall clock return to their previous values. -/
theorem one_winner (s : Row) (a b : Nat) (later : List Command) (on : s.enabled) :
    let first := apply s (.finish s.generation a)
    first.agreed = some a ∧
      apply (run first later) (.finish s.generation b) = run first later := by
  dsimp only
  constructor
  · simp [apply, on]
  · apply retired
    simp [apply, on]

/-- Turning sync off retires all outstanding checks, including when the
    next action immediately re-enables it against a new origin. -/
theorem consent_reset (s : Row) (a : Nat) (later : List Command) (on : s.enabled) :
    let after := run (apply s (.set false)) later
    apply after (.finish s.generation a) = after := by
  apply retired
  simp [apply, on]

end HubFormal.GroveSync.Check
