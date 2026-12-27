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

end HubFormal.Nested
