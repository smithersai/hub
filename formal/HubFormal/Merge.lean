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

end HubFormal.Merge
