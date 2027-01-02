import Std

namespace HubFormal.Merge

/- At one fixed path, an entry represents its complete metadata. Absence
and a direct conflict both contribute no entry to the structural pass. -/
variable {Entry : Type} [DecidableEq Entry]

def selectEntry (base ours theirs : Option Entry) : Option Entry :=
  if ours = theirs then ours
  else if base = ours then theirs
  else if base = theirs then ours
  else none

theorem select_swap (base ours theirs : Option Entry) :
    selectEntry base ours theirs = selectEntry base theirs ours := by
  unfold selectEntry
  split <;> split <;> grind

theorem selected_side {base ours theirs : Option Entry} {e : Entry}
    (h : selectEntry base ours theirs = some e) :
    ours = some e ∨ theirs = some e := by
  unfold selectEntry at h
  split at h
  · exact Or.inl h
  split at h
  · exact Or.inr h
  split at h
  · exact Or.inl h
  · contradiction

/-- Compare the selected blocker to our entry at its path, even when our
tree still contains an explicit directory there. -/
def report (ours : Option Entry) (blocker child : Entry) : Entry × Entry :=
  if ours = some blocker then (blocker, child) else (child, blocker)

/-- Each valid input excludes a non-directory and its descendant coexisting.
If both survived per-path selection, they came from opposite sides. Swapping
the two inputs swaps the reported entries. -/
theorem structural_provenance {baseA oursA theirsA baseD oursD theirsD : Option Entry}
    {blocker child : Entry}
    (ancestor : selectEntry baseA oursA theirsA = some blocker)
    (descendant : selectEntry baseD oursD theirsD = some child)
    (validOurs : oursA = some blocker → oursD ≠ some child)
    (validTheirs : theirsA = some blocker → theirsD ≠ some child) :
    ((oursA = some blocker ∧ theirsD = some child ∧ report oursA blocker child = (blocker, child)) ∨
     (theirsA = some blocker ∧ oursD = some child ∧ report oursA blocker child = (child, blocker))) ∧
    report theirsA blocker child = (report oursA blocker child).swap := by
  rcases selected_side ancestor with ours | theirs
  · have hd := (selected_side descendant).resolve_left (validOurs ours)
    have ht : theirsA ≠ some blocker := fun h => validTheirs h hd
    simp [report, ours, hd, ht]
  · have hd := (selected_side descendant).resolve_right (validTheirs theirs)
    have ho : oursA ≠ some blocker := fun h => validOurs h hd
    simp [report, theirs, hd, ho]

variable {Path : Type}

/-- As in the structural pass, parents may still be implicit. -/
def Consistent (ancestor : Path → Path → Prop) (blocks : Entry → Prop)
    (tree : Path → Option Entry) : Prop :=
  ∀ a d x y, ancestor a d → blocks x → tree a = some x → tree d ≠ some y

/-- A deletion is an edit to absence, just as a replacement is an edit to presence. -/
def KeepsEdits (base side result : Path → Option Entry) : Prop :=
  ∀ p, side p ≠ base p → result p = side p

def selectedTree (base ours theirs : Path → Option Entry) (p : Path) : Option Entry :=
  selectEntry (base p) (ours p) (theirs p)

/-- A selected entry missing on one side must be an edit on the other.
    Thus every candidate that keeps the edits must contain this entry. -/
private theorem forced_entry {base ours theirs result : Path → Option Entry}
    (keep : KeepsEdits base ours result) {p : Path} {e : Entry}
    (selected : selectedTree base ours theirs p = some e) (other : theirs p ≠ some e) :
    result p = some e := by
  have oursEq := (selected_side selected).resolve_right other
  have changed : ours p ≠ base p := by
    intro h
    have different : ours p ≠ theirs p := by
      rw [oursEq]
      exact Ne.symm other
    simp [selectedTree, selectEntry, different, ← h, other] at selected
  exact (keep p changed).trans oursEq

/-- For structurally valid inputs, the direct and structural passes accept
    exactly when some consistent assignment can retain both sets of edits.
    Unchanged paths in the witness are unconstrained. This is before filling
    in missing ancestor directories. -/
theorem clean_iff_edits_compatible {ancestor : Path → Path → Prop} {blocks : Entry → Prop}
    (base ours theirs : Path → Option Entry)
    (left : Consistent ancestor blocks ours) (right : Consistent ancestor blocks theirs) :
    ((∀ p, ours p = theirs p ∨ base p = ours p ∨ base p = theirs p) ∧
      Consistent ancestor blocks (selectedTree base ours theirs)) ↔
    ∃ result, Consistent ancestor blocks result ∧
      KeepsEdits base ours result ∧ KeepsEdits base theirs result := by
  constructor
  · rintro ⟨direct, valid⟩
    refine ⟨selectedTree base ours theirs, valid, ?_, ?_⟩
    all_goals
      intro p changed
      specialize direct p
      unfold selectedTree selectEntry
      grind
  · rintro ⟨result, valid, keepOurs, keepTheirs⟩
    constructor
    · intro p
      by_cases h : base p = ours p
      · exact Or.inr (Or.inl h)
      by_cases k : base p = theirs p
      · exact Or.inr (Or.inr k)
      exact Or.inl ((keepOurs p (Ne.symm h)).symm.trans (keepTheirs p (Ne.symm k)))
    · intro a d x y below blocker ha hd
      have la := left a d x y below blocker
      have ra := right a d x y below blocker
      have forced {p : Path} {e : Entry} (sel : selectedTree base ours theirs p = some e)
          (exclusive : ours p = some e → theirs p ≠ some e) : result p = some e := by
        by_cases h : ours p = some e
        · exact forced_entry keepOurs sel (exclusive h)
        · unfold selectedTree at sel
          rw [select_swap] at sel
          exact forced_entry keepTheirs sel h
      apply valid a d x y below blocker
      · exact forced ha fun l r => (selected_side hd).elim (la l) (ra r)
      · exact forced hd fun l r => (selected_side ha).elim (fun h => la h l) (fun h => ra h r)

/-- If the witness also leaves untouched paths alone, the assignment is
    unique. This is the criterion used by the finite candidate search. -/
theorem unique_selection {base ours theirs result : Path → Option Entry}
    (left : KeepsEdits base ours result) (right : KeepsEdits base theirs result)
    (unchanged : ∀ p, ours p = base p → theirs p = base p → result p = base p) :
    result = selectedTree base ours theirs := by
  funext p
  specialize left p
  specialize right p
  specialize unchanged p
  unfold selectedTree selectEntry
  grind

omit [DecidableEq Entry]

/-- Canonicalization fills only absent ancestors of selected entries.
    Paths are abstract, so the existence test need not be computable. -/
noncomputable def fillParents (ancestor : Path → Path → Prop) (dir : Path → Entry)
    (tree : Path → Option Entry) (p : Path) : Option Entry := by
  classical
  exact if tree p = none ∧ ∃ d y, ancestor p d ∧ tree d = some y then some (dir p) else tree p

theorem fillParents_preserves {tree : Path → Option Entry} {p : Path} {x : Entry}
    (ancestor : Path → Path → Prop) (dir : Path → Entry) (present : tree p = some x) :
    fillParents ancestor dir tree p = some x := by
  simp [fillParents, present]

/-- Even a newly synthesized directory has all of its ancestors. No selected
    file or symlink has to be replaced to achieve this closure. -/
theorem fillParents_closed {ancestor : Path → Path → Prop} {blocks : Entry → Prop}
    {dir : Path → Entry} {tree : Path → Option Entry}
    (trans : ∀ a b c, ancestor a b → ancestor b c → ancestor a c)
    (directory : ∀ p, ¬ blocks (dir p)) (valid : Consistent ancestor blocks tree)
    {a d : Path} {y : Entry} (below : ancestor a d)
    (present : fillParents ancestor dir tree d = some y) :
    ∃ x, fillParents ancestor dir tree a = some x ∧ ¬ blocks x := by
  have original : ∃ p z, ancestor a p ∧ tree p = some z := by
    unfold fillParents at present
    split at present
    next h =>
      obtain ⟨_, p, z, hp, hz⟩ := h
      exact ⟨p, z, trans a d p below hp, hz⟩
    next => exact ⟨d, y, below, present⟩
  cases ha : tree a with
  | none =>
    refine ⟨dir a, ?_, directory a⟩
    unfold fillParents
    exact ite_eq_left ⟨ha, original⟩
  | some x =>
    obtain ⟨p, z, hp, hz⟩ := original
    exact ⟨x, fillParents_preserves ancestor dir ha, fun h => valid a p x z hp h ha hz⟩

end HubFormal.Merge
