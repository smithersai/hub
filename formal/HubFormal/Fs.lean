/-
  HubFormal.Fs — reference model of `HubFs` (`src/Fs.vibe`): one project of one account.

  Objects are content-addressed, so what an object points to (`children`) and its size never
  change. A push is two steps, as in the code: `verify` looks at the stored objects outside any
  transaction and remembers the epoch it saw, and `push` commits only if that epoch still holds.
  `sweep` removes one unreachable object and raises the epoch. Any steps may come between.

  Not modeled: clocks (a sweep here has no grace period, which only makes it harsher), packs,
  other projects sharing an object, roles, and the correctness of the SQL transaction itself.
-/

namespace HubFormal.Fs

abbrev Oid := Nat
abbrev Name := String

/-- The fixed content of every object that could exist. -/
structure World where
  children : Oid → List Oid
  size : Oid → Nat

inductive Reach (w : World) : Oid → Oid → Prop where
  | self (a : Oid) : Reach w a a
  | step {a b c : Oid} : b ∈ w.children a → Reach w b c → Reach w a c

theorem Reach.trans {w : World} {a b c : Oid} (hab : Reach w a b) (hbc : Reach w b c) : Reach w a c := by
  induction hab with
  | self => exact hbc
  | step hmem _ ih => exact .step hmem (ih hbc)

structure State where
  stored : List Oid
  usage : Nat
  branches : Name → Option Oid
  trash : List Oid
  tickets : List (Oid × Nat)
  epoch : Nat

def empty : State := ⟨[], 0, fun _ => none, [], [], 0⟩

/-- Everything `h` reaches is stored: the commit can be served in full. -/
def Complete (w : World) (st : State) (h : Oid) : Prop := ∀ o, Reach w h o → o ∈ st.stored

/-- A head that the Hub promised to keep. -/
def Root (st : State) (h : Oid) : Prop := (∃ n, st.branches n = some h) ∨ h ∈ st.trash

/-- A person can still get this commit back. -/
def Recoverable (w : World) (st : State) (c : Oid) : Prop := ∃ r, Root st r ∧ Reach w r c

def setBranch (st : State) (n : Name) (v : Option Oid) : Name → Option Oid :=
  fun m => if m = n then v else st.branches m

/-- Insert an object and charge for it in one transaction, or do nothing if its row exists. -/
def upload (w : World) (st : State) (o : Oid) : State :=
  if o ∈ st.stored then st else { st with stored := o :: st.stored, usage := st.usage + w.size o }

/-- Move a branch by compare-and-swap. A head that would lose commits goes to trash. -/
def push (st : State) (n : Name) (expected : Option Oid) (h : Oid) (forward : Bool) : Option State :=
  if (h, st.epoch) ∈ st.tickets ∧ st.branches n = expected then
    some { st with
      branches := setBranch st n (some h)
      trash := if forward then st.trash else expected.toList ++ st.trash }
  else none

def createFrom (st : State) (n source : Name) : Option State :=
  match st.branches n, st.branches source with
  | none, some h => some { st with branches := setBranch st n (some h) }
  | _, _ => none

def delete (st : State) (n : Name) (expected : Oid) : Option State :=
  if st.branches n = some expected then
    some { st with branches := setBranch st n none, trash := expected :: st.trash }
  else none

def restore (st : State) (n : Name) (h : Oid) : Option State :=
  if st.branches n = none ∧ h ∈ st.trash then
    some { st with branches := setBranch st n (some h), trash := st.trash.erase h }
  else none

def purge (st : State) (h : Oid) : State := { st with trash := st.trash.erase h }

def sweep (w : World) (st : State) (o : Oid) : State :=
  { st with stored := st.stored.erase o, usage := st.usage - w.size o, epoch := st.epoch + 1 }

inductive Step (w : World) : State → State → Prop where
  | upload (st : State) (o : Oid) : Step w st (upload w st o)
  | verify (st : State) (h : Oid) : Complete w st h →
      Step w st { st with tickets := (h, st.epoch) :: st.tickets }
  | push (st st' : State) (n : Name) (e : Option Oid) (h : Oid) (forward : Bool) :
      (forward = true → ∀ old, e = some old → Reach w h old) →
      push st n e h forward = some st' → Step w st st'
  | create (st st' : State) (n source : Name) : createFrom st n source = some st' → Step w st st'
  | delete (st st' : State) (n : Name) (h : Oid) : delete st n h = some st' → Step w st st'
  | restore (st st' : State) (n : Name) (h : Oid) : restore st n h = some st' → Step w st st'
  | sweep (st : State) (o : Oid) : o ∈ st.stored → (∀ r, Root st r → ¬ Reach w r o) →
      Step w st (sweep w st o)

/-- Everything that can happen, including giving up recovery. -/
inductive Run (w : World) : State → State → Prop where
  | done (st : State) : Run w st st
  | step {a b c : State} : Run w a b → Step w b c → Run w a c
  | purge {a b : State} (h : Oid) : Run w a b → Run w a (purge b h)

/-- The same without purging or expiry. -/
inductive Kept (w : World) : State → State → Prop where
  | done (st : State) : Kept w st st
  | step {a b c : State} : Kept w a b → Step w b c → Kept w a c

def charge (w : World) (st : State) : Nat := (st.stored.map w.size).sum

structure Inv (w : World) (st : State) : Prop where
  roots : ∀ r, Root st r → Complete w st r
  tickets : ∀ h e, (h, e) ∈ st.tickets → e ≤ st.epoch ∧ (e = st.epoch → Complete w st h)
  once : st.stored.Nodup
  usage : st.usage = charge w st

private theorem sum_erase (f : Oid → Nat) (o : Oid) :
    ∀ l : List Oid, o ∈ l → ((l.erase o).map f).sum + f o = (l.map f).sum
  | [], h => by simp at h
  | a :: l, h => by
    by_cases ha : a = o
    · subst ha; simp [Nat.add_comm]
    · have ho : o ∈ l := by
        cases h with
        | head => exact absurd rfl ha
        | tail _ h => exact h
      have ih := sum_erase f o l ho
      have hb : (a == o) = false := by simp [ha]
      simp only [List.erase_cons, hb, List.map_cons, List.sum_cons]
      simp only [Bool.false_eq_true, ite_false, List.map_cons, List.sum_cons]
      omega

private theorem root_set {st st' : State} {n : Name} {v : Option Oid} {r : Oid}
    (hb : st'.branches = setBranch st n v) (h : Root st' r) :
    v = some r ∨ (∃ m, st.branches m = some r) ∨ r ∈ st'.trash := by
  cases h with
  | inr h => exact .inr (.inr h)
  | inl h =>
    obtain ⟨m, hm⟩ := h
    rw [hb] at hm
    unfold setBranch at hm
    split at hm
    · exact .inl hm
    · exact .inr (.inl ⟨m, hm⟩)

theorem inv_step {w : World} {a b : State} (hi : Inv w a) (hs : Step w a b) : Inv w b := by
  cases hs with
  | upload o =>
    unfold upload
    split
    · exact hi
    · rename_i hnew
      refine ⟨?_, ?_, ?_, ?_⟩
      · intro r hr x hx
        exact List.mem_cons_of_mem _ (hi.roots r hr x hx)
      · intro h e ht
        exact ⟨(hi.tickets h e ht).1, fun he x hx => List.mem_cons_of_mem _ ((hi.tickets h e ht).2 he x hx)⟩
      · exact List.nodup_cons.mpr ⟨hnew, hi.once⟩
      · have := hi.usage
        simp only [charge, List.map_cons, List.sum_cons] at *
        omega
  | verify h hc =>
    refine ⟨hi.roots, ?_, hi.once, hi.usage⟩
    intro h' e ht
    cases ht with
    | head => exact ⟨Nat.le_refl _, fun _ => hc⟩
    | tail _ ht => exact hi.tickets h' e ht
  | push _ n e h forward _ hp =>
    unfold push at hp
    split at hp
    · rename_i hc
      injection hp with hp
      subst hp
      refine ⟨?_, hi.tickets, hi.once, hi.usage⟩
      intro r hr
      have old : ∀ o, e = some o → Complete w a o := fun o he => hi.roots o (.inl ⟨n, hc.2.trans he⟩)
      rcases root_set rfl hr with hv | hb | ht
      · injection hv with hv
        subst hv
        exact (hi.tickets h a.epoch hc.1).2 rfl
      · exact hi.roots r (.inl hb)
      · simp only at ht
        split at ht
        · exact hi.roots r (.inr ht)
        · rcases List.mem_append.mp ht with ht | ht
          · exact old r (by simpa using ht)
          · exact hi.roots r (.inr ht)
    · simp at hp
  | create _ n source hp =>
    unfold createFrom at hp
    split at hp
    · rename_i h _ hsrc
      injection hp with hp
      subst hp
      refine ⟨?_, hi.tickets, hi.once, hi.usage⟩
      intro r hr
      rcases root_set rfl hr with hv | hb | ht
      · injection hv with hv
        subst hv
        exact hi.roots h (.inl ⟨source, hsrc⟩)
      · exact hi.roots r (.inl hb)
      · exact hi.roots r (.inr ht)
    · simp at hp
  | delete _ n h hp =>
    unfold delete at hp
    split at hp
    · rename_i hb
      injection hp with hp
      subst hp
      refine ⟨?_, hi.tickets, hi.once, hi.usage⟩
      intro r hr
      rcases root_set rfl hr with hv | hb' | ht
      · simp at hv
      · exact hi.roots r (.inl hb')
      · cases ht with
        | head => exact hi.roots h (.inl ⟨n, hb⟩)
        | tail _ ht => exact hi.roots r (.inr ht)
    · simp at hp
  | restore _ n h hp =>
    unfold restore at hp
    split at hp
    · rename_i hc
      injection hp with hp
      subst hp
      refine ⟨?_, hi.tickets, hi.once, hi.usage⟩
      intro r hr
      rcases root_set rfl hr with hv | hb | ht
      · injection hv with hv
        subst hv
        exact hi.roots h (.inr hc.2)
      · exact hi.roots r (.inl hb)
      · exact hi.roots r (.inr (List.mem_of_mem_erase ht))
    · simp at hp
  | sweep o hmem hfree =>
    refine ⟨?_, ?_, hi.once.erase o, ?_⟩
    · intro r hr x hx
      have hr' : Root a r := hr
      have hne : x ≠ o := fun hxo => hfree r hr' (hxo ▸ hx)
      exact (List.mem_erase_of_ne hne).mpr (hi.roots r hr' x hx)
    · intro h e ht
      have := (hi.tickets h e ht).1
      exact ⟨Nat.le_succ_of_le this, fun he => absurd he (by simp only [sweep]; omega)⟩
    · have hs := sum_erase w.size o a.stored hmem
      have hu := hi.usage
      simp only [sweep, charge] at *
      omega

theorem inv_purge {w : World} {st : State} (h : Oid) (hi : Inv w st) : Inv w (purge st h) := by
  refine ⟨?_, hi.tickets, hi.once, hi.usage⟩
  intro r hr
  cases hr with
  | inl hb => exact hi.roots r (.inl hb)
  | inr ht => exact hi.roots r (.inr (List.mem_of_mem_erase ht))

theorem inv_empty (w : World) : Inv w empty := by
  refine ⟨?_, ?_, List.nodup_nil, rfl⟩
  · intro r hr
    cases hr with
    | inl h => obtain ⟨_, h⟩ := h; simp [empty] at h
    | inr h => simp [empty] at h
  · intro h e ht
    simp [empty] at ht

theorem inv_run {w : World} {a b : State} (hi : Inv w a) (hr : Run w a b) : Inv w b := by
  induction hr with
  | done => exact hi
  | step _ hs ih => exact inv_step ih hs
  | purge h _ ih => exact inv_purge h ih

/-- F1. Whatever happened, in any order, every branch and trash entry can be served in full. -/
theorem saved_heads_are_complete {w : World} {st : State} (hr : Run w empty st) {r : Oid} (h : Root st r) :
    Complete w st r := (inv_run (inv_empty w) hr).roots r h

/-- F2. The charge is the size of each stored object, once, whatever was retried or shared. -/
theorem usage_counts_each_object_once {w : World} {st : State} (hr : Run w empty st) :
    st.stored.Nodup ∧ st.usage = (st.stored.map w.size).sum :=
  ⟨(inv_run (inv_empty w) hr).once, (inv_run (inv_empty w) hr).usage⟩

/-- F3. Uploading again after a lost reply changes nothing, the charge included. -/
theorem upload_idempotent (w : World) (st : State) (o : Oid) : upload w (upload w st o) o = upload w st o := by
  by_cases h : o ∈ st.stored <;> simp [upload, h]

/-- F4. A push that expects an old head is refused. -/
theorem stale_push_rejected {st : State} {n : Name} {e : Option Oid} (h : Oid) (f : Bool)
    (hs : st.branches n ≠ e) : push st n e h f = none := by
  simp [push, hs]

/-- F5. Of two pushes from one head, the second is refused. -/
theorem second_push_from_same_head_rejected {st st' : State} {n : Name} {e : Option Oid} {h k : Oid} {f g : Bool}
    (hp : push st n e h f = some st') (hne : some h ≠ e) : push st' n e k g = none := by
  apply stale_push_rejected
  unfold push at hp
  split at hp
  · injection hp with hp
    subst hp
    simpa [setBranch] using hne
  · simp at hp

/-- F6. A verification made before a sweep cannot move a branch. -/
theorem push_after_sweep_must_verify_again {w : World} {st : State} (hr : Run w empty st) (o : Oid)
    (n : Name) (e : Option Oid) (h : Oid) (f : Bool) : push (sweep w st o) n e h f = none := by
  have : (h, st.epoch + 1) ∉ st.tickets := fun ht => by
    have := ((inv_run (inv_empty w) hr).tickets h _ ht).1
    omega
  simp [push, sweep, this]

/-- F7. Creating a branch stores nothing and charges nothing. -/
theorem create_is_free {st st' : State} {n source : Name} (h : createFrom st n source = some st') :
    st'.stored = st.stored ∧ st'.usage = st.usage := by
  unfold createFrom at h
  split at h
  · injection h with h
    subst h
    exact ⟨rfl, rfl⟩
  · simp at h

/-- F8. Deleting a branch and restoring it brings back the same head. -/
theorem restore_undoes_delete {st st' : State} {n : Name} {h : Oid} (hd : delete st n h = some st') :
    ∃ st'', restore st' n h = some st'' ∧ st''.branches n = some h := by
  unfold delete at hd
  split at hd
  · injection hd with hd
    subst hd
    simp [restore, setBranch]
  · simp at hd

private theorem recoverable_step {w : World} {a b : State} {c : Oid} (hs : Step w a b)
    (h : Recoverable w a c) : Recoverable w b c := by
  obtain ⟨r, hroot, hreach⟩ := h
  -- A move of branch `n` keeps every root except the one `n` had.
  have move : ∀ (st' : State) (n : Name) (v : Option Oid), st'.branches = setBranch a n v →
      (∀ t, t ∈ a.trash → Recoverable w st' t) → (∀ old, a.branches n = some old → Recoverable w st' old) →
      Recoverable w st' c := by
    intro st' n v hb ht hold
    have lift : Recoverable w st' r → Recoverable w st' c := fun ⟨q, hq, hqr⟩ => ⟨q, hq, hqr.trans hreach⟩
    cases hroot with
    | inr h => exact lift (ht r h)
    | inl h =>
      obtain ⟨m, hm⟩ := h
      by_cases hmn : m = n
      · subst hmn; exact lift (hold r hm)
      · exact lift ⟨r, .inl ⟨m, by rw [hb]; simp [setBranch, hmn, hm]⟩, .self r⟩
  cases hs with
  | upload o =>
    unfold upload
    split
    · exact ⟨r, hroot, hreach⟩
    · exact ⟨r, hroot, hreach⟩
  | verify => exact ⟨r, hroot, hreach⟩
  | sweep => exact ⟨r, hroot, hreach⟩
  | push _ n e h forward hf hp =>
    unfold push at hp
    split at hp
    · rename_i hc
      injection hp with hp
      subst hp
      refine move _ n (some h) rfl ?_ ?_
      · intro t ht
        refine ⟨t, .inr ?_, .self t⟩
        cases forward <;> simp [ht]
      · intro old hold
        have he : e = some old := hc.2.symm.trans hold
        cases hfw : forward with
        | true => exact ⟨h, .inl ⟨n, by simp [setBranch]⟩, hf hfw old he⟩
        | false => exact ⟨old, .inr (by simp [he]), .self old⟩
    · simp at hp
  | create _ n source hp =>
    unfold createFrom at hp
    split at hp
    · rename_i h hnone _
      injection hp with hp
      subst hp
      refine move _ n (some h) rfl (fun t ht => ⟨t, .inr ht, .self t⟩) ?_
      intro old hold
      rw [hnone] at hold
      simp at hold
    · simp at hp
  | delete _ n h hp =>
    unfold delete at hp
    split at hp
    · rename_i hb
      injection hp with hp
      subst hp
      refine move _ n none rfl (fun t ht => ⟨t, .inr (List.mem_cons_of_mem _ ht), .self t⟩) ?_
      intro old hold
      rw [hb] at hold
      injection hold with hold
      subst hold
      exact ⟨h, .inr (by simp), .self h⟩
    · simp at hp
  | restore _ n h hp =>
    unfold restore at hp
    split at hp
    · rename_i hc
      injection hp with hp
      subst hp
      refine move _ n (some h) rfl ?_ ?_
      · intro t ht
        by_cases hth : t = h
        · subst hth; exact ⟨t, .inl ⟨n, by simp [setBranch]⟩, .self t⟩
        · exact ⟨t, .inr ((List.mem_erase_of_ne hth).mpr ht), .self t⟩
      · intro old hold
        rw [hc.1] at hold
        simp at hold
    · simp at hp

/-- F9. Once a push succeeds, its commit stays recoverable through every later push, forced
push, delete, restore, update and sweep. Only purge or expiry gives it up. -/
theorem acknowledged_commit_stays_recoverable {w : World} {st st' later : State} {n : Name} {e : Option Oid}
    {h : Oid} {f : Bool} (hp : push st n e h f = some st') (hk : Kept w st' later) : Recoverable w later h := by
  have start : Recoverable w st' h := by
    unfold push at hp
    split at hp
    · injection hp with hp
      subst hp
      exact ⟨h, .inl ⟨n, by simp [setBranch]⟩, .self h⟩
    · simp at hp
  induction hk with
  | done => exact start
  | step _ hs ih => exact recoverable_step hs ih

/-- F10. Recoverable means every byte is there, not only the row. -/
theorem recoverable_commit_is_complete {w : World} {st : State} (hr : Run w empty st) {c : Oid}
    (h : Recoverable w st c) : Complete w st c := by
  obtain ⟨r, hroot, hreach⟩ := h
  exact fun o ho => saved_heads_are_complete hr hroot o (hreach.trans ho)

end HubFormal.Fs
