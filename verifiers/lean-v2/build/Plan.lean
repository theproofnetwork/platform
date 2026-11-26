/- The packages of a Lake workspace, what they need and which modules of them a module imports. -/
import Lake
import Lake.Load
import Lake.Build.Run
open Lake Lean System

def configOpts (opts : NameMap String) : Json :=
  Json.mkObj <| opts.foldl (fun l k v => (k.toString (escape := false), Json.str v) :: l) []

/-- `Plan.lean <workspace> <overrides> <module> <output>` -/
def main (args : List String) : IO UInt32 := do
  let [dir, overrides, modName, out] := args | IO.eprintln "usage"; return 2
  let some lean ← findLeanInstall? | IO.eprintln "no Lean"; return 2
  let env ← match ← (Env.compute (LakeInstall.ofLean lean) lean none).toBaseIO with
    | .ok env => pure env
    | .error e => IO.eprintln e; return 2
  let config : LoadConfig :=
    { lakeEnv := env, wsDir := ← IO.FS.realPath dir, packageOverrides := ← Manifest.loadEntries overrides }
  let some ws ← (loadWorkspace config).toBaseIO {} | return 1
  let name := modName.toName
  let some mod := ws.root.findModule? name | IO.eprintln s!"no module {modName}"; return 1
  let imports ← ws.runBuild (cfg := {out := .stderr}) mod.transImports.fetch
  let mut pkgs := #[]
  for pkg in ws.packages do
    if pkg.wsIdx == ws.root.wsIdx then continue
    -- The options are those of whoever required the package first, as in Lake itself.
    let opts := ws.packages.findSome? fun p => p.depConfigs.findSome? fun d =>
      if d.name == pkg.baseName then some d.opts else none
    let mods := imports.filter (·.pkg.wsIdx == pkg.wsIdx)
    pkgs := pkgs.push <| Json.mkObj [
      ("name", toJson (pkg.baseName.toString (escape := false))),
      ("needs", toJson <| pkg.depPkgs.map (·.baseName.toString (escape := false))),
      ("opts", configOpts (opts.getD {})),
      ("config", toJson (relPathFrom pkg.dir pkg.configFile).toString),
      ("modules", Json.arr <| mods.map fun m =>
        Json.arr #[toJson (m.name.toString (escape := false)), toJson (relPathFrom pkg.dir m.oleanFile).toString])]
  IO.FS.writeFile out (Json.mkObj [("packages", Json.arr pkgs)]).compress
  return 0
