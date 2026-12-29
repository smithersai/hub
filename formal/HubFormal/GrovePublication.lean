/-!
The publication boundary of grove/cloud/log.ts. A successful conditional
replacement extends the index. The current length stands for the ETag, which
must never be reused. Each symbolic pack stands for an immutable verified
object. A lost reply can follow a successful delivery or precede a late one.

The log is stored newest first here. A reader reverses it for replay.
-/
namespace HubFormal.GrovePublication

structure Push where
  id : Nat
  pack : Nat
  deriving DecidableEq

structure Store where
  staged : List Nat := []
  log : List Push := []

inductive Event where
  | upload (pack : Nat)
  | deliver (observed : Nat) (push : Push)
  | drop

def step (s : Store) : Event → Store
  | .upload p => { s with staged := p :: s.staged }
  | .deliver seen p =>
    if seen = s.log.length ∧ p.pack ∈ s.staged ∧ p.id ∉ s.log.map Push.id
    then { s with log := p :: s.log } else s
  | .drop => s

def run (s : Store) (es : List Event) := es.foldl step s

def Safe (s : Store) : Prop :=
  (s.log.map Push.id).Nodup ∧ ∀ p ∈ s.log, p.pack ∈ s.staged

theorem preserves (s : Store) (e : Event) (h : Safe s) : Safe (step s e) := by
  obtain ⟨ids, durable⟩ := h
  cases e with
  | upload pack =>
    exact ⟨ids, fun p hp => List.mem_cons_of_mem _ (durable p hp)⟩
  | drop => exact ⟨ids, durable⟩
  | deliver seen p =>
    simp only [step]
    split
    · rename_i ok
      refine ⟨List.nodup_cons.mpr ⟨ok.2.2, ids⟩, ?_⟩
      intro q hq
      rcases List.mem_cons.mp hq with eq | rest
      · subst q
        exact ok.2.1
      · exact durable q rest
    · exact ⟨ids, durable⟩

/-- Over any history of retries, failed and delayed requests, each operation
appears at most once and every published pack has already been stored. -/
theorem every_history (es : List Event) : Safe (run {} es) := by
  suffices ∀ s, Safe s → Safe (run s es) from this {} (by simp [Safe])
  induction es with
  | nil => exact fun _ h => h
  | cons e es ih => exact fun s h => ih _ (preserves s e h)

/-- The replay sequence observed before a crash remains an exact prefix. -/
theorem replay_prefix (es : List Event) (s : Store) :
    ∃ tail, (run s es).log.reverse = s.log.reverse ++ tail := by
  induction es generalizing s with
  | nil => exact ⟨[], by simp [run]⟩
  | cons e es ih =>
    obtain ⟨rest, h⟩ := ih (step s e)
    change ∃ tail, (run (step s e) es).log.reverse = _
    rw [h]
    cases e with
    | drop | upload => exact ⟨rest, rfl⟩
    | deliver seen p =>
      simp only [step]
      split
      · exact ⟨p :: rest, by simp⟩
      · exact ⟨rest, rfl⟩

theorem replay_is_read_only (s : Store) (p : Push) (seen : Nat)
    (known : p.id ∈ s.log.map Push.id) : step s (.deliver seen p) = s := by
  simp [step, known]

theorem pack_first (s : Store) (p : Push) (seen : Nat) (absent : p.pack ∉ s.staged) :
    step s (.deliver seen p) = s := by simp [step, absent]

theorem monotone (es : List Event) (s : Store) : s.log.length ≤ (run s es).log.length := by
  obtain ⟨tail,h⟩ := replay_prefix es s
  have len := congrArg List.length h
  simp at len
  omega

/-- Two writes based on one snapshot cannot both replace it, even if the
second delivery is delayed through any number of other operations. -/
theorem stale_never_wins (s : Store) (p q : Push) (later : List Event)
    (stored : p.pack ∈ s.staged) (fresh : p.id ∉ s.log.map Push.id) :
    let after := run (step s (.deliver s.log.length p)) later
    step after (.deliver s.log.length q) = after := by
  have win : step s (.deliver s.log.length p) = {s with log := p :: s.log} := by
    simp [step, stored, fresh]
  rw [win]
  have longer := monotone later {s with log := p :: s.log}
  simp only [List.length_cons] at longer
  dsimp only
  simp only [step]
  split
  · rename_i bad
    exact False.elim ((Nat.ne_of_lt longer) bad.1)
  · rfl

/-- A staged pack stays invisible until publication. Successful progress is
possible, including when the first reply goes missing. -/
theorem lost_reply (p : Push) :
    (run {} [.upload p.pack, .deliver 0 p, .drop, .deliver 1 p]).log = [p] := by
  simp [run, step]

end HubFormal.GrovePublication
