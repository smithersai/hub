/-!
Model of the private edits in `zig/grove_overlay.zig`.

A table is a list of rows, as in `grove_edits`. Each query below has the same
condition as its SQL. Every theorem about `run` covers any finite sequence of
edits and discards, at any heads, on any branches.

The order of the list has no meaning. SQLite sorts what it exports.

Not modeled: the exact rules for a valid path, head or text (`accepts` stands
for any such rule), the patch text, and failures of SQLite itself.
`formal/GroveOverlayCases.lean` prints the table that the Zig test replays.
-/

namespace HubFormal.GroveOverlay

/-- One row of `grove_edits`. -/
structure Row where
  branch : String
  path : String
  base : String
  original : String
  body : String

abbrev Table := List Row

def Row.size (r : Row) : Nat := r.original.utf8ByteSize + r.body.utf8ByteSize

def weight (t : Table) : Nat := (t.map Row.size).sum

/-! ## Queries -/

/-- `WHERE branch=?` -/
def rowsOn (t : Table) (b : String) : Table :=
  t.filter fun r => decide (r.branch = b)

/-- `WHERE branch=? AND path=?` -/
def lookup (t : Table) (b p : String) : Option Row :=
  (rowsOn t b).find? fun r => decide (r.path = p)

/-- `WHERE branch=? AND path<>?` -/
def others (t : Table) (b p : String) : Table :=
  (rowsOn t b).filter fun r => decide (r.path ≠ p)

/-- `DELETE WHERE branch=? AND path=?` -/
def remove (t : Table) (b p : String) : Table :=
  t.filter fun r => decide (¬(r.branch = b ∧ r.path = p))

def dirty (t : Table) (b : String) : Bool := !(rowsOn t b).isEmpty

/-- `WHERE branch=? AND base<>?` -/
def stale (t : Table) (b h : String) : Bool :=
  (rowsOn t b).any fun r => decide (r.base ≠ h)

def exported (t : Table) (b : String) : Table :=
  (rowsOn t b).mergeSort fun r s => !decide (s.path < r.path)

/-! ## Actions -/

inductive Refusal where
  | invalid
  | stale
  | full

/-- `accepts` takes the branch, head, path, original and body. -/
structure Rules where
  accepts : String → String → String → String → String → Bool
  files : Nat
  bytes : Nat

inductive Action where
  | edit (branch head path original body : String)
  | discard (branch path : String)

def Action.branch : Action → String
  | .edit b _ _ _ _ => b
  | .discard b _ => b

/-- The row that an edit asks for. A conflict changes only the body. -/
def wanted (t : Table) (b h p o x : String) : Row :=
  match lookup t b p with
  | some old => { old with body := x }
  | none => ⟨b, p, h, o, x⟩

def full (rules : Rules) (t : Table) (b p : String) (r : Row) : Bool :=
  decide (rules.files ≤ (others t b p).length ∨
    rules.bytes < weight (others t b p) + r.size)

/-- The checks run in the order of the Zig function. The result holds the
table even when the edit is refused, so a write before a refusal would show. -/
def edit (rules : Rules) (t : Table) (b h p o x : String) : Option Refusal × Table :=
  if !rules.accepts b h p o x then (some .invalid, t)
  else if stale t b h then (some .stale, t)
  else if (wanted t b h p o x).original = x then (none, remove t b p)
  else if full rules t b p (wanted t b h p o x) then (some .full, t)
  else (none, wanted t b h p o x :: remove t b p)

def step (rules : Rules) (t : Table) : Action → Option Refusal × Table
  | .edit b h p o x => edit rules t b h p o x
  | .discard b p => (none, remove t b p)

def run (rules : Rules) : Table → List Action → Table
  | t, [] => t
  | t, a :: rest => run rules (step rules t a).2 rest

def readText (t : Table) (b h p : String) : Except Refusal (Option String) :=
  match lookup t b p with
  | none => .ok none
  | some r => if r.base = h then .ok (some r.body) else .error .stale

/-! ## Facts about the queries -/

theorem mem_rowsOn {t : Table} {b : String} {r : Row} :
    r ∈ rowsOn t b ↔ r ∈ t ∧ r.branch = b := by
  simp only [rowsOn, List.mem_filter, decide_eq_true_eq]

theorem mem_remove {t : Table} {b p : String} {r : Row} :
    r ∈ remove t b p ↔ r ∈ t ∧ ¬(r.branch = b ∧ r.path = p) := by
  simp only [remove, List.mem_filter, decide_eq_true_eq]

/-- An export holds every edit on its branch and nothing else, stale or not. -/
theorem mem_exported {t : Table} {b : String} {r : Row} :
    r ∈ exported t b ↔ r ∈ t ∧ r.branch = b := by
  unfold exported
  rw [List.mem_mergeSort]
  exact mem_rowsOn

theorem fresh_iff {t : Table} {b h : String} :
    stale t b h = false ↔ ∀ r ∈ t, r.branch = b → r.base = h := by
  unfold stale
  rw [List.any_eq_false]
  constructor
  · intro fresh r m on
    exact Decidable.byContradiction fun e =>
      fresh r (mem_rowsOn.mpr ⟨m, on⟩) (decide_eq_true e)
  · intro fresh r m e
    have e : r.base ≠ h := by simpa using e
    exact e (fresh r (mem_rowsOn.mp m).1 (mem_rowsOn.mp m).2)

theorem rowsOn_twice (t : Table) (b : String) : rowsOn (rowsOn t b) b = rowsOn t b := by
  unfold rowsOn
  rw [List.filter_filter]
  apply List.filter_congr
  intro r _
  by_cases on : r.branch = b <;> simp [on]

theorem rowsOn_cons_on {t : Table} {b : String} {r : Row} (on : r.branch = b) :
    rowsOn (r :: t) b = r :: rowsOn t b := by
  simp [rowsOn, on]

theorem rowsOn_cons_off {t : Table} {b : String} {r : Row} (off : r.branch ≠ b) :
    rowsOn (r :: t) b = rowsOn t b := by
  simp [rowsOn, off]

theorem rowsOn_remove (t : Table) (b p c : String) :
    rowsOn (remove t b p) c = remove (rowsOn t c) b p := by
  unfold rowsOn remove
  rw [List.filter_filter, List.filter_filter]
  apply List.filter_congr
  intro r _
  by_cases on : r.branch = c <;> simp [on]

theorem rowsOn_remove_same (t : Table) (b p : String) :
    rowsOn (remove t b p) b = others t b p := by
  unfold others remove rowsOn
  rw [List.filter_filter, List.filter_filter]
  apply List.filter_congr
  intro r _
  by_cases on : r.branch = b <;> by_cases here : r.path = p <;> simp [on, here]

theorem rowsOn_remove_other {t : Table} {b p c : String} (apart : c ≠ b) :
    rowsOn (remove t b p) c = rowsOn t c := by
  unfold remove rowsOn
  rw [List.filter_filter]
  apply List.filter_congr
  intro r _
  by_cases on : r.branch = c
  · simp [on, apart]
  · simp [on]

theorem lookup_some {t : Table} {b p : String} {r : Row} (found : lookup t b p = some r) :
    r ∈ t ∧ r.branch = b ∧ r.path = p := by
  unfold lookup at found
  have m := mem_rowsOn.mp (List.mem_of_find?_eq_some found)
  have here := List.find?_some found
  exact ⟨m.1, m.2, by simpa using here⟩

theorem lookup_remove_same {t : Table} {b p : String} :
    lookup (remove t b p) b p = none := by
  unfold lookup
  rw [List.find?_eq_none]
  intro r m here
  have here : r.path = p := by simpa using here
  have m := mem_rowsOn.mp m
  exact (mem_remove.mp m.1).2 ⟨m.2, here⟩

private theorem find_filter {f g : Row → Bool} (t : Table)
    (same : ∀ r ∈ t, g r = true → f r = true) :
    (t.filter f).find? g = t.find? g := by
  induction t with
  | nil => rfl
  | cons r t ih =>
    have ih := ih fun s m => same s (List.mem_cons_of_mem _ m)
    cases hit : g r with
    | true =>
      have keep := same r (List.mem_cons_self ..) hit
      simp [keep, hit]
    | false =>
      cases keep : f r with
      | true => simp [keep, hit, ih]
      | false => simp [keep, hit, ih]

theorem lookup_remove_other {t : Table} {b p c q : String} (other : ¬(c = b ∧ q = p)) :
    lookup (remove t b p) c q = lookup t c q := by
  unfold lookup
  rw [rowsOn_remove]
  unfold remove
  apply find_filter
  intro r m here
  have here : r.path = q := by simpa using here
  have on := (mem_rowsOn.mp m).2
  exact decide_eq_true fun same => other ⟨on.symm.trans same.1, here.symm.trans same.2⟩

theorem lookup_cons_same {t : Table} {b p : String} {r : Row}
    (on : r.branch = b) (here : r.path = p) : lookup (r :: t) b p = some r := by
  unfold lookup
  rw [rowsOn_cons_on on]
  simp [here]

theorem lookup_cons_other {t : Table} {b p : String} {r : Row}
    (other : ¬(r.branch = b ∧ r.path = p)) : lookup (r :: t) b p = lookup t b p := by
  unfold lookup
  by_cases on : r.branch = b
  · have off : r.path ≠ p := fun e => other ⟨on, e⟩
    rw [rowsOn_cons_on on]
    simp [off]
  · rw [rowsOn_cons_off on]

/-! ## Facts about one edit -/

theorem wanted_key (t : Table) (b h p o x : String) :
    (wanted t b h p o x).branch = b ∧ (wanted t b h p o x).path = p ∧
      (wanted t b h p o x).body = x := by
  unfold wanted
  cases found : lookup t b p with
  | none => exact ⟨rfl, rfl, rfl⟩
  | some old => exact ⟨(lookup_some found).2.1, (lookup_some found).2.2, rfl⟩

theorem wanted_base {t : Table} {b h : String} (p o x : String)
    (fresh : stale t b h = false) : (wanted t b h p o x).base = h := by
  unfold wanted
  cases found : lookup t b p with
  | none => rfl
  | some old =>
    exact fresh_iff.mp fresh old (lookup_some found).1 (lookup_some found).2.1

/-- An edit is refused without a write, removes its row, or writes its row. -/
theorem edit_cases (rules : Rules) (t : Table) (b h p o x : String) :
    ((edit rules t b h p o x).1 ≠ none ∧ (edit rules t b h p o x).2 = t) ∨
    (stale t b h = false ∧ (wanted t b h p o x).original = x ∧
      edit rules t b h p o x = (none, remove t b p)) ∨
    (stale t b h = false ∧ (wanted t b h p o x).original ≠ x ∧
      full rules t b p (wanted t b h p o x) = false ∧
      edit rules t b h p o x = (none, wanted t b h p o x :: remove t b p)) := by
  unfold edit
  cases rules.accepts b h p o x with
  | false => left; simp
  | true =>
    cases stale t b h with
    | true => left; simp
    | false =>
      by_cases same : (wanted t b h p o x).original = x
      · right; left; simp [same]
      · cases full rules t b p (wanted t b h p o x) with
        | true => left; simp [same]
        | false => right; right; simp [same]

/-- A refused action changes no row on any branch. -/
theorem refusal_keeps_table (rules : Rules) (t : Table) (a : Action)
    (refused : (step rules t a).1 ≠ none) : (step rules t a).2 = t := by
  cases a with
  | discard b p => exact (refused rfl).elim
  | edit b h p o x =>
    have refused : (edit rules t b h p o x).1 ≠ none := refused
    show (edit rules t b h p o x).2 = t
    rcases edit_cases rules t b h p o x with ⟨_, e⟩ | ⟨_, _, e⟩ | ⟨_, _, _, e⟩
    · exact e
    · rw [e] at refused
      exact (refused rfl).elim
    · rw [e] at refused
      exact (refused rfl).elim

/-- An accepted edit reads back at its head. Text equal to the first original
reads back as no edit. -/
theorem accepted_edit_reads_back (rules : Rules) (t : Table) (b h p o x : String)
    (accepted : (edit rules t b h p o x).1 = none) :
    readText (edit rules t b h p o x).2 b h p =
      .ok (if (wanted t b h p o x).original = x then none else some x) := by
  rcases edit_cases rules t b h p o x with ⟨refused, _⟩ | ⟨_, same, e⟩ | ⟨fresh, changed, _, e⟩
  · exact absurd accepted refused
  · rw [e, ite_eq_left same]
    show readText (remove t b p) b h p = .ok none
    simp [readText, lookup_remove_same]
  · obtain ⟨on, here, body⟩ := wanted_key t b h p o x
    rw [e, ite_eq_right changed]
    show readText (wanted t b h p o x :: remove t b p) b h p = .ok (some x)
    unfold readText
    rw [lookup_cons_same on here]
    simp [wanted_base p o x fresh, body]

/-- Saving the first original removes that file's edit and no other, whatever
original the caller sends now. -/
theorem revert_removes_only_that_file (rules : Rules) {t : Table} {b h p : String} {r : Row}
    (o : String) (found : lookup t b p = some r) (fresh : stale t b h = false)
    (accepted : rules.accepts b h p o r.original = true) :
    step rules t (.edit b h p o r.original) = (none, remove t b p) ∧
      lookup (remove t b p) b p = none ∧
      ∀ c q, ¬(c = b ∧ q = p) → lookup (remove t b p) c q = lookup t c q := by
  refine ⟨?_, lookup_remove_same, fun _ _ other => lookup_remove_other other⟩
  have same : (wanted t b h p o r.original).original = r.original := by
    simp [wanted, found]
  show edit rules t b h p o r.original = (none, remove t b p)
  simp [edit, accepted, fresh, same]

/-! ## The invariant of every reachable table -/

structure Good (rules : Rules) (t : Table) : Prop where
  /-- The primary key. -/
  unique : List.Pairwise (fun r s : Row => ¬(r.branch = s.branch ∧ r.path = s.path)) t
  oneBase : ∀ r ∈ t, ∀ s ∈ t, r.branch = s.branch → r.base = s.base
  /-- No row holds an edit that changes nothing. -/
  changed : ∀ r ∈ t, r.original ≠ r.body
  files : ∀ b, (rowsOn t b).length ≤ rules.files
  bytes : ∀ b, weight (rowsOn t b) ≤ rules.bytes

theorem weight_cons (r : Row) (t : Table) : weight (r :: t) = r.size + weight t := by
  simp [weight]

private theorem weight_filter (f : Row → Bool) (t : Table) :
    weight (t.filter f) ≤ weight t := by
  induction t with
  | nil => exact Nat.le_refl _
  | cons r t ih =>
    cases keep : f r with
    | true =>
      rw [List.filter_cons_of_pos keep, weight_cons, weight_cons]
      omega
    | false =>
      have drop : ¬f r = true := by simp [keep]
      rw [List.filter_cons_of_neg drop, weight_cons]
      omega

theorem good_empty (rules : Rules) : Good rules [] where
  unique := List.Pairwise.nil
  oneBase := by intro r m; cases m
  changed := by intro r m; cases m
  files := by intro b; simp [rowsOn]
  bytes := by intro b; simp [rowsOn, weight]

theorem good_remove {rules : Rules} {t : Table} (g : Good rules t) (b p : String) :
    Good rules (remove t b p) where
  unique := by
    unfold remove
    exact List.Pairwise.filter _ g.unique
  oneBase := fun r mr s ms =>
    g.oneBase r (mem_remove.mp mr).1 s (mem_remove.mp ms).1
  changed := fun r m => g.changed r (mem_remove.mp m).1
  files := by
    intro c
    rw [rowsOn_remove]
    exact Nat.le_trans (List.length_filter_le _ _) (g.files c)
  bytes := by
    intro c
    rw [rowsOn_remove]
    exact Nat.le_trans (weight_filter _ _) (g.bytes c)

theorem good_put {rules : Rules} {t : Table} {b h p : String} {w : Row}
    (g : Good rules t) (fresh : stale t b h = false)
    (on : w.branch = b) (here : w.path = p) (base : w.base = h)
    (changed : w.original ≠ w.body) (room : full rules t b p w = false) :
    Good rules (w :: remove t b p) := by
  have baseOf : ∀ r ∈ w :: remove t b p, r.branch = b → r.base = h := by
    intro r m onB
    cases List.mem_cons.mp m with
    | inl e => rw [e]; exact base
    | inr m => exact fresh_iff.mp fresh r (mem_remove.mp m).1 onB
  have oldRow : ∀ r ∈ w :: remove t b p, r.branch ≠ b → r ∈ t := by
    intro r m offB
    cases List.mem_cons.mp m with
    | inl e => exact absurd (by rw [e]; exact on) offB
    | inr m => exact (mem_remove.mp m).1
  unfold full at room
  have space := of_decide_eq_false room
  refine ⟨?_, ?_, ?_, ?_, ?_⟩
  · exact List.pairwise_cons.mpr
      ⟨fun s m same => (mem_remove.mp m).2 ⟨same.1.symm.trans on, same.2.symm.trans here⟩,
        (good_remove g b p).unique⟩
  · intro r mr s ms same
    by_cases onB : r.branch = b
    · rw [baseOf r mr onB, baseOf s ms (same.symm.trans onB)]
    · exact g.oneBase r (oldRow r mr onB) s (oldRow s ms fun e => onB (same.trans e)) same
  · intro r m
    cases List.mem_cons.mp m with
    | inl e => rw [e]; exact changed
    | inr m => exact g.changed r (mem_remove.mp m).1
  · intro c
    by_cases same : c = b
    · rw [same, rowsOn_cons_on on, rowsOn_remove_same, List.length_cons]
      omega
    · have off : w.branch ≠ c := fun e => same (e.symm.trans on)
      rw [rowsOn_cons_off off, rowsOn_remove_other same]
      exact g.files c
  · intro c
    by_cases same : c = b
    · rw [same, rowsOn_cons_on on, rowsOn_remove_same, weight_cons]
      omega
    · have off : w.branch ≠ c := fun e => same (e.symm.trans on)
      rw [rowsOn_cons_off off, rowsOn_remove_other same]
      exact g.bytes c

theorem good_step {rules : Rules} {t : Table} (g : Good rules t) (a : Action) :
    Good rules (step rules t a).2 := by
  cases a with
  | discard b p => exact good_remove g b p
  | edit b h p o x =>
    show Good rules (edit rules t b h p o x).2
    rcases edit_cases rules t b h p o x with ⟨_, e⟩ | ⟨_, _, e⟩ | ⟨fresh, changed, room, e⟩
    · rw [e]
      exact g
    · rw [e]
      exact good_remove g b p
    · obtain ⟨on, here, body⟩ := wanted_key t b h p o x
      rw [e]
      exact good_put g fresh on here (wanted_base p o x fresh)
        (fun same => changed (same.trans body)) room

theorem good_run {rules : Rules} (trace : List Action) :
    ∀ t : Table, Good rules t → Good rules (run rules t trace) := by
  induction trace with
  | nil => exact fun _ g => g
  | cons a rest ih => exact fun t g => ih (step rules t a).2 (good_step g a)

/-- Every history keeps one base per branch, real changes only, and both limits. -/
theorem every_history_is_good (rules : Rules) (trace : List Action) :
    Good rules (run rules [] trace) :=
  good_run trace [] (good_empty rules)

/-- `read` checks only its own row. The single base makes that enough: on a
stale branch no path reads as current text. -/
theorem stale_branch_never_reads {rules : Rules} {t : Table} {b h : String}
    (g : Good rules t) (old : stale t b h = true) (p x : String) :
    readText t b h p ≠ .ok (some x) := by
  intro got
  cases found : lookup t b p with
  | none => simp [readText, found] at got
  | some r =>
    obtain ⟨m, on, _⟩ := lookup_some found
    by_cases current : r.base = h
    · have fresh : stale t b h = false := fresh_iff.mpr fun s ms onB =>
        (g.oneBase s ms r m (onB.trans on.symm)).trans current
      rw [fresh] at old
      cases old
    · simp [readText, found, current] at got

/-! ## Branches do not affect each other -/

private theorem stale_alone (t : Table) (b h : String) :
    stale (rowsOn t b) b h = stale t b h := by
  unfold stale
  rw [rowsOn_twice]

private theorem wanted_alone (t : Table) (b h p o x : String) :
    wanted (rowsOn t b) b h p o x = wanted t b h p o x := by
  have same : lookup (rowsOn t b) b p = lookup t b p := by
    unfold lookup
    rw [rowsOn_twice]
  unfold wanted
  rw [same]

private theorem full_alone (rules : Rules) (t : Table) (b p : String) (r : Row) :
    full rules (rowsOn t b) b p r = full rules t b p r := by
  have same : others (rowsOn t b) b p = others t b p := by
    unfold others
    rw [rowsOn_twice]
  unfold full
  rw [same]

/-- An action gives the same answer and the same rows when its branch is the
only one in the table. -/
theorem step_alone (rules : Rules) (t : Table) (a : Action) :
    step rules (rowsOn t a.branch) a =
      ((step rules t a).1, rowsOn (step rules t a).2 a.branch) := by
  cases a with
  | discard b p =>
    show (none, remove (rowsOn t b) b p) = (none, rowsOn (remove t b p) b)
    rw [rowsOn_remove]
  | edit b h p o x =>
    show edit rules (rowsOn t b) b h p o x =
      ((edit rules t b h p o x).1, rowsOn (edit rules t b h p o x).2 b)
    have put : rowsOn (wanted t b h p o x :: remove t b p) b =
        wanted t b h p o x :: remove (rowsOn t b) b p := by
      rw [rowsOn_cons_on (wanted_key t b h p o x).1, rowsOn_remove]
    unfold edit
    rw [stale_alone, wanted_alone, full_alone]
    cases rules.accepts b h p o x with
    | false => simp
    | true =>
      cases stale t b h with
      | true => simp
      | false =>
        by_cases same : (wanted t b h p o x).original = x
        · simp [same, rowsOn_remove]
        · cases full rules t b p (wanted t b h p o x) with
          | true => simp [same]
          | false => simp [same, put]

theorem step_other (rules : Rules) (t : Table) (a : Action) {c : String}
    (apart : c ≠ a.branch) : rowsOn (step rules t a).2 c = rowsOn t c := by
  cases a with
  | discard b p => exact rowsOn_remove_other apart
  | edit b h p o x =>
    have apart : c ≠ b := apart
    show rowsOn (edit rules t b h p o x).2 c = rowsOn t c
    rcases edit_cases rules t b h p o x with ⟨_, e⟩ | ⟨_, _, e⟩ | ⟨_, _, _, e⟩
    · rw [e]
    · rw [e]
      exact rowsOn_remove_other apart
    · have off : (wanted t b h p o x).branch ≠ c := fun same =>
        apart (same.symm.trans (wanted_key t b h p o x).1)
      rw [e]
      exact (rowsOn_cons_off off).trans (rowsOn_remove_other apart)

/-- The actions of one branch, in order. -/
def historyOf (b : String) (trace : List Action) : List Action :=
  trace.filter fun a => decide (a.branch = b)

private theorem historyOf_on {b : String} {a : Action} (rest : List Action)
    (on : a.branch = b) : historyOf b (a :: rest) = a :: historyOf b rest := by
  simp [historyOf, on]

private theorem historyOf_off {b : String} {a : Action} (rest : List Action)
    (off : a.branch ≠ b) : historyOf b (a :: rest) = historyOf b rest := by
  simp [historyOf, off]

private theorem run_cons (rules : Rules) (t : Table) (a : Action) (rest : List Action) :
    run rules t (a :: rest) = run rules (step rules t a).2 rest := rfl

/-- The answers to the actions of one branch, in order. -/
def answers (rules : Rules) (b : String) : Table → List Action → List (Option Refusal)
  | _, [] => []
  | t, a :: rest =>
    if a.branch = b then (step rules t a).1 :: answers rules b (step rules t a).2 rest
    else answers rules b (step rules t a).2 rest

private theorem answers_on (rules : Rules) {b : String} (t : Table) {a : Action}
    (rest : List Action) (on : a.branch = b) :
    answers rules b t (a :: rest) =
      (step rules t a).1 :: answers rules b (step rules t a).2 rest := by
  simp [answers, on]

private theorem answers_off (rules : Rules) {b : String} (t : Table) {a : Action}
    (rest : List Action) (off : a.branch ≠ b) :
    answers rules b t (a :: rest) = answers rules b (step rules t a).2 rest := by
  simp [answers, off]

/-- In any interleaving, a branch ends with the rows of its own history. -/
theorem branch_rows_come_from_its_history (rules : Rules) (b : String) (trace : List Action) :
    ∀ t : Table, rowsOn (run rules t trace) b =
      run rules (rowsOn t b) (historyOf b trace) := by
  induction trace with
  | nil => exact fun _ => rfl
  | cons a rest ih =>
    intro t
    by_cases on : a.branch = b
    · subst on
      have alone : (step rules (rowsOn t a.branch) a).2 =
          rowsOn (step rules t a).2 a.branch := congrArg Prod.snd (step_alone rules t a)
      rw [historyOf_on rest rfl, run_cons, run_cons, ih, alone]
    · rw [historyOf_off rest on, run_cons, ih, step_other rules t a (Ne.symm on)]

/-- In any interleaving, a branch gets the answers of its own history. -/
theorem branch_answers_come_from_its_history (rules : Rules) (b : String)
    (trace : List Action) :
    ∀ t : Table, answers rules b t trace =
      answers rules b (rowsOn t b) (historyOf b trace) := by
  induction trace with
  | nil => exact fun _ => rfl
  | cons a rest ih =>
    intro t
    by_cases on : a.branch = b
    · subst on
      have alone := step_alone rules t a
      have answer : (step rules (rowsOn t a.branch) a).1 = (step rules t a).1 :=
        by rw [alone]
      have rows : (step rules (rowsOn t a.branch) a).2 =
          rowsOn (step rules t a).2 a.branch := by rw [alone]
      rw [historyOf_on rest rfl, answers_on rules t rest rfl,
        answers_on rules (rowsOn t a.branch) (historyOf a.branch rest) rfl,
        answer, rows, ih (step rules t a).2]
    · rw [historyOf_off rest on, answers_off rules t rest on, ih (step rules t a).2,
        step_other rules t a (Ne.symm on)]

/-- Two interleavings with the same history for a branch cannot be told apart
on that branch. -/
theorem interleaving_is_invisible (rules : Rules) (t : Table) (b : String)
    {x y : List Action} (same : historyOf b x = historyOf b y) :
    rowsOn (run rules t x) b = rowsOn (run rules t y) b ∧
      answers rules b t x = answers rules b t y := by
  constructor
  · rw [branch_rows_come_from_its_history rules b x t,
      branch_rows_come_from_its_history rules b y t, same]
  · rw [branch_answers_come_from_its_history rules b x t,
      branch_answers_come_from_its_history rules b y t, same]

/-- Neighboring actions on different branches commute, for every branch. -/
theorem different_branches_commute (rules : Rules) (t : Table) {a c : Action}
    (apart : a.branch ≠ c.branch) (rest : List Action) (b : String) :
    rowsOn (run rules t (a :: c :: rest)) b = rowsOn (run rules t (c :: a :: rest)) b ∧
      answers rules b t (a :: c :: rest) = answers rules b t (c :: a :: rest) := by
  apply interleaving_is_invisible
  by_cases onA : a.branch = b
  · have offC : c.branch ≠ b := fun e => apart (onA.trans e.symm)
    rw [historyOf_on _ onA, historyOf_off _ offC, historyOf_off _ offC, historyOf_on _ onA]
  · by_cases onC : c.branch = b
    · rw [historyOf_off _ onA, historyOf_on _ onC, historyOf_on _ onC, historyOf_off _ onA]
    · rw [historyOf_off _ onA, historyOf_off _ onC, historyOf_off _ onC, historyOf_off _ onA]

/-! ## A moved head -/

/-- While a branch is stale, no sequence of edits at the new head changes its
rows. Other branches may do anything in between. -/
theorem stale_edits_never_overwrite (rules : Rules) (b h : String) (trace : List Action) :
    ∀ t : Table, stale t b h = true →
      (∀ a ∈ trace, a.branch = b → ∃ p o x, a = .edit b h p o x) →
      rowsOn (run rules t trace) b = rowsOn t b := by
  induction trace with
  | nil => exact fun _ _ _ => rfl
  | cons a rest ih =>
    intro t old only
    have kept : rowsOn (step rules t a).2 b = rowsOn t b := by
      by_cases on : a.branch = b
      · obtain ⟨p, o, x, e⟩ := only a (List.mem_cons_self ..) on
        rw [e]
        show rowsOn (edit rules t b h p o x).2 b = rowsOn t b
        rcases edit_cases rules t b h p o x with ⟨_, e⟩ | ⟨fresh, _⟩ | ⟨fresh, _⟩
        · rw [e]
        · rw [fresh] at old
          cases old
        · rw [fresh] at old
          cases old
      · exact step_other rules t a (Ne.symm on)
    have still : stale (step rules t a).2 b h = true := by
      unfold stale
      rw [kept]
      exact old
    rw [run_cons, ih _ still fun c m => only c (List.mem_cons_of_mem _ m), kept]

/-- A stale branch is never stuck. Once every edited path is discarded, the
branch is clean at every head. -/
theorem discards_unblock (rules : Rules) (b : String) (paths : List String) :
    ∀ t : Table, (∀ r ∈ t, r.branch = b → r.path ∈ paths) →
      ∀ h, stale (run rules t (paths.map fun p => Action.discard b p)) b h = false := by
  induction paths with
  | nil =>
    intro t cover h
    exact fresh_iff.mpr fun r m on => by cases cover r m on
  | cons p paths ih =>
    intro t cover h
    rw [List.map_cons, run_cons]
    apply ih
    intro r m on
    have m := mem_remove.mp (show r ∈ remove t b p from m)
    cases List.mem_cons.mp (cover r m.1 on) with
    | inl here => exact absurd ⟨on, here⟩ m.2
    | inr rest => exact rest

/-! ## The first original -/

/-- The first edit of a file records the head and the original it was given. -/
theorem first_edit_records_original (t : Table) {b p : String} (h o x : String)
    (absent : lookup t b p = none) : wanted t b h p o x = ⟨b, p, h, o, x⟩ := by
  simp [wanted, absent]

/-- An edit that survives one action keeps its original and its base. -/
theorem step_keeps_original (rules : Rules) {t : Table} {a : Action} {b p : String} {r s : Row}
    (found : lookup t b p = some r) (kept : lookup (step rules t a).2 b p = some s) :
    s.original = r.original ∧ s.base = r.base := by
  have unchanged : lookup (step rules t a).2 b p = lookup t b p →
      s.original = r.original ∧ s.base = r.base := by
    intro e
    rw [e, found] at kept
    cases kept
    exact ⟨rfl, rfl⟩
  cases a with
  | discard c q =>
    by_cases here : b = c ∧ p = q
    · rw [here.1, here.2] at kept
      have kept : lookup (remove t c q) c q = some s := kept
      rw [lookup_remove_same] at kept
      cases kept
    · exact unchanged (lookup_remove_other here)
  | edit c h q o x =>
    have kept : lookup (edit rules t c h q o x).2 b p = some s := kept
    have unchanged : lookup (edit rules t c h q o x).2 b p = lookup t b p →
        s.original = r.original ∧ s.base = r.base := unchanged
    rcases edit_cases rules t c h q o x with ⟨_, e⟩ | ⟨_, _, e⟩ | ⟨_, _, _, e⟩
    · exact unchanged (by rw [e])
    · by_cases here : b = c ∧ p = q
      · rw [e, here.1, here.2] at kept
        have kept : lookup (remove t c q) c q = some s := kept
        rw [lookup_remove_same] at kept
        cases kept
      · apply unchanged
        rw [e]
        exact lookup_remove_other here
    · obtain ⟨on, path, _⟩ := wanted_key t c h q o x
      by_cases here : b = c ∧ p = q
      · rw [e, here.1, here.2] at kept
        rw [here.1, here.2] at found
        have kept : lookup (wanted t c h q o x :: remove t c q) c q = some s := kept
        rw [lookup_cons_same on path] at kept
        have same := Option.some.inj kept
        rw [← same]
        simp [wanted, found]
      · apply unchanged
        rw [e]
        have other : ¬((wanted t c h q o x).branch = b ∧ (wanted t c h q o x).path = p) :=
          fun k => here ⟨k.1.symm.trans on, k.2.symm.trans path⟩
        exact (lookup_cons_other other).trans (lookup_remove_other here)

/-- The file has an edit after every step of the trace. -/
def Held (rules : Rules) (b p : String) : Table → List Action → Prop
  | _, [] => True
  | t, a :: rest =>
    (∃ s, lookup (step rules t a).2 b p = some s) ∧ Held rules b p (step rules t a).2 rest

/-- For as long as a file has an edit, the edit keeps the original and the base
of its first save. Later saves, refusals and other files cannot change them. -/
theorem first_original_is_retained (rules : Rules) (b p : String) (trace : List Action) :
    ∀ (t : Table) (r : Row), lookup t b p = some r → Held rules b p t trace →
      ∃ s, lookup (run rules t trace) b p = some s ∧
        s.original = r.original ∧ s.base = r.base := by
  induction trace with
  | nil => exact fun _ r found _ => ⟨r, found, rfl, rfl⟩
  | cons a rest ih =>
    intro t r found held
    obtain ⟨⟨m, next⟩, held⟩ := held
    obtain ⟨s, last, original, base⟩ := ih (step rules t a).2 m next held
    have first := step_keeps_original rules found next
    exact ⟨s, last, original.trans first.1, base.trans first.2⟩

end HubFormal.GroveOverlay
