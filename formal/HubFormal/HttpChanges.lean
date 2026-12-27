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

/-- A conditional overlay save at its atomic update point. Each validation flag
    stands for a completed check. Only the generation and overlay are modeled. -/
def checkpoint {α : Type} (expected : Nat) (state : Nat × α) (request : α × List Bool) :
    Nat × α :=
  if state.1 = expected then applyBatch state request.1 request.2 else state

theorem stale_checkpoints_preserve {α : Type} (expected : Nat) (state : Nat × α)
    (requests : List (α × List Bool)) (stale : state.1 ≠ expected) :
    requests.foldl (checkpoint expected) state = state := by
  induction requests with
  | nil => rfl
  | cons request rest ih =>
    have skipped : checkpoint expected state request = state := by
      simp [checkpoint, stale]
    rw [List.foldl_cons, skipped, ih]

/-- Among any number of requests for the same generation, only the first valid
    one in serialization order publishes an overlay. No valid request means no
    change, even if all the invalid requests are retried. -/
theorem first_valid_checkpoint_wins {α : Type} (generation : Nat) (original : α)
    (requests : List (α × List Bool)) :
    requests.foldl (checkpoint generation) (generation, original) =
      match requests.find? (fun request => request.2.all id) with
      | none => (generation, original)
      | some winner => (generation + 1, winner.1) := by
  induction requests with
  | nil => rfl
  | cons request rest ih =>
    cases valid : request.2.all id with
    | false =>
      have skipped : checkpoint generation (generation, original) request =
          (generation, original) := by simp [checkpoint, applyBatch, valid]
      rw [List.foldl_cons, skipped, ih]
      simp [valid]
    | true =>
      have saved : checkpoint generation (generation, original) request =
          (generation + 1, request.1) := by simp [checkpoint, applyBatch, valid]
      rw [List.foldl_cons, saved, stale_checkpoints_preserve generation _ rest (by simp)]
      simp [valid]

end HubFormal.HttpChanges
