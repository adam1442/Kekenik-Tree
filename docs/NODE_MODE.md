# Node mode

Toolbar **Mode → Node** (or the second icon in the Properties header) edits **one generated instance** (a trunk, a
branch with the split daughters it produced, a spine) while everything else stays procedural. **Generator** edits the
global parameters; **Freehand** is a stub (button stays, tooltip + status message "Freehand mode is not available yet").

## Instance identity
`InstanceKey = FNV-1a(generatorNodeId, parentInstanceKey, indexInParent, subLevel)` (`src/instances/keys.ts`).
It contains no parameter value, so changing Length, Gravity, ... keeps every key. The key changes only when the
generator, the parent instance or the placement slot changes. Every generator that grows spines through
`InstanceScope` (`src/instances/scope.ts`: Trunk, Branch, Spine, Root, first-generation Trunk / Spine / Root on the Tree
disc) emits an `InstanceTable` next to its skeleton (`StructureData.instances`, `SceneSkeleton.instances`).

Every piece a generator produces is a row, so it can be picked, highlighted, edited and deleted on its own:

| `kind` | row | key | owner generator |
|---|---|---|---|
| `Ordinary` (0) | a spawn: first generation on the Tree disc (Trunk / Spine / Root) or a child of a parent instance | `instanceKey(node, parentKey, slot, level)` (unchanged since K06, old `__overrides` keep working) | the generator that spawned it |
| `Half` (1) | one side of a split (Side 1 / Side 2 = slot 1 / 2; a split inside an extension gives halves of that extension) | `pieceKey(node, splittingSpineKey, Half, side)` | the generator that grew the splitting spine |
| `Extension` (2) | a spine that continues an open end (Extend parent; chains of extensions; the continuations of a virtual split) | on a half: `pieceKey(node, halfKey, Extension, slot)` (the two halves share slot numbers, the half tells them apart); on any other end: the ordinary formula, so stored overrides still match | the generator that extends |

`pieceKey` hashes a `piece` marker and the kind on top of the ordinary inputs, so pieces never collide with ordinary
children. The parent of a half is the splitting spine, the parent of an extension of a half is that half (a row of the
parent node's table). Table rows of nested pieces: a spine that splits keeps its own branch range spanning its halves,
`branchToInstance` names the innermost row of each branch (the picker and the spine overlay use it, so a hover or a
pick only touches that piece).

| array | meaning |
|---|---|
| `key`, `parentKey`, `index` | identity, parent key, placement slot (a half: its side) |
| `kind`, `ownerKey` | row kind; the parent key older versions recorded (the splitting spine for a half and for an extension on a half), used to re-anchor old orphans |
| `parentInstance`, `parentBranch` | row of the parent (this table for halves / pair extensions / sub-levels, the parent node's table otherwise) / branch id in the skeleton that row indexes |
| `branchStart/Count`, `pointStart/Count` | skeleton ranges owned by the instance |
| `baseU` | procedural position along the parent (before overrides) |
| `flags` | bit 0 hidden, bit 1 pruned piece (a pruned half stays in the table) |
| `bounds` | min/max xyz (after forces), used by picking |
| `branchToInstance` | skeleton branch -> row |
| `pruned` | keys of pruned instances (no row) |

Mesh triangle ranges are **not** tracked (the tube mesher merges all branches): picking refines against skeleton
capsules instead of triangles.

## Overrides
```
InstanceOverride { key, anchor?{parentKey,index}, params: Record<paramId,{mode:'set'|'offset'|'scale', value}>,
                   transform?{positionAlongParent, rotation, roll, lengthScale, radiusScale}, hidden?, pruned? }
```
Stored on the generator node as the reserved param `__overrides` (JSON string `{v:1, items:[...]}`; bare arrays of
v0 are migrated, malformed items dropped). Because it is a normal param, save/load, undo/redo, dirty tracking, the param
hash and the engine cache key need no special cases.

Applied **inside the generator, before growth** (so children follow the modified parent):
* `params` overrides: the instance's params are patched and the spine config recompiled (cached per override signature).
* `transform`: position offset (clamped 0..1), rotation (azimuth around the parent axis), roll, `lengthScale`,
  `radiusScale` (passed to `growSpineIntoBuilder` via `SpineSpawnSpec`).
* `pruned`: the instance is not grown (children vanish); `hidden`: grown but skipped by the tube mesher and by the overlays.
* **Halves** (`Half`): the fork plan owns position, length and bend, so only two edits exist: `transform.rotation`
  opens / closes that side (degrees added to Side 1 / Side 2 spread, `applyHalfEdits`) and `transform.radiusScale`
  multiplies its Expand. The open ends of a fork stay where they are; the path of the half between them changes.
  Param overrides of a half are not read. **Prune** keeps the crotch (the fork must stay one manifold skin): the half
  becomes its closed stub (the open end gets the usual dome), its extensions are not grown (`FLAG_PRUNED` makes every
  descendant, also in other nodes, inherit the prune) and it stays pruned when parameters change. Hide removes the
  whole fork from the mesh (the mesher needs both halves).
* **Extensions** (`Extension`): an ordinary spine config + transform, minus everything that only makes sense on a parent:
  no position along parent, no azimuth. `transform.rotation` tilts the start direction (`tiltContinuation`), `lengthScale`
  / `radiusScale` / `roll` and param offsets (gravity ...) work as for any instance. Children follow the edited piece.

Orphans (instances that no longer exist, e.g. `Number` was reduced) are **listed, never applied elsewhere**:
Properties → Node bar shows "n orphaned overrides" with **Re-anchor** (moves each to the nearest free slot of the same
parent and the same kind, max 2 slots away; `reanchorOverrides`; a parent matches by `parentKey` or by `ownerKey`, so an
extension override saved before halves had rows finds the extension of a half again) and **Discard**. The anchor of a
piece stores its `kind`.

All writes go through `OverrideEditor` (`src/instances/editor.ts`) = `graph.setParam(.., merge)`; a drag merges into one
undo step, `commit()` seals it.

## Gizmo handle -> parameter mapping
Registered per node type with `registerNodeModeMapping(nodeType, mapping)` (`src/instances/mappings.ts`); `null` hides a
handle; a function can depend on `{rootLevel}`.

| Handle (look) | Trunk (on Tree disc) | Trunk (on parent) | Branch / Spine / Root |
|---|---|---|---|
| **Position** (orange disc at the base, slides along the parent spine) | hidden | `transform.positionAlongParent` | `transform.positionAlongParent` |
| **Rotation** (orange arc around the parent axis) | `transform.rotation` | `transform.rotation` | `transform.rotation` |
| **Angle** (large arc between parent axis and branch) | param `lean` (offset) | param `spread` (offset) | param `spread` (Start angle, offset) |
| **Roll** (small arc around the branch axis) | `transform.roll` | `transform.roll` | `transform.roll` |
| **Length** (yellow tip disc) | `transform.lengthScale` | same | same |
| **Bend** (knob at 55 % of the branch, drag up/down) | param `curvature` (offset) | same | param `gravity` (offset, -2 per branch length) |
| Radius | Properties panel (`radius` param or `transform.radiusScale`) | | |

Pieces replace some rows (`resolveHandle(nodeType, handle, {rootLevel, kind})`):

| Handle | Half | Extension |
|---|---|---|
| Position / Rotation / Roll / Length / Bend | hidden | Position and Rotation hidden (a continuation has no slot or azimuth); Roll, Length, Bend as the node |
| Angle | `transform.rotation` = opening angle of that side | `transform.rotation` = tilt of the start direction |
| Radius | `transform.radiusScale` (Expand of that side) | `transform.radiusScale` |

Modifiers: **Shift** snaps (5° angles, 0.05 length ratio, 0.02 position); a numeric readout follows the cursor.
Gizmo size is constant in pixels; arcs are drawn depth-tested plus a faint always-visible ghost.
Local/World space: only the local frame exists; the Gizmo toolbar space switch is not implemented yet.

## Picking and navigation
Click = pick (broad phase over per-instance AABBs, refine against skeleton capsules with a 6 px tolerance;
120 000 instances pick in a few ms), hover highlights the spine in light pink, **Shift** adds, **Ctrl** toggles,
**Alt+drag** = marquee, **Esc** clears, **↑** selects the parent instance, **↓** the children (halves and extensions
included: trunk → halves → extensions of each half → ...), **H** hide, **Del** prune. Halves and extensions are refined
on their own skeleton capsules (a spine that splits never claims the capsules of its halves); pruned and hidden rows are
skipped. Selecting an instance selects its generator node in the Generation panel (a half selects the generator that
grew the splitting spine, an extension the generator that extends); hidden instances and disabled / bypassed
nodes are not pickable; the View mode has no influence on picking.
