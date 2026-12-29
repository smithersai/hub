/-!
The model takes the visible file bodies after edits are substituted. One entry
per path per view. Identity implies equal size. This assumes complete trees
and models logical bytes only. It does not prove Git parsing or allocation.
-/

namespace HubFormal.GroveStorage

variable {Body : Type} [DecidableEq Body]

def full (bytes : Body → Nat) (xs : List Body) : Nat := (xs.map bytes).sum

/-- Count each payload on its last occurrence, independent of path. -/
def used (bytes : Body → Nat) : List Body → Nat
  | [] => 0
  | b :: rest => (if b ∈ rest then 0 else bytes b) + used bytes rest

/-- Directly count redundant copies without subtracting totals. -/
def saved (bytes : Body → Nat) : List Body → Nat
  | [] => 0
  | b :: rest => (if b ∈ rest then bytes b else 0) + saved bytes rest

variable (bytes : Body → Nat)

theorem conservation (xs : List Body) :
    used bytes xs + saved bytes xs = full bytes xs := by
  induction xs with
  | nil => rfl
  | cons b rest ih =>
    have step : full bytes (b :: rest) = bytes b + full bytes rest := rfl
    rw [used, saved, step]
    split <;> omega

theorem subtraction_exact (xs : List Body) :
    full bytes xs - used bytes xs = saved bytes xs := by
  have := conservation bytes xs
  omega

/-- Reordering branch enumeration or file traversal cannot change the total. -/
theorem order_independent {xs ys : List Body} (p : xs.Perm ys) :
    used bytes xs = used bytes ys := by
  induction p with
  | nil => rfl
  | cons a p ih =>
    rw [used, used, ih]
    simp only [p.mem_iff]
  | swap a b rest =>
    by_cases e : a = b
    · subst a; rfl
    simp only [used, List.mem_cons, e, Ne.symm e, false_or]
    omega
  | trans _ _ ih jh => exact ih.trans jh

/-- A fork adds a complete view to the baseline while reusing all its bodies.
Includes repeated paths, empty files, and forks of a subset of existing views. -/
theorem fork {copy scope : List Body} (included : ∀ b ∈ copy, b ∈ scope) :
    used bytes (copy ++ scope) = used bytes scope ∧
    saved bytes (copy ++ scope) = full bytes copy + saved bytes scope := by
  induction copy with
  | nil => simp [full]
  | cons b rest ih =>
    obtain ⟨u, s⟩ := ih (by intro x hx; exact included x (by simp [hx]))
    have seen : b ∈ rest ++ scope := List.mem_append_right _ (included b (by simp))
    simp only [List.cons_append, used, saved, ite_eq_left seen, u, s, Nat.zero_add]
    simp [full, Nat.add_assoc]

/-- Replacing one occurrence with new bytes costs the full new size when
another copy keeps the old payload. The old bytes stop being redundant. -/
theorem diverge (old new : Body) (rest : List Body)
    (kept : old ∈ rest) (fresh : new ∉ rest) :
    used bytes (new :: rest) = bytes new + used bytes (old :: rest) ∧
    saved bytes (old :: rest) = bytes old + saved bytes (new :: rest) := by
  simp [used, saved, kept, fresh]

/-- When the last copy of a body is edited to match another file, it drops
out of used and the replacement is wholly redundant. -/
theorem converge (old new : Body) (rest : List Body)
    (last : old ∉ rest) (known : new ∈ rest) :
    used bytes (old :: rest) = bytes old + used bytes (new :: rest) ∧
    saved bytes (new :: rest) = bytes new + saved bytes (old :: rest) := by
  simp [used, saved, last, known]

end HubFormal.GroveStorage
