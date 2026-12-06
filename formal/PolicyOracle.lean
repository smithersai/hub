import HubFormal.RefPolicy

def main : IO Unit := do
  let input ← IO.getStdin
  repeat
    let line ← input.getLine
    if line.isEmpty then break
    match line.trimAscii.toString.splitOn "\t" with
    | [actor, name, branch, ref] =>
      let role ← match name with
        | "maintainer" => pure HubFormal.Role.maintainer
        | "contributor" => pure HubFormal.Role.contributor
        | "viewer" => pure HubFormal.Role.viewer
        | _ => throw (IO.userError "invalid role")
      IO.println (HubFormal.canWriteRef actor role branch ref)
    | _ => throw (IO.userError "invalid policy vector")
