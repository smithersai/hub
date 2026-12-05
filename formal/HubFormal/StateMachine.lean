/-
  HubFormal.StateMachine — Machine-checked Lean 4 reference model for Layer 1 (`@smithers/hub`).

  Models:
  - Per-repo roles (`maintainer | contributor | viewer`) and visibility (`public | private`)
  - Main-branch write protection, scoped blob authorization (no cross-tenant hash-probing)
  - Optimistic concurrency (CAS) on `commit` and `landStack`
  - O(1) sandbox forks preserving parent state & guaranteeing writable target refs

  Every theorem below is proven with ZERO `sorry`s and checked by `lake build`.
-/

namespace HubFormal

abbrev Actor := String
abbrev RepoId := String
abbrev RefName := String
abbrev CommitId := String
abbrev BlobHash := String
abbrev SandboxId := String

inductive Role where
  | maintainer
  | contributor
  | viewer
  deriving DecidableEq, Repr

inductive Visibility where
  | pub
  | priv
  deriving DecidableEq, Repr

structure Repo where
  id : RepoId
  defaultBranch : RefName
  visibility : Visibility
  deriving DecidableEq, Repr

structure BlobScope where
  publicStore : Bool
  repos : List RepoId
  uploaders : List Actor
  deriving Repr

structure SandboxMount where
  repoId : RepoId
  ref : RefName
  baseCommitId : CommitId
  writable : Bool
  deriving DecidableEq, Repr

structure Sandbox where
  sandboxId : SandboxId
  owner : Actor
  parentSandboxId : Option SandboxId
  mounts : List SandboxMount
  overlay : List (RepoId × String × BlobHash)
  deriving DecidableEq, Repr

structure HubState where
  repos : RepoId → Option Repo
  acls : RepoId → Actor → Option Role
  refs : RepoId → RefName → Option CommitId
  blobScopes : BlobHash → BlobScope
  sandboxes : SandboxId → Option Sandbox

def resolveRole (st : HubState) (repo : Repo) (actor : Actor) : Option Role :=
  match st.acls repo.id actor with
  | some r => some r
  | none =>
    match repo.visibility with
    | Visibility.pub => some Role.viewer
    | Visibility.priv => none

def canWriteRef (role : Role) (defaultBranch : RefName) (ref : RefName) : Bool :=
  match role with
  | Role.maintainer => true
  | Role.contributor => ref != defaultBranch
  | Role.viewer => false

def canReadRepo (st : HubState) (repoId : RepoId) (actor : Actor) : Bool :=
  match st.repos repoId with
  | none => false
  | some repo => (resolveRole st repo actor).isSome

def canReadBlob (st : HubState) (actor : Actor) (h : BlobHash) : Bool :=
  let sc := st.blobScopes h
  sc.publicStore || sc.uploaders.contains actor || sc.repos.any (fun r => canReadRepo st r actor)

/-- Atomic commit transition with ACL + optimistic concurrency (CAS) check. -/
def commit (st : HubState) (actor : Actor) (repoId : RepoId) (targetRef : RefName)
    (expectedHead : Option CommitId) (newCommitId : CommitId) : Option HubState :=
  match st.repos repoId with
  | none => none
  | some repo =>
    match resolveRole st repo actor with
    | none => none
    | some role =>
      if !canWriteRef role repo.defaultBranch targetRef then none
      else
        match expectedHead with
        | some exp =>
          if st.refs repoId targetRef != some exp then none
          else some { st with refs := fun r rf => if r == repoId && rf == targetRef then some newCommitId else st.refs r rf }
        | none =>
          some { st with refs := fun r rf => if r == repoId && rf == targetRef then some newCommitId else st.refs r rf }

/-- Landing a stack onto `repo.defaultBranch` requires `maintainer` + matching base commit. -/
def landStack (st : HubState) (actor : Actor) (repoId : RepoId)
    (stackBaseCommit : CommitId) (landedCommit : CommitId) : Option HubState :=
  match st.repos repoId with
  | none => none
  | some repo =>
    match resolveRole st repo actor with
    | some Role.maintainer =>
      if st.refs repoId repo.defaultBranch != some stackBaseCommit then none
      else some { st with refs := fun r rf => if r == repoId && rf == repo.defaultBranch then some landedCommit else st.refs r rf }
    | _ => none

/-- O(1) sandbox fork: copies overlay metadata and promotes read-only mounts to writable contributor stack refs. -/
def forkMount (st : HubState) (actor : Actor) (newId : SandboxId) (m : SandboxMount) : Option SandboxMount :=
  match st.repos m.repoId with
  | none => none
  | some repo =>
    match resolveRole st repo actor with
    | none => none
    | some role =>
      if canWriteRef role repo.defaultBranch m.ref then
        some { m with writable := true }
      else
        some { m with ref := s!"stacks/{actor}/{newId}", writable := true }

def forkSandbox (st : HubState) (actor : Actor) (srcId newId : SandboxId) : Option HubState :=
  if newId == srcId then none
  else
    match st.sandboxes srcId with
    | none => none
    | some src =>
      match src.mounts.mapM (forkMount st actor newId) with
      | none => none
      | some forkedMounts =>
        let forked : Sandbox := {
          sandboxId := newId
          owner := actor
          parentSandboxId := some src.sandboxId
          mounts := forkedMounts
          overlay := src.overlay
        }
        some { st with sandboxes := fun sid => if sid == newId then some forked else st.sandboxes sid }

/-! ## Machine-Checked Security & Consistency Theorems -/

/-- Theorem 1: Writing directly to `defaultBranch` (`main`) is permitted iff role is `maintainer`. -/
theorem main_write_iff_maintainer (role : Role) (defaultBranch : RefName) :
    canWriteRef role defaultBranch defaultBranch = true ↔ role = Role.maintainer := by
  cases role <;> simp [canWriteRef]

/-- Theorem 2: No non-maintainer can ever commit directly to `repo.defaultBranch`. -/
theorem non_maintainer_commit_main_rejected (st : HubState) (actor : Actor) (repo : Repo)
    (expectedHead : Option CommitId) (newCommitId : CommitId)
    (hrepo : st.repos repo.id = some repo)
    (hnot_maint : resolveRole st repo actor ≠ some Role.maintainer) :
    commit st actor repo.id repo.defaultBranch expectedHead newCommitId = none := by
  unfold commit
  rw [hrepo]
  dsimp only
  cases hrole : resolveRole st repo actor with
  | none => rfl
  | some r =>
    have hne : r ≠ Role.maintainer := fun heq => hnot_maint (heq ▸ hrole)
    cases r with
    | maintainer => exact absurd rfl hne
    | contributor => simp [canWriteRef]
    | viewer => simp [canWriteRef]

/-- Theorem 3: No non-maintainer can ever land a stack onto `repo.defaultBranch`. -/
theorem non_maintainer_land_rejected (st : HubState) (actor : Actor) (repo : Repo)
    (baseC landedC : CommitId)
    (hrepo : st.repos repo.id = some repo)
    (hnot_maint : resolveRole st repo actor ≠ some Role.maintainer) :
    landStack st actor repo.id baseC landedC = none := by
  unfold landStack
  rw [hrepo]
  dsimp only
  cases hrole : resolveRole st repo actor with
  | none => rfl
  | some r =>
    cases r with
    | maintainer => exact absurd hrole hnot_maint
    | contributor => rfl
    | viewer => rfl

/-- Theorem 4: Private repos grant zero access to actors without an explicit ACL entry. -/
theorem private_repo_no_acl_denied (st : HubState) (repo : Repo) (actor : Actor)
    (hpriv : repo.visibility = Visibility.priv)
    (hnoacl : st.acls repo.id actor = none) :
    resolveRole st repo actor = none := by
  unfold resolveRole
  rw [hnoacl, hpriv]

/-- Theorem 5: Cross-tenant private blob isolation — unauthorized actors cannot hash-probe blobs. -/
theorem private_blob_isolation (st : HubState) (actor : Actor) (h : BlobHash)
    (hnot_pub : (st.blobScopes h).publicStore = false)
    (hnot_up : (st.blobScopes h).uploaders.contains actor = false)
    (hnot_repo : ∀ r ∈ (st.blobScopes h).repos, canReadRepo st r actor = false) :
    canReadBlob st actor h = false := by
  unfold canReadBlob
  simp only [hnot_pub, hnot_up, Bool.false_or]
  cases h_any : (st.blobScopes h).repos.any (fun r => canReadRepo st r actor) with
  | false => rfl
  | true =>
    obtain ⟨r, hr_mem, hr_read⟩ := List.any_eq_true.mp h_any
    rw [hnot_repo r hr_mem] at hr_read
    cases hr_read

/-- Theorem 6: Optimistic concurrency (CAS) rejects commits with a stale expected head. -/
theorem cas_prevents_lost_update (st : HubState) (actor : Actor) (repoId : RepoId) (ref : RefName)
    (exp actual newC : CommitId)
    (href : st.refs repoId ref = some actual)
    (hne : actual ≠ exp) :
    commit st actor repoId ref (some exp) newC = none := by
  unfold commit
  cases hr : st.repos repoId with
  | none => rfl
  | some repo =>
    dsimp only
    cases hrole : resolveRole st repo actor with
    | none => rfl
    | some role =>
      dsimp only
      by_cases hw : canWriteRef role repo.defaultBranch ref = true
      · simp [hw, href, hne]
      · simp [hw]

/-- Theorem 7: O(1) `forkSandbox` never mutates the source sandbox and preserves all overlay entries. -/
theorem fork_preserves_parent_and_overlay (st st' : HubState) (actor : Actor) (srcId newId : SandboxId)
    (src : Sandbox)
    (hsrc : st.sandboxes srcId = some src)
    (hfork : forkSandbox st actor srcId newId = some st') :
    st'.sandboxes srcId = some src ∧
    ∃ forked, st'.sandboxes newId = some forked ∧ forked.overlay = src.overlay := by
  unfold forkSandbox at hfork
  split at hfork
  · cases hfork
  · rename_i hne_beq
    rw [hsrc] at hfork
    dsimp only at hfork
    cases hm : src.mounts.mapM (forkMount st actor newId) with
    | none => rw [hm] at hfork; cases hfork
    | some fm =>
      rw [hm] at hfork
      dsimp only at hfork
      injection hfork with h_eq
      subst h_eq
      have hsrc_neq : (srcId == newId) = false := by
        cases hcmp : (srcId == newId) with
        | false => rfl
        | true =>
          have : srcId = newId := eq_of_beq hcmp
          subst this
          simp at hne_beq
      constructor
      · simp [hsrc_neq, hsrc]
      · exact ⟨{
          sandboxId := newId
          owner := actor
          parentSandboxId := some src.sandboxId
          mounts := fm
          overlay := src.overlay
        }, by simp, rfl⟩

/-- Theorem 8: Every mount produced by `forkMount` is guaranteed writable. -/
theorem forkMount_always_writable (st : HubState) (actor : Actor) (newId : SandboxId) (m m' : SandboxMount)
    (h : forkMount st actor newId m = some m') :
    m'.writable = true := by
  unfold forkMount at h
  cases hr : st.repos m.repoId with
  | none => rw [hr] at h; cases h
  | some repo =>
    rw [hr] at h
    dsimp only at h
    cases hrole : resolveRole st repo actor with
    | none => rw [hrole] at h; cases h
    | some role =>
      rw [hrole] at h
      dsimp only at h
      split at h <;> (injection h with h_eq; subst h_eq; rfl)

/-- Create-if-absent repository creation: rejects duplicate IDs. -/
def createRepo (st : HubState) (actor : Actor) (repo : Repo) : Option HubState :=
  match st.repos repo.id with
  | some _ => none
  | none =>
    some {
      st with
      repos := fun id => if id == repo.id then some repo else st.repos id
      acls := fun rid a => if rid == repo.id && a == actor then some Role.maintainer else st.acls rid a
    }

/-- Theorem 9: Duplicate `createRepo` is always rejected (create-if-absent). -/
theorem createRepo_duplicate_rejected (st : HubState) (actor : Actor) (repo existing : Repo)
    (hexists : st.repos repo.id = some existing) :
    createRepo st actor repo = none := by
  unfold createRepo
  rw [hexists]

/-- Commit with explicit blob provenance verification BEFORE granting destination repo scope. -/
def commitWithBlobs (st : HubState) (actor : Actor) (repoId : RepoId) (ref : RefName)
    (expectedHead : Option CommitId) (newCommitId : CommitId) (blobs : List BlobHash) : Option HubState :=
  if !(blobs.all (fun h => canReadBlob st actor h)) then
    none
  else
    match commit st actor repoId ref expectedHead newCommitId with
    | none => none
    | some st' =>
      some {
        st' with
        blobScopes := fun h =>
          let cur := st'.blobScopes h
          if blobs.contains h then { cur with repos := repoId :: cur.repos } else cur
      }

/-- Theorem 10: Referencing an unauthorized blob in a commit is ALWAYS rejected without mutating scopes. -/
theorem commitWithBlobs_rejects_unauthorized_blob (st : HubState) (actor : Actor)
    (repoId : RepoId) (ref : RefName) (exp : Option CommitId) (newC : CommitId)
    (blobs : List BlobHash) (secret : BlobHash)
    (hmem : secret ∈ blobs)
    (hdenied : canReadBlob st actor secret = false) :
    commitWithBlobs st actor repoId ref exp newC blobs = none := by
  unfold commitWithBlobs
  have hall : blobs.all (fun h => canReadBlob st actor h) = false := by
    cases h : blobs.all (fun h => canReadBlob st actor h) with
    | false => rfl
    | true =>
      have ht := List.all_eq_true.mp h secret hmem
      rw [hdenied] at ht
      cases ht
  simp [hall]

/-- Theorem 11: Two serialized writers targeting the same expected head cannot both succeed
    when the first advances the ref to a distinct commit ID. -/
theorem two_writers_same_head_second_rejected (st st1 : HubState)
    (a1 a2 : Actor) (repoId : RepoId) (ref : RefName)
    (exp c1 c2 : CommitId)
    (h1 : commit st a1 repoId ref (some exp) c1 = some st1)
    (hne : c1 ≠ exp) :
    commit st1 a2 repoId ref (some exp) c2 = none := by
  have href1 : st1.refs repoId ref = some c1 := by
    unfold commit at h1
    cases hr : st.repos repoId with
    | none => rw [hr] at h1; cases h1
    | some repo =>
      rw [hr] at h1; dsimp only at h1
      cases hrole : resolveRole st repo a1 with
      | none => rw [hrole] at h1; cases h1
      | some role =>
        rw [hrole] at h1; dsimp only at h1
        split at h1
        · cases h1
        · split at h1
          · cases h1
          · injection h1 with h_eq
            subst h_eq
            simp
  exact cas_prevents_lost_update st1 a2 repoId ref exp c1 c2 href1 hne

/-- Peer import transition: defaults new repo visibility to `.priv`. -/
def syncImportNewRepo (st : HubState) (actor : Actor) (repoId : RepoId) (defaultBranch : RefName)
    (vis : Option Visibility) : Option HubState :=
  let v := vis.getD Visibility.priv
  createRepo st actor { id := repoId, defaultBranch := defaultBranch, visibility := v }

/-- Theorem 12: Importing a new repo via peer sync without explicit visibility ALWAYS creates a private repo. -/
theorem syncImport_defaults_private (st st' : HubState) (actor : Actor) (repoId : RepoId) (br : RefName)
    (h : syncImportNewRepo st actor repoId br none = some st') :
    ∃ r, st'.repos repoId = some r ∧ r.visibility = Visibility.priv := by
  unfold syncImportNewRepo createRepo at h
  dsimp only [Option.getD] at h
  cases hex : st.repos repoId with
  | some _ => rw [hex] at h; cases h
  | none =>
    rw [hex] at h
    injection h with h_eq
    subst h_eq
    exact ⟨{ id := repoId, defaultBranch := br, visibility := Visibility.priv }, by simp, rfl⟩

/-- ACL revocation transition: removes an actor's explicit role on `repoId`. -/
def revokeRole (st : HubState) (repoId : RepoId) (target : Actor) : HubState :=
  { st with acls := fun r a => if r == repoId && a == target then none else st.acls r a }

/-- Theorem 13: Revoking an actor's explicit role on a private repo immediately blocks
    blob reads scoped solely to that repo (no lingering cross-tenant blob access). -/
theorem role_revocation_revokes_private_blob_access (st : HubState) (repo : Repo) (actor : Actor)
    (h : BlobHash)
    (hrepo : st.repos repo.id = some repo)
    (hpriv : repo.visibility = Visibility.priv)
    (hnot_pub : (st.blobScopes h).publicStore = false)
    (hnot_up : (st.blobScopes h).uploaders.contains actor = false)
    (honly_repo : ∀ r ∈ (st.blobScopes h).repos, r = repo.id) :
    canReadBlob (revokeRole st repo.id actor) actor h = false := by
  apply private_blob_isolation
  · exact hnot_pub
  · exact hnot_up
  · intro r hr_mem
    have hr_eq : r = repo.id := honly_repo r hr_mem
    subst hr_eq
    unfold canReadRepo revokeRole resolveRole
    dsimp only
    rw [hrepo]
    simp [hpriv]

/-- Helper: `List.mapM` returning `some` implies every element maps to `some`. -/
private theorem list_mapM_some_forall {α β : Type} (f : α → Option β) :
    ∀ (xs : List α) (ys : List β), xs.mapM f = some ys → ∀ x ∈ xs, (f x).isSome = true
  | [], _, _, _, hmem => by cases hmem
  | x :: xs, ys, hmap, z, hmem => by
    simp only [List.mapM_cons, Option.bind_eq_bind] at hmap
    cases hfx : f x with
    | none => rw [hfx] at hmap; cases hmap
    | some y =>
      rw [hfx] at hmap
      cases hrest : xs.mapM f with
      | none => rw [hrest] at hmap; cases hmap
      | some rest =>
        cases hmem with
        | head => simp [hfx]
        | tail _ htail => exact list_mapM_some_forall f xs rest hrest z htail

/-- Theorem 14: Atomic `forkSandbox` rejects the entire fork if ANY mounted repo is unreadable by `actor`. -/
theorem forkSandbox_rejects_unauthorized_mount (st : HubState) (actor : Actor) (srcId newId : SandboxId)
    (src : Sandbox) (m : SandboxMount)
    (hsrc : st.sandboxes srcId = some src)
    (hmem : m ∈ src.mounts)
    (hdenied : canReadRepo st m.repoId actor = false) :
    forkSandbox st actor srcId newId = none := by
  unfold forkSandbox
  split
  · rfl
  · rw [hsrc]
    dsimp only
    cases hm : src.mounts.mapM (forkMount st actor newId) with
    | none => rfl
    | some fm =>
      have hsome := list_mapM_some_forall (forkMount st actor newId) src.mounts fm hm m hmem
      unfold forkMount at hsome
      unfold canReadRepo at hdenied
      cases hr : st.repos m.repoId with
      | none => rw [hr] at hsome; simp at hsome
      | some repo =>
        rw [hr] at hsome hdenied
        dsimp only at hsome hdenied
        cases hrole : resolveRole st repo actor with
        | none => rw [hrole] at hsome; simp at hsome
        | some r => rw [hrole] at hdenied; simp at hdenied

/-- Theorem 15: Two serialized `landStack` calls targeting the same `stackBaseCommit` cannot both succeed
    when the first advances `defaultBranch` to a distinct landed commit. -/
theorem landStack_cas_prevents_concurrent_double_land (st st1 : HubState)
    (a1 a2 : Actor) (repo : Repo) (baseC land1 land2 : CommitId)
    (hrepo : st.repos repo.id = some repo)
    (hland1 : landStack st a1 repo.id baseC land1 = some st1)
    (hne : land1 ≠ baseC) :
    landStack st1 a2 repo.id baseC land2 = none := by
  unfold landStack at hland1
  rw [hrepo] at hland1
  dsimp only at hland1
  cases hrole : resolveRole st repo a1 with
  | none => rw [hrole] at hland1; cases hland1
  | some r =>
    rw [hrole] at hland1
    cases r with
    | contributor => cases hland1
    | viewer => cases hland1
    | maintainer =>
      dsimp only at hland1
      split at hland1
      · cases hland1
      · injection hland1 with h_eq
        subst h_eq
        unfold landStack
        dsimp only
        rw [hrepo]
        dsimp only
        cases resolveRole { repos := st.repos, acls := st.acls, refs := fun r rf => if r == repo.id && rf == repo.defaultBranch then some land1 else st.refs r rf, blobScopes := st.blobScopes, sandboxes := st.sandboxes } repo a2 with
        | none => rfl
        | some r2 =>
          cases r2 with
          | contributor => rfl
          | viewer => rfl
          | maintainer =>
            simp [hne]

/-- Theorem 16: If the underlying `commit` fails (e.g. CAS conflict or ACL rejection), `commitWithBlobs`
    fails cleanly with `none` and grants zero destination repo blob scopes. -/
theorem commitWithBlobs_commit_failure_returns_none (st : HubState) (actor : Actor)
    (repoId : RepoId) (ref : RefName) (exp : Option CommitId) (newC : CommitId)
    (blobs : List BlobHash)
    (hfail : commit st actor repoId ref exp newC = none) :
    commitWithBlobs st actor repoId ref exp newC blobs = none := by
  unfold commitWithBlobs
  split
  · rfl
  · rw [hfail]

end HubFormal
