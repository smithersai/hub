/- Model the HTTP batch gate, before the service performs any other checks.
   Modes here have already been classified as integers. Paths, mount
   resolution and effects after admission are outside this projection. -/
namespace HubFormal.HttpChanges

def admitMode (n : Int) : Option Nat :=
  if 0 ≤ n ∧ n < 2^32 then some n.toNat else none

theorem admitted_mode_fits (n : Int) (m : Nat) (h : admitMode n = some m) :
    (m : Int) = n ∧ m % 2^32 = m := by
  unfold admitMode at h
  split at h
  · simp only [Option.some.injEq] at h
    constructor
    · omega
    · apply Nat.mod_eq_of_lt
      omega
  · contradiction

/-- Each flag records one element's validation result. A failed batch
    preserves both the head (or generation) and the stored data. -/
def applyBatch {α : Type} (old : Nat × α) (next : α) (checks : List Bool) : Nat × α :=
  if checks.all id then (old.1 + 1, next) else old

theorem bad_element_preserves_state {α : Type} (old : Nat × α) (next : α)
    (before after : List Bool) :
    applyBatch old next (before ++ false :: after) = old := by
  simp [applyBatch, List.all_append]

theorem accepted_batch_advances_once {α : Type} (old : Nat × α) (next : α)
    (checks : List Bool) (valid : ∀ x ∈ checks, x = true) :
    applyBatch old next checks = (old.1 + 1, next) := by
  have h : checks.all id = true := List.all_eq_true.mpr valid
  simp [applyBatch, h]

/-- A batch trace advances once per accepted batch. Its final payload is the
    last accepted value, or the original value if all batches were rejected. -/
theorem batch_trace_result {α : Type} (old : Nat × α) (batches : List (α × List Bool)) :
    batches.foldl (fun state b => applyBatch state b.1 b.2) old =
      let accepted := batches.filter (fun b => b.2.all id)
      (old.1 + accepted.length, accepted.foldl (fun _ b => b.1) old.2) := by
  induction batches generalizing old with
  | nil => simp
  | cons b rest ih =>
    rw [List.foldl_cons, ih]
    cases h : b.2.all id <;>
      simp [h, applyBatch, Nat.add_assoc, Nat.add_comm]

end HubFormal.HttpChanges
