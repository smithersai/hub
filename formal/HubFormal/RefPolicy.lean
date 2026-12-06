namespace HubFormal

inductive Role where
  | maintainer
  | contributor
  | viewer
  deriving DecidableEq, Repr

def canWriteRef (actor : String) (role : Role) (branch ref : String) : Bool :=
  if role == .maintainer then true
  else if ref == branch || ref == "refs/heads/" ++ branch then false
  else if ref.startsWith "stacks/" then ref.startsWith ("stacks/" ++ actor ++ "/")
  else role == .contributor

theorem qualified_default_protected (actor branch : String) (role : Role) :
    canWriteRef actor role branch ("refs/heads/" ++ branch) = true ↔ role = .maintainer := by
  cases role <;> simp [canWriteRef]

end HubFormal
