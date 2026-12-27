/- A projection of stack publication onto one child, its parent, and main.
   A row change outside the projection can also make the real transaction fail.
   Tree labels stand for the entire contents at the given revision. -/
namespace HubFormal.Nested

structure State where
  parentOpen : Bool
  childOpen : Bool
  mainRev : Nat
  parentRev : Nat
  parentTree : Nat
  childTree : Nat
  mainTree : Nat

def publishChild (s : State) (base next : Nat) : Option State :=
  if s.childOpen = true ∧ s.parentOpen = true ∧ s.parentRev = base then
    some { s with childOpen := false, parentRev := next, parentTree := s.childTree }
  else none

def publishParent (s : State) (base head next : Nat) : Option State :=
  if s.parentOpen = true ∧ s.mainRev = base ∧ s.parentRev = head then
    some { s with parentOpen := false, mainRev := next, mainTree := s.parentTree }
  else none

theorem closed_parent_rejects_child (s t : State) (base head next cb cn : Nat)
    (h : publishParent s base head next = some t) :
    publishChild t cb cn = none := by
  unfold publishParent at h
  split at h
  · cases h
    simp [publishChild]
  · contradiction

theorem child_invalidates_stale_parent (s t : State) (head next base tip : Nat)
    (h : publishChild s head next = some t) (fresh : next ≠ head) :
    publishParent t base head tip = none := by
  unfold publishChild at h
  split at h
  · cases h
    simp [publishParent, fresh]
  · contradiction

theorem consecutive_landings_keep_child_tree (s t u : State) (cb cn base head tip : Nat)
    (hc : publishChild s cb cn = some t) (hp : publishParent t base head tip = some u) :
    u.mainTree = s.childTree ∧ u.parentOpen = false ∧ u.childOpen = false := by
  unfold publishChild at hc
  split at hc
  · cases hc
    unfold publishParent at hp
    split at hp
    · cases hp
      exact ⟨rfl, rfl, rfl⟩
    · contradiction
  · contradiction

/-- Publishing the child updates the parent's working tree without advancing main. -/
theorem child_is_staged (s t : State) (base next : Nat)
    (h : publishChild s base next = some t) :
    t.mainRev = s.mainRev ∧ t.mainTree = s.mainTree ∧ t.parentRev = next ∧
    t.parentTree = s.childTree ∧ t.parentOpen = true := by
  unfold publishChild at h
  split at h
  next ok =>
    cases h
    exact ⟨rfl, rfl, rfl, rfl, ok.2.1⟩
  next => contradiction

/-- Even reusing a revision number cannot publish the same child twice. -/
theorem child_at_most_once (s t : State) (base next retry next' : Nat)
    (h : publishChild s base next = some t) :
    publishChild t retry next' = none := by
  unfold publishChild at h
  split at h
  · cases h
    simp [publishChild]
  · contradiction

/-- A parent retry after an acknowledged publication cannot overwrite main. -/
theorem parent_at_most_once (s t : State) (base head tip b h n : Nat)
    (ok : publishParent s base head tip = some t) :
    publishParent t b h n = none := by
  unfold publishParent at ok
  split at ok
  · cases ok
    simp [publishParent]
  · contradiction

/-- For a successful child publication, these are the precise revisions needed
    for the next parent publication in this projection. -/
theorem refreshed_parent_iff (s t : State) (cb cn base head tip : Nat)
    (hc : publishChild s cb cn = some t) :
    (publishParent t base head tip).isSome = true ↔ s.mainRev = base ∧ cn = head := by
  obtain ⟨main, _, parent, _, opened⟩ := child_is_staged s t cb cn hc
  simp [publishParent, main, parent, opened]

/-- The two successful writes are observable on main as one publication. -/
theorem publish_sequence (s : State) (next tip : Nat)
    (c : s.childOpen = true) (p : s.parentOpen = true) :
    ((publishChild s s.parentRev next).bind
      (fun t => publishParent t s.mainRev next tip)).map (fun u => (u.mainRev, u.mainTree)) =
      some (tip, s.childTree) := by
  simp [publishChild, publishParent, c, p]

/-- If a rewound parent head races a newer main, fixing only the head is insufficient. -/
theorem stale_main_after_child (s t : State) (base next old tip : Nat)
    (hc : publishChild s base next = some t) (stale : s.mainRev ≠ old) :
    publishParent t old next tip = none := by
  have main := (child_is_staged s t base next hc).1
  simp [publishParent, main, stale]

end HubFormal.Nested
