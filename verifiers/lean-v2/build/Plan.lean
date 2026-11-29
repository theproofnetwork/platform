/- The packages of a Lake workspace, what they need and which modules of them a module imports. -/
import Lake
import Lake.Load
import Lake.Build.Run
open Lake Lean System

def configOpts (opts : NameMap String) : Json :=
  Json.mkObj <| opts.foldl (fun l k v => (k.toString (escape := false), Json.str v) :: l) []

/-- How Lake would compile the root package's modules that `mod` needs, so that `compile.py` can call `lean`
itself (#22), and in `lake` why Lake is needed instead: whatever it would do beyond calling `lean`. -/
def own (ws : Workspace) (mod : Lake.Module) (imports : Array Lake.Module) : FetchM Json := do
  let isOwn (m : Lake.Module) := m.pkg.wsIdx == ws.root.wsIdx
  let rel (m : Lake.Module) (p : FilePath) := toJson (relPathFrom m.pkg.dir p).toString
  let mut lake : Array String := #[]
  let mut mods := #[]
  unless ws.root.extraDepTargets.isEmpty && ws.root.externLibs.isEmpty do
    lake := lake.push "the package has extra targets or external libraries"
  for m in imports.push mod do
    if m.shouldPrecompile then
      lake := lake.push s!"{m.name} is precompiled"
    -- Lake would have to tell them apart. Every import a package has is one of these modules.
    if (ws.findModules m.name).size > 1 && lake.size < 20 then
      lake := lake.push s!"more than one package has {m.name}"
    unless isOwn m do continue
    let input ← (← m.input.fetch).await
    if input.header.isModule then
      lake := lake.push s!"{m.name} uses the module system"
    let lib := m.lib
    unless lib.extraDepTargets.isEmpty && lib.config.needs.isEmpty && lib.dynlibs.isEmpty && lib.plugins.isEmpty do
      lake := lake.push s!"the library of {m.name} needs other targets, shared libraries or plugins"
    let trans ← (← m.transImports.fetch).await
    mods := mods.push <| Json.mkObj [
      ("name", toJson m.name), ("src", rel m m.leanFile), ("olean", rel m m.oleanFile), ("ilean", rel m m.ileanFile),
      ("c", rel m m.cFile), ("setup", rel m m.setupFile), ("trace", rel m m.traceFile),
      ("args", toJson (m.weakLeanArgs ++ m.leanArgs)), ("options", toJson m.leanOptions), ("package", toJson m.pkg.id?),
      -- Transitively, also through other packages: each is compiled after these.
      ("imports", toJson ((trans.filter isOwn).map (·.name)))]
  -- In Lake's order: the first that has a module wins. `null` is the root package.
  let leanPath := ws.packages.reverse.map fun p =>
    Json.arr #[if p.wsIdx == ws.root.wsIdx then Json.null else toJson (p.baseName.toString (escape := false)),
               toJson (relPathFrom p.dir p.leanLibDir).toString]
  return Json.mkObj [("modules", Json.arr mods), ("leanPath", Json.arr leanPath), ("lake", toJson lake)]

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
  let (imports, ownPlan) ← ws.runBuild (cfg := {out := .stderr}) do
    let imports ← (← mod.transImports.fetch).await
    return Job.pure (kind := .anonymous) (imports, ← own ws mod imports)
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
  IO.FS.writeFile out (Json.mkObj [("packages", Json.arr pkgs), ("own", ownPlan)]).compress
  return 0
