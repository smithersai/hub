/-
  HubFormal.Fs — reference model of `HubFs` (`src/Fs.vibe`): one account and all its projects.

  Objects are content-addressed, so what an object links to (`links`), its kind and its size
  never change. A link says what kind it needs, or that it needs nothing: a submodule names a
  commit that is never stored here.

  An object is stored once per account and held by each project that uploaded it (`row.in`). A
  project also keeps commit rows (`closed`), each a promise that all its commit needs is here.

  A push is two steps, as in the code. `verify` walks the stored objects outside any
  transaction, trusting commit rows and skipping what an older tree already links to, and
  remembers the project's epoch. `push` commits only if that epoch still holds, and writes the
  commit rows. `Checked` is that walk; F11 proves that passing it is enough.

  `sweep` takes one object from one project, with every commit row nothing saved reaches, and
  raises the epoch. `purge` drops a trash entry. Any steps of any projects may come between.

  A branch also names its base commit. That is no root, here or in the code: it is always in the
  history of the branch's head, so F10 covers it. The tests check that it is, after every request.

  Not modeled: clocks (a sweep here has no grace period, which only makes it harsher), packs and
  parts, what a clone or fetch sends, shallow imports, roles, and the correctness of the SQL
  transaction itself.
-/

namespace HubFormal.Fs

abbrev Oid := Nat
abbrev Name := String
abbrev Proj := Nat

inductive Kind where
  | commit | tree | blob
  deriving DecidableEq

structure Link where
  oid : Oid
  /-- `none` for a submodule. -/
  needs : Option Kind

/-- The fixed content of every object that could exist. -/
structure World where
  links : Oid → List Link
  kind : Oid → Kind
  size : Oid → Nat

/-- `a` cannot be served without `b`, as a `k`. -/
def Needs (w : World) (a b : Oid) (k : Kind) : Prop := ⟨b, some k⟩ ∈ w.links a

inductive Reach (w : World) : Oid → Oid → Prop where
  | self (a : Oid) : Reach w a a
  | step {a b c : Oid} {k : Kind} : Needs w a b k → Reach w b c → Reach w a c

theorem Reach.trans {w : World} {a b c : Oid} (hab : Reach w a b) (hbc : Reach w b c) : Reach w a c := by
  induction hab with
  | self => exact hbc
  | step hmem _ ih => exact .step hmem (ih hbc)

/-- The cached-base path in HubFs.push. A fast-forward retains the old base
    in its history. If the parent branch still exists, its tip must equal
    that cached base for reuse, so every common ancestor is below it.
    This does not assume a linear push implies an unchanged parent. -/
theorem cached_base_after_forward {w : World} {prev tip cached : Oid} {parent : Option Oid}
    (forward : Reach w tip prev) (known : Reach w prev cached)
    (reuse : parent = none ∨ parent = some cached) :
    Reach w tip cached ∧
      ∀ p, parent = some p → Reach w p cached ∧
        ∀ c, Reach w tip c → Reach w p c → Reach w cached c := by
  refine ⟨forward.trans known, ?_⟩
  intro p live
  rcases reuse with gone | same
  · rw [gone] at live
    cases live
  · have eq : p = cached := Option.some.inj (live.symm.trans same)
    subst p
    exact ⟨.self _, fun _ _ h => h⟩

/-- The cursor splits a fixed, ordered scan after the last returned row.
    The byte or row limit may choose any positive prefix size. With stable
    visibility, the page and the remaining visible rows reconstruct the
    result, and an empty page cannot have a continuation. -/
theorem visible_page_progress {α : Type} (rows : List α) (visible : α → Bool)
    (n : Nat) (positive : 0 < n) :
    let xs := rows.filter visible
    xs.take n ++ xs.drop n = xs ∧ (xs.drop n ≠ [] → xs.take n ≠ []) := by
  dsimp
  refine ⟨List.take_append_drop _ _, ?_⟩
  cases rows.filter visible with
  | nil => simp
  | cons a rest =>
    cases n with
    | zero => exact False.elim (Nat.lt_irrefl 0 positive)
    | succ k => simp

/-- The base metadata of a restored head is either absent or still names
    a distinct branch and an ancestor of that saved head. -/
def restoredBase (dest : Name) (base : Option (Name × Oid)) : Option (Name × Oid) :=
  base.filter (fun pair => pair.1 != dest)

theorem restored_base_valid {w : World} {head : Oid} {base : Option (Name × Oid)}
    (dest : Name) (known : ∀ pair, base = some pair → Reach w head pair.2)
    (pair : Name × Oid) (kept : restoredBase dest base = some pair) :
    pair.1 ≠ dest ∧ Reach w head pair.2 := by
  simp [restoredBase, Option.filter_eq_some_iff] at kept
  exact ⟨kept.2, known pair kept.1⟩

structure State where
  stored : List Oid
  usage : Nat
  held : Proj → List Oid
  closed : Proj → List Oid
  branches : Proj → Name → Option Oid
  trash : Proj → List Oid
  epoch : Proj → Nat
  tickets : List (Proj × Oid × Nat)

def empty : State := ⟨[], 0, fun _ => [], fun _ => [], fun _ _ => none, fun _ => [], fun _ => 0, []⟩

/-- Change one project's part of the state. -/
def set {α : Type} (f : Proj → α) (p : Proj) (v : α) : Proj → α := fun q => if q = p then v else f q

@[simp] theorem set_same {α : Type} (f : Proj → α) (p : Proj) (v : α) : set f p v p = v := by simp [set]
theorem set_other {α : Type} (f : Proj → α) {p q : Proj} (v : α) (h : q ≠ p) : set f p v q = f q := by simp [set, h]

/-- The project holds all that `h` needs, each as the kind it is used as: it can be served in full. -/
def Complete (w : World) (st : State) (p : Proj) (h : Oid) : Prop :=
  ∀ o, Reach w h o → o ∈ st.held p ∧ ∀ b k, Needs w o b k → w.kind b = k

/-- The walk a push makes before its transaction. -/
inductive Checked (w : World) (st : State) (p : Proj) : Oid → Prop where
  /-- A commit row is trusted. -/
  | row {o : Oid} : o ∈ st.closed p → Checked w st p o
  /-- An entry that an older, checked tree also has is skipped, unless it is a submodule there. -/
  | carried {old o : Oid} {k : Kind} : Checked w st p old → Needs w old o k → Checked w st p o
  /-- Anything else is looked up in the project, and so is every link in it. -/
  | walked {o : Oid} : o ∈ st.held p → (∀ b k, Needs w o b k → w.kind b = k) →
      (∀ b k, Needs w o b k → Checked w st p b) → Checked w st p o

/-- A head that the Hub promised to keep. -/
def Root (st : State) (p : Proj) (h : Oid) : Prop := (∃ n, st.branches p n = some h) ∨ h ∈ st.trash p

/-- A person can still get this commit back. -/
def Recoverable (w : World) (st : State) (p : Proj) (c : Oid) : Prop := ∃ r, Root st p r ∧ Reach w r c

def setBranch (st : State) (p : Proj) (n : Name) (v : Option Oid) : Proj → Name → Option Oid :=
  set st.branches p (fun m => if m = n then v else st.branches p m)

/-- Add the project to an object's row, inserting the row and charging for it if there is none. -/
def upload (w : World) (st : State) (p : Proj) (o : Oid) : State :=
  if o ∈ st.held p then st
  else if o ∈ st.stored then { st with held := set st.held p (o :: st.held p) }
  else { st with stored := o :: st.stored, usage := st.usage + w.size o, held := set st.held p (o :: st.held p) }

/-- Move a branch by compare-and-swap and write commit rows. A head that would lose commits goes to trash. -/
def push (st : State) (p : Proj) (n : Name) (expected : Option Oid) (h : Oid) (rows : List Oid) (forward : Bool) : Option State :=
  if (h, st.epoch p) ∈ (st.tickets.filterMap fun t => if t.1 = p then some t.2 else none) ∧ st.branches p n = expected then
    some { st with
      branches := setBranch st p n (some h)
      closed := set st.closed p (h :: rows ++ st.closed p)
      trash := set st.trash p (if forward then st.trash p else expected.toList ++ st.trash p) }
  else none

/-- From another branch, or from any commit that has a row. -/
def createFrom (st : State) (p : Proj) (n : Name) (h : Oid) : Option State :=
  if st.branches p n = none ∧ h ∈ st.closed p then some { st with branches := setBranch st p n (some h) } else none

def delete (st : State) (p : Proj) (n : Name) (expected : Oid) : Option State :=
  if st.branches p n = some expected then
    some { st with branches := setBranch st p n none, trash := set st.trash p (expected :: st.trash p) }
  else none

def restore (st : State) (p : Proj) (n : Name) (h : Oid) : Option State :=
  if st.branches p n = none ∧ h ∈ st.trash p then
    some { st with branches := setBranch st p n (some h), trash := set st.trash p ((st.trash p).erase h) }
  else none

def purge (st : State) (p : Proj) (h : Oid) : State :=
  { st with trash := set st.trash p ((st.trash p).erase h) }

/-- `keep` are the commit rows left, and `last` says that no other project holds the object. -/
def sweep (w : World) (st : State) (p : Proj) (o : Oid) (keep : List Oid) (last : Bool) : State :=
  { st with
    held := set st.held p ((st.held p).erase o)
    closed := set st.closed p keep
    epoch := set st.epoch p (st.epoch p + 1)
    stored := if last then st.stored.erase o else st.stored
    usage := if last then st.usage - w.size o else st.usage }

/-- One transaction of project `p`, or one verification. -/
inductive Step (w : World) (p : Proj) : State → State → Prop where
  | upload (st : State) (o : Oid) : Step w p st (upload w st p o)
  | verify (st : State) (h : Oid) : Checked w st p h →
      Step w p st { st with tickets := (p, h, st.epoch p) :: st.tickets }
  | push (st st' : State) (n : Name) (e : Option Oid) (h : Oid) (rows : List Oid) (forward : Bool) :
      (∀ r, r ∈ rows → (p, r, st.epoch p) ∈ st.tickets) →
      (forward = true → ∀ old, e = some old → Reach w h old) →
      push st p n e h rows forward = some st' → Step w p st st'
  | create (st st' : State) (n : Name) (h : Oid) : createFrom st p n h = some st' → Step w p st st'
  | delete (st st' : State) (n : Name) (h : Oid) : delete st p n h = some st' → Step w p st st'
  | restore (st st' : State) (n : Name) (h : Oid) : restore st p n h = some st' → Step w p st st'
  | sweep (st : State) (o : Oid) (keep : List Oid) (last : Bool) :
      o ∈ st.held p → (∀ r, Root st p r → ¬ Reach w r o) →
      (∀ c, c ∈ keep → c ∈ st.closed p ∧ Recoverable w st p c) →
      (last = true ↔ ∀ q, q ≠ p → o ∉ st.held q) →
      Step w p st (sweep w st p o keep last)

/-- Everything that can happen in any project, including giving up recovery. -/
inductive Run (w : World) : State → State → Prop where
  | done (st : State) : Run w st st
  | step {a b c : State} (p : Proj) : Run w a b → Step w p b c → Run w a c
  | purge {a b : State} (p : Proj) (h : Oid) : Run w a b → Run w a (purge b p h)

/-- The same, without purging or expiry in project `p`. -/
inductive Kept (w : World) (p : Proj) : State → State → Prop where
  | done (st : State) : Kept w p st st
  | step {a b c : State} (q : Proj) : Kept w p a b → Step w q b c → Kept w p a c
  | purge {a b : State} (q : Proj) (h : Oid) : q ≠ p → Kept w p a b → Kept w p a (purge b q h)

def charge (w : World) (st : State) : Nat := (st.stored.map w.size).sum

structure Inv (w : World) (st : State) : Prop where
  rows : ∀ p c, c ∈ st.closed p → Complete w st p c
  roots : ∀ p r, Root st p r → Complete w st p r
  tickets : ∀ p h e, (p, h, e) ∈ st.tickets → e ≤ st.epoch p ∧ (e = st.epoch p → Complete w st p h)
  once : st.stored.Nodup
  heldOnce : ∀ p, (st.held p).Nodup
  shared : ∀ o, o ∈ st.stored ↔ ∃ p, o ∈ st.held p
  usage : st.usage = charge w st

theorem Complete.down {w : World} {st : State} {p : Proj} {a b : Oid} (h : Complete w st p a) (hr : Reach w a b) :
    Complete w st p b := fun o ho => h o (hr.trans ho)

theorem Complete.mono {w : World} {st st' : State} {p : Proj} {h : Oid}
    (hsub : ∀ o, o ∈ st.held p → o ∈ st'.held p) (hc : Complete w st p h) : Complete w st' p h :=
  fun o ho => ⟨hsub o (hc o ho).1, (hc o ho).2⟩

/-- F11. The check is enough: whatever passes it can be served in full, if the commit rows it
trusts can. So a file taken for a submodule, or a folder for a file, cannot pass. -/
theorem check_is_complete {w : World} {st : State} {p : Proj} {h : Oid}
    (rows : ∀ c, c ∈ st.closed p → Complete w st p c) (hc : Checked w st p h) : Complete w st p h := by
  induction hc with
  | row hr => exact rows _ hr
  | carried _ hn ih => exact ih.down (.step hn (.self _))
  | walked hheld hkind _ ih =>
    intro x hx
    cases hx with
    | self => exact ⟨hheld, hkind⟩
    | step hn hr => exact ih _ _ hn x hr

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

private theorem root_set {st st' : State} {p q : Proj} {n : Name} {v : Option Oid} {r : Oid}
    (hb : st'.branches = setBranch st p n v) (h : Root st' q r) :
    (q = p ∧ v = some r) ∨ (∃ m, st.branches q m = some r) ∨ r ∈ st'.trash q := by
  cases h with
  | inr h => exact .inr (.inr h)
  | inl h =>
    obtain ⟨m, hm⟩ := h
    rw [hb] at hm
    by_cases hq : q = p
    · subst hq
      simp only [setBranch, set_same] at hm
      split at hm
      · exact .inl ⟨rfl, hm⟩
      · exact .inr (.inl ⟨m, hm⟩)
    · rw [setBranch, set_other _ _ hq] at hm
      exact .inr (.inl ⟨m, hm⟩)

private theorem ticket_mem {st : State} {p : Proj} {t : Oid × Nat}
    (h : t ∈ (st.tickets.filterMap fun t => if t.1 = p then some t.2 else none)) : (p, t.1, t.2) ∈ st.tickets := by
  obtain ⟨⟨q, o, e⟩, hm, ht⟩ := List.mem_filterMap.mp h
  simp only at ht
  split at ht
  · rename_i hq
    injection ht with ht
    subst ht; subst hq
    exact hm
  · simp at ht

/-- An invariant about heads survives any step that leaves objects, rows, epochs and tickets alone. -/
private theorem inv_heads {w : World} {a b : State} (hi : Inv w a) (hs : b.stored = a.stored) (hu : b.usage = a.usage)
    (hh : b.held = a.held) (he : b.epoch = a.epoch) (ht : b.tickets = a.tickets)
    (hc : ∀ p c, c ∈ b.closed p → Complete w a p c) (hr : ∀ p r, Root b p r → Complete w a p r) : Inv w b := by
  have same : ∀ {p h}, Complete w a p h → Complete w b p h := fun h => h.mono (fun o ho => by rw [hh]; exact ho)
  refine ⟨fun p c h => same (hc p c h), fun p r h => same (hr p r h), ?_, hs ▸ hi.once, hh ▸ hi.heldOnce, ?_, ?_⟩
  · intro p h e hm
    rw [ht] at hm
    rw [he]
    exact ⟨(hi.tickets p h e hm).1, fun h' => same ((hi.tickets p h e hm).2 h')⟩
  · rw [hs, hh]; exact hi.shared
  · rw [hu, charge, hs]; exact hi.usage

theorem inv_step {w : World} {p : Proj} {a b : State} (hi : Inv w a) (hs : Step w p a b) : Inv w b := by
  cases hs with
  | upload o =>
    unfold upload
    split
    · exact hi
    · rename_i hnew
      have hsub : ∀ q x, x ∈ a.held q → x ∈ set a.held p (o :: a.held p) q := by
        intro q x hx
        by_cases hq : q = p
        · subst hq; simp [hx]
        · rw [set_other _ _ hq]; exact hx
      have honce : ∀ q, (set a.held p (o :: a.held p) q).Nodup := by
        intro q
        by_cases hq : q = p
        · subst hq; rw [set_same]; exact List.nodup_cons.mpr ⟨hnew, hi.heldOnce q⟩
        · rw [set_other _ _ hq]; exact hi.heldOnce q
      have hback : ∀ q x, x ∈ set a.held p (o :: a.held p) q → x = o ∨ x ∈ a.held q := by
        intro q x hx
        by_cases hq : q = p
        · subst hq; rw [set_same] at hx; exact List.mem_cons.mp hx
        · rw [set_other _ _ hq] at hx; exact .inr hx
      split
      · rename_i hin
        refine ⟨fun q c h => (hi.rows q c h).mono (hsub q), fun q r h => (hi.roots q r h).mono (hsub q), ?_, hi.once, honce, ?_, hi.usage⟩
        · intro q h e ht
          exact ⟨(hi.tickets q h e ht).1, fun he => ((hi.tickets q h e ht).2 he).mono (hsub q)⟩
        · intro x
          refine ⟨fun hx => ?_, fun ⟨q, hq⟩ => ?_⟩
          · obtain ⟨q, hq⟩ := (hi.shared x).mp hx
            exact ⟨q, hsub q x hq⟩
          · rcases hback q x hq with rfl | hx
            · exact hin
            · exact (hi.shared x).mpr ⟨q, hx⟩
      · rename_i hout
        refine ⟨fun q c h => (hi.rows q c h).mono (hsub q), fun q r h => (hi.roots q r h).mono (hsub q), ?_, List.nodup_cons.mpr ⟨hout, hi.once⟩, honce, ?_, ?_⟩
        · intro q h e ht
          exact ⟨(hi.tickets q h e ht).1, fun he => ((hi.tickets q h e ht).2 he).mono (hsub q)⟩
        · intro x
          refine ⟨fun hx => ?_, fun ⟨q, hq⟩ => ?_⟩
          · rcases List.mem_cons.mp hx with rfl | hx
            · exact ⟨p, by simp⟩
            · obtain ⟨q, hq⟩ := (hi.shared x).mp hx
              exact ⟨q, hsub q x hq⟩
          · rcases hback q x hq with rfl | hx
            · exact List.mem_cons_self
            · exact List.mem_cons_of_mem _ ((hi.shared x).mpr ⟨q, hx⟩)
        · have := hi.usage
          simp only [charge, List.map_cons, List.sum_cons] at *
          omega
  | verify h hc =>
    have hfull := check_is_complete (hi.rows p) hc
    refine ⟨hi.rows, hi.roots, ?_, hi.once, hi.heldOnce, hi.shared, hi.usage⟩
    intro q h' e ht
    cases ht with
    | head => exact ⟨Nat.le_refl _, fun _ => hfull⟩
    | tail _ ht => exact hi.tickets q h' e ht
  | push _ n e h rows forward hrows _ hp =>
    unfold push at hp
    split at hp
    · rename_i hc
      injection hp with hp
      subst hp
      have hh : Complete w a p h := (hi.tickets p h _ (ticket_mem hc.1)).2 rfl
      refine inv_heads hi rfl rfl rfl rfl rfl ?_ ?_
      · intro q c hq
        by_cases hqp : q = p
        · subst hqp
          simp only [set_same, List.cons_append, List.mem_cons, List.mem_append] at hq
          rcases hq with rfl | hq | hq
          · exact hh
          · exact (hi.tickets q c _ (hrows c hq)).2 rfl
          · exact hi.rows q c hq
        · simp only [set_other _ _ hqp] at hq
          exact hi.rows q c hq
      · intro q r hr
        rcases root_set rfl hr with ⟨rfl, hv⟩ | hb | ht
        · injection hv with hv
          subst hv
          exact hh
        · exact hi.roots q r (.inl hb)
        · by_cases hqp : q = p
          · subst hqp
            simp only [set_same] at ht
            split at ht
            · exact hi.roots q r (.inr ht)
            · rcases List.mem_append.mp ht with ht | ht
              · exact hi.roots q r (.inl ⟨n, hc.2.trans (by simpa using ht)⟩)
              · exact hi.roots q r (.inr ht)
          · simp only [set_other _ _ hqp] at ht
            exact hi.roots q r (.inr ht)
    · simp at hp
  | create _ n h hp =>
    unfold createFrom at hp
    split at hp
    · rename_i hc
      injection hp with hp
      subst hp
      refine inv_heads hi rfl rfl rfl rfl rfl hi.rows ?_
      intro q r hr
      rcases root_set rfl hr with ⟨rfl, hv⟩ | hb | ht
      · injection hv with hv
        subst hv
        exact hi.rows q h hc.2
      · exact hi.roots q r (.inl hb)
      · exact hi.roots q r (.inr ht)
    · simp at hp
  | delete _ n h hp =>
    unfold delete at hp
    split at hp
    · rename_i hb
      injection hp with hp
      subst hp
      refine inv_heads hi rfl rfl rfl rfl rfl hi.rows ?_
      intro q r hr
      rcases root_set rfl hr with ⟨_, hv⟩ | hb' | ht
      · simp at hv
      · exact hi.roots q r (.inl hb')
      · by_cases hqp : q = p
        · subst hqp
          simp only [set_same, List.mem_cons] at ht
          rcases ht with rfl | ht
          · exact hi.roots q r (.inl ⟨n, hb⟩)
          · exact hi.roots q r (.inr ht)
        · simp only [set_other _ _ hqp] at ht
          exact hi.roots q r (.inr ht)
    · simp at hp
  | restore _ n h hp =>
    unfold restore at hp
    split at hp
    · rename_i hc
      injection hp with hp
      subst hp
      refine inv_heads hi rfl rfl rfl rfl rfl hi.rows ?_
      intro q r hr
      rcases root_set rfl hr with ⟨rfl, hv⟩ | hb | ht
      · injection hv with hv
        subst hv
        exact hi.roots q h (.inr hc.2)
      · exact hi.roots q r (.inl hb)
      · by_cases hqp : q = p
        · subst hqp
          simp only [set_same] at ht
          exact hi.roots q r (.inr (List.mem_of_mem_erase ht))
        · simp only [set_other _ _ hqp] at ht
          exact hi.roots q r (.inr ht)
    · simp at hp
  | sweep o keep last hmem hfree hkeep hlast =>
    -- Everything complete that does not need `o`, or belongs to another project, stays complete.
    have stay : ∀ q h, Complete w a q h → (q = p → ¬ Reach w h o) → Complete w (sweep w a p o keep last) q h := by
      intro q h hc hno x hx
      refine ⟨?_, (hc x hx).2⟩
      by_cases hqp : q = p
      · subst hqp
        simp only [sweep, set_same]
        exact (List.mem_erase_of_ne (show x ≠ o from fun hxo => hno rfl (hxo ▸ hx))).mpr (hc x hx).1
      · simp only [sweep, set_other _ _ hqp]
        exact (hc x hx).1
    have hin : o ∈ a.stored := (hi.shared o).mpr ⟨p, hmem⟩
    refine ⟨?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
    · intro q c hc
      by_cases hqp : q = p
      · subst hqp
        simp only [sweep, set_same] at hc
        obtain ⟨hrow, r, hroot, hreach⟩ := hkeep c hc
        exact stay q c (hi.rows q c hrow) (fun _ ho => hfree r hroot (hreach.trans ho))
      · simp only [sweep, set_other _ _ hqp] at hc
        exact stay q c (hi.rows q c hc) (fun h => absurd h hqp)
    · intro q r hr
      have hr' : Root a q r := hr
      exact stay q r (hi.roots q r hr') (fun hqp => hfree r (hqp ▸ hr'))
    · intro q h e ht
      have ht' : (q, h, e) ∈ a.tickets := ht
      have hle := (hi.tickets q h e ht').1
      by_cases hqp : q = p
      · subst hqp
        simp only [sweep, set_same]
        exact ⟨Nat.le_succ_of_le hle, fun he => absurd he (by omega)⟩
      · refine ⟨by simp only [sweep, set_other _ _ hqp]; exact hle, fun he => ?_⟩
        simp only [sweep, set_other _ _ hqp] at he
        exact stay q h ((hi.tickets q h e ht').2 he) (fun h => absurd h hqp)
    · simp only [sweep]
      split
      · exact hi.once.erase o
      · exact hi.once
    · intro q
      by_cases hqp : q = p
      · subst hqp; simp only [sweep, set_same]; exact (hi.heldOnce q).erase o
      · simp only [sweep, set_other _ _ hqp]; exact hi.heldOnce q
    · intro x
      have others : ∀ q, q ≠ p → (sweep w a p o keep last).held q = a.held q := fun q h => by simp only [sweep, set_other _ _ h]
      have mine : (sweep w a p o keep last).held p = (a.held p).erase o := by simp only [sweep, set_same]
      by_cases hx : x = o
      · subst hx
        have gone : x ∉ (a.held p).erase x := (hi.heldOnce p).not_mem_erase
        cases last with
        | true =>
          have none := hlast.mp rfl
          simp only [sweep, ite_true]
          refine ⟨fun h => absurd h hi.once.not_mem_erase, fun ⟨q, hq⟩ => ?_⟩
          by_cases hqp : q = p
          · subst hqp; rw [set_same] at hq; exact absurd hq gone
          · rw [set_other _ _ hqp] at hq; exact absurd hq (none q hqp)
        | false =>
          refine ⟨fun _ => ?_, fun _ => by simpa [sweep] using hin⟩
          exact Classical.byContradiction fun hno => by
            have : false = true := hlast.mpr fun q hqp hq => hno ⟨q, by rw [others q hqp]; exact hq⟩
            simp at this
      · have hstored : x ∈ (sweep w a p o keep last).stored ↔ x ∈ a.stored := by
          simp only [sweep]
          split
          · exact List.mem_erase_of_ne hx
          · exact Iff.rfl
        rw [hstored, hi.shared x]
        refine ⟨fun ⟨q, hq⟩ => ⟨q, ?_⟩, fun ⟨q, hq⟩ => ⟨q, ?_⟩⟩
        · by_cases hqp : q = p
          · subst hqp; rw [mine]; exact (List.mem_erase_of_ne hx).mpr hq
          · rw [others q hqp]; exact hq
        · by_cases hqp : q = p
          · subst hqp; rw [mine] at hq; exact List.mem_of_mem_erase hq
          · rw [others q hqp] at hq; exact hq
    · have hs := sum_erase w.size o a.stored hin
      have hu := hi.usage
      cases last <;> simp only [sweep, charge, ite_true, Bool.false_eq_true, ite_false] at * <;> omega

theorem inv_purge {w : World} {st : State} (p : Proj) (h : Oid) (hi : Inv w st) : Inv w (purge st p h) := by
  refine ⟨hi.rows, ?_, hi.tickets, hi.once, hi.heldOnce, hi.shared, hi.usage⟩
  intro q r hr
  cases hr with
  | inl hb => exact hi.roots q r (.inl hb)
  | inr ht =>
    by_cases hqp : q = p
    · subst hqp
      simp only [purge, set_same] at ht
      exact hi.roots q r (.inr (List.mem_of_mem_erase ht))
    · simp only [purge, set_other _ _ hqp] at ht
      exact hi.roots q r (.inr ht)

theorem inv_empty (w : World) : Inv w empty := by
  refine ⟨?_, ?_, ?_, List.nodup_nil, fun _ => List.nodup_nil, ?_, rfl⟩
  · intro p c h; simp [empty] at h
  · intro p r hr
    cases hr with
    | inl h => obtain ⟨_, h⟩ := h; simp [empty] at h
    | inr h => simp [empty] at h
  · intro p h e ht; simp [empty] at ht
  · intro o; simp [empty]

theorem inv_run {w : World} {a b : State} (hi : Inv w a) (hr : Run w a b) : Inv w b := by
  induction hr with
  | done => exact hi
  | step _ _ hs ih => exact inv_step ih hs
  | purge p h _ ih => exact inv_purge p h ih

/-- F1. Whatever happened in any project, in any order, every branch and trash entry can be served in full. -/
theorem saved_heads_are_complete {w : World} {st : State} (hr : Run w empty st) {p : Proj} {r : Oid} (h : Root st p r) :
    Complete w st p r := (inv_run (inv_empty w) hr).roots p r h

/-- F2. The charge is the size of each object that some project holds, once, whatever was retried or shared. -/
theorem usage_counts_each_object_once {w : World} {st : State} (hr : Run w empty st) :
    st.stored.Nodup ∧ (∀ o, o ∈ st.stored ↔ ∃ p, o ∈ st.held p) ∧ st.usage = (st.stored.map w.size).sum :=
  have hi := inv_run (inv_empty w) hr
  ⟨hi.once, hi.shared, hi.usage⟩

/-- F3. Uploading again after a lost reply changes nothing, the charge included. -/
theorem upload_idempotent (w : World) (st : State) (p : Proj) (o : Oid) :
    upload w (upload w st p o) p o = upload w st p o := by
  by_cases h : o ∈ st.held p <;> by_cases h' : o ∈ st.stored <;> simp [upload, h, h']

/-- F4. A push that expects an old head is refused. -/
theorem stale_push_rejected {st : State} {p : Proj} {n : Name} {e : Option Oid} (h : Oid) (rows : List Oid) (f : Bool)
    (hs : st.branches p n ≠ e) : push st p n e h rows f = none := by
  simp [push, hs]

/-- F5. Of two pushes from one head, the second is refused. -/
theorem second_push_from_same_head_rejected {st st' : State} {p : Proj} {n : Name} {e : Option Oid} {h k : Oid}
    {rows rows' : List Oid} {f g : Bool}
    (hp : push st p n e h rows f = some st') (hne : some h ≠ e) : push st' p n e k rows' g = none := by
  apply stale_push_rejected
  unfold push at hp
  split at hp
  · injection hp with hp
    subst hp
    simpa [setBranch] using hne
  · simp at hp

/-- F6. A verification made before a sweep of that project cannot move a branch. -/
theorem push_after_sweep_must_verify_again {w : World} {st : State} (hr : Run w empty st) (p : Proj) (o : Oid)
    (keep : List Oid) (last : Bool) (n : Name) (e : Option Oid) (h : Oid) (rows : List Oid) (f : Bool) :
    push (sweep w st p o keep last) p n e h rows f = none := by
  unfold push
  split
  · rename_i hc
    have hm : (p, h, _) ∈ st.tickets := ticket_mem hc.1
    have := ((inv_run (inv_empty w) hr).tickets p h _ hm).1
    simp only [sweep, set_same] at this
    omega
  · rfl

/-- F7. Creating a branch stores nothing and charges nothing. -/
theorem create_is_free {st st' : State} {p : Proj} {n : Name} {h : Oid} (hc : createFrom st p n h = some st') :
    st'.stored = st.stored ∧ st'.usage = st.usage := by
  unfold createFrom at hc
  split at hc
  · injection hc with hc
    subst hc
    exact ⟨rfl, rfl⟩
  · simp at hc

/-- F8. Deleting a branch and restoring it brings back the same head. -/
theorem restore_undoes_delete {st st' : State} {p : Proj} {n : Name} {h : Oid} (hd : delete st p n h = some st') :
    ∃ st'', restore st' p n h = some st'' ∧ st''.branches p n = some h := by
  unfold delete at hd
  split at hd
  · injection hd with hd
    subst hd
    simp [restore, setBranch]
  · simp at hd

/-- All that a person can see of project `q`. -/
def view (st : State) (q : Proj) : List Oid × List Oid × (Name → Option Oid) × List Oid × Nat :=
  (st.held q, st.closed q, st.branches q, st.trash q, st.epoch q)

/-- F14. Nothing done in one project changes another: not what it holds, saves, or may serve. -/
theorem step_stays_in_its_project {w : World} {p q : Proj} {a b : State} (hs : Step w p a b) (hq : q ≠ p) :
    view b q = view a q := by
  cases hs with
  | upload o => unfold upload; split <;> (try split) <;> simp [view, set_other _ _ hq]
  | verify => rfl
  | push _ n e h rows f _ _ hp =>
    unfold push at hp; split at hp
    · injection hp with hp; subst hp; simp [view, setBranch, set_other _ _ hq]
    · simp at hp
  | create _ n h hp =>
    unfold createFrom at hp; split at hp
    · injection hp with hp; subst hp; simp [view, setBranch, set_other _ _ hq]
    · simp at hp
  | delete _ n h hp =>
    unfold delete at hp; split at hp
    · injection hp with hp; subst hp; simp [view, setBranch, set_other _ _ hq]
    · simp at hp
  | restore _ n h hp =>
    unfold restore at hp; split at hp
    · injection hp with hp; subst hp; simp [view, setBranch, set_other _ _ hq]
    · simp at hp
  | sweep => simp [view, sweep, set_other _ _ hq]

theorem purge_stays_in_its_project {st : State} {p q : Proj} (h : Oid) (hq : q ≠ p) : view (purge st p h) q = view st q := by
  simp [view, purge, set_other _ _ hq]

private theorem recoverable_same {w : World} {a b : State} {p : Proj} {c : Oid} (hv : view b p = view a p)
    (h : Recoverable w a p c) : Recoverable w b p c := by
  obtain ⟨r, hroot, hreach⟩ := h
  simp only [view, Prod.mk.injEq] at hv
  exact ⟨r, by unfold Root; rw [hv.2.2.1, hv.2.2.2.1]; exact hroot, hreach⟩

private theorem recoverable_step {w : World} {a b : State} {p : Proj} {c : Oid} (hs : Step w p a b)
    (h : Recoverable w a p c) : Recoverable w b p c := by
  obtain ⟨r, hroot, hreach⟩ := h
  -- A move of branch `n` keeps every root except the one `n` had.
  have move : ∀ (st' : State) (n : Name) (v : Option Oid), st'.branches = setBranch a p n v →
      (∀ t, t ∈ a.trash p → Recoverable w st' p t) → (∀ old, a.branches p n = some old → Recoverable w st' p old) →
      Recoverable w st' p c := by
    intro st' n v hb ht hold
    have lift : Recoverable w st' p r → Recoverable w st' p c := fun ⟨q, hq, hqr⟩ => ⟨q, hq, hqr.trans hreach⟩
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
    · split <;> exact ⟨r, hroot, hreach⟩
  | verify => exact ⟨r, hroot, hreach⟩
  | sweep => exact ⟨r, hroot, hreach⟩
  | push _ n e h rows forward _ hf hp =>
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
  | create _ n h hp =>
    unfold createFrom at hp
    split at hp
    · rename_i hc
      injection hp with hp
      subst hp
      refine move _ n (some h) rfl (fun t ht => ⟨t, .inr ht, .self t⟩) ?_
      intro old hold
      rw [hc.1] at hold
      simp at hold
    · simp at hp
  | delete _ n h hp =>
    unfold delete at hp
    split at hp
    · rename_i hb
      injection hp with hp
      subst hp
      refine move _ n none rfl (fun t ht => ⟨t, .inr (by simp [ht]), .self t⟩) ?_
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
        · exact ⟨t, .inr (by simp only [set_same]; exact (List.mem_erase_of_ne hth).mpr ht), .self t⟩
      · intro old hold
        rw [hc.1] at hold
        simp at hold
    · simp at hp

/-- F9. Once a push succeeds, its commit stays recoverable through every later push, forced push,
delete, restore, update and sweep in any project, and a purge in any other. Only a purge or
expiry in its own project gives it up. -/
theorem acknowledged_commit_stays_recoverable {w : World} {st st' later : State} {p : Proj} {n : Name} {e : Option Oid}
    {h : Oid} {rows : List Oid} {f : Bool} (hp : push st p n e h rows f = some st') (hk : Kept w p st' later) :
    Recoverable w later p h := by
  have start : Recoverable w st' p h := by
    unfold push at hp
    split at hp
    · injection hp with hp
      subst hp
      exact ⟨h, .inl ⟨n, by simp [setBranch]⟩, .self h⟩
    · simp at hp
  induction hk with
  | done => exact start
  | step q _ hs ih =>
    by_cases hq : q = p
    · subst hq; exact recoverable_step hs ih
    · exact recoverable_same (step_stays_in_its_project hs (Ne.symm hq)) ih
  | purge q x hq _ ih => exact recoverable_same (purge_stays_in_its_project x (Ne.symm hq)) ih

/-- F10. Recoverable means every byte is there, not only the row. -/
theorem recoverable_commit_is_complete {w : World} {st : State} (hr : Run w empty st) {p : Proj} {c : Oid}
    (h : Recoverable w st p c) : Complete w st p c := by
  obtain ⟨r, hroot, hreach⟩ := h
  exact (saved_heads_are_complete hr hroot).down hreach

/-- F12. A commit row is never left without its objects, whatever pushes, deletes and purges ran
around a collection. So a branch made from any commit that has one can be served in full. -/
theorem commit_rows_are_complete {w : World} {st : State} (hr : Run w empty st) {p : Proj} {c : Oid}
    (h : c ∈ st.closed p) : Complete w st p c := (inv_run (inv_empty w) hr).rows p c h

/-- A tree `1` whose entry `0` is a submodule, and a tree `2` that uses the same ID as a file. -/
def submoduleWorld : World where
  links o := if o = 1 then [⟨0, none⟩] else if o = 2 then [⟨0, some .blob⟩] else []
  kind o := if o = 0 then .blob else .tree
  size _ := 1

/-- F13. The exception for submodules is needed. Here the old tree `1` passes the check, the new
tree `2` names the same ID, and nothing holds that ID: skipping it would accept a broken tree. -/
theorem carrying_a_submodule_would_be_wrong : ∃ st : State,
    Checked submoduleWorld st 0 1 ∧ (∃ l, l ∈ submoduleWorld.links 1 ∧ l.oid = 0) ∧
    2 ∈ st.held 0 ∧ Needs submoduleWorld 2 0 .blob ∧ ¬ Complete submoduleWorld st 0 2 := by
  refine ⟨{ empty with held := fun _ => [1, 2] }, ?_, ⟨⟨0, none⟩, by simp [submoduleWorld], rfl⟩, by simp, by simp [Needs, submoduleWorld], ?_⟩
  · exact .walked (by simp) (fun b k h => by simp [Needs, submoduleWorld] at h) (fun b k h => by simp [Needs, submoduleWorld] at h)
  · intro hc
    have hn : Needs submoduleWorld 2 0 .blob := by simp [Needs, submoduleWorld]
    have := (hc 0 (.step hn (.self 0))).1
    simp at this

/-- F15. A swept object is no longer the project's to serve, even if another project holds it. -/
theorem swept_object_is_not_served {w : World} {st : State} (hr : Run w empty st) (p : Proj) (o : Oid)
    (keep : List Oid) (last : Bool) : o ∉ (sweep w st p o keep last).held p := by
  simp only [sweep, set_same]
  exact ((inv_run (inv_empty w) hr).heldOnce p).not_mem_erase

/-- Corollary of F15 for a shared object. Under the last-holder condition of Step.sweep,
    removal from one project preserves the other holder, the stored bytes and their charge. -/
theorem sweeping_shared_object_preserves_storage {w : World} {st : State} {p q : Proj} {o : Oid}
    (hr : Run w empty st) (hq : q ≠ p) (hheld : o ∈ st.held q)
    (keep : List Oid) (last : Bool) (hlast : last = true ↔ ∀ r, r ≠ p → o ∉ st.held r) :
    o ∉ (sweep w st p o keep last).held p ∧
    o ∈ (sweep w st p o keep last).held q ∧
    o ∈ (sweep w st p o keep last).stored ∧
    (sweep w st p o keep last).usage = st.usage := by
  have hn : last ≠ true := fun h => hlast.mp h q hq hheld
  have hs := ((inv_run (inv_empty w) hr).shared o).mpr ⟨q, hheld⟩
  refine ⟨swept_object_is_not_served hr p o keep last, ?_, ?_, ?_⟩
  · simpa only [sweep, set_other _ _ hq] using hheld
  · simpa only [sweep, ite_eq_right hn] using hs
  · simp only [sweep, ite_eq_right hn]

/-- F16. After a purge, whatever only that entry kept can be swept at once: nothing saved stands in the way. -/
theorem purged_content_can_be_swept {w : World} {st : State} {p : Proj} {h o : Oid}
    (hm : o ∈ st.held p) (ho : ∀ r, Root (purge st p h) p r → ¬ Reach w r o) :
    ∃ keep last, Step w p (purge st p h) (sweep w (purge st p h) p o keep last) := by
  by_cases hq : ∀ q, q ≠ p → o ∉ (purge st p h).held q
  · exact ⟨[], true, .sweep _ o [] true hm ho (by simp) (by simpa using hq)⟩
  · exact ⟨[], false, .sweep _ o [] false hm ho (by simp) (by simpa using hq)⟩

end HubFormal.Fs
