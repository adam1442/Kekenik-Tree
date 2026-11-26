import { evaluateCurve } from '@/contracts/curve';
import type { NodeContext, NodeInputs, NodeOutputs } from '@/contracts/nodes';
import { getBool, getNumber, type NodeParams } from '@/contracts/params';
import { emptySkeleton, type Skeleton } from '@/contracts/skeleton';
import { clamp, deg2rad } from '@/core/math';
import { atSite, sampleVariance } from '@/graph/engine/seeds';
import { alignedNormal, randomUpRoll, startAngleFromDegrees, unifiedStartRoll } from '@/generators/spine';
import { InstanceScope, type InstanceHandle } from '@/instances/scope';
import { emitStructureOutput, extractParentSkeleton, extractParentSkin, extractParentTable, isGeneratorActive, MAX_BRANCHES_PER_NODE } from './common';
import { createInstanceConfigResolver } from './instanceSupport';
import { tiltContinuation } from './pieceSupport';
import { generateChildPlacements } from './distribution';
import { createGenerationEnv, sampledSink } from './generationEnv';
import {
  buildChildInitialFrame,
  orthonormalNormal,
  prepareParentBranch,
  rotateAroundAxis,
  sampleParentBranch,
  v3Add,
  v3Cross,
  v3Norm,
  v3Scale,
  type Vec3,
} from './frames';
import { evaluateRootLevel, extractPlacement, type RootLevelKind } from './rootLevel';
import { StructureSkeletonBuilder } from './skeletonBuild';
import { compileSpineConfig, growSpineIntoBuilder, newSpineNotes, reportSpineNotes, type CompiledSpineConfig } from './spine';
import { EXTENSION_SLOT_BASE } from '@/generators/common/extend';
import { checkExtensionDepth } from '@/generators/split/selectOpenEnds';
import { extensionAreaRadiusFactor, fermatBases, usesVirtualSplit, type ExtensionBase } from '@/generators/split/extensionGroup';
import { SUB_LEVEL_ATTR } from '@/generators/skin';
import { WIND_HOST_ATTR } from '@/geometry/windAttributes';
import {
  EXTENSION_ATTR,
  EXTENSION_DISPLACE_ATTR,
  EXTENSION_SMOOTH_ATTR,
  SPLIT_ATTR,
  SPLIT_EXPAND_ATTR,
  SPINE_ORIGIN_ATTR,
  SPLIT_SMOOTH_INNER_ATTR,
  SPLIT_SHAPE_ATTRS,
  SPLIT_SMOOTH_OUTER_ATTR,
} from '@/generators/split';
import { createWeldLevel, readWeldConfig, reportWeldFailures, WELD_ATTR, WELD_SELF_ATTR, weldChild } from './weldApply';
import type { ParentSkin } from '@/generators/weld';
import { createFusedParents, endRingSides } from './fusedParent';

function evalParentCurve(params: NodeParams, id: string, u: number, fallback = 1): number {
  const c = params[id]?.curve;
  return c ? evaluateCurve(c, u) : fallback;
}

function growOneLevel(
  parentSk: Skeleton,
  cfg: CompiledSpineConfig,
  params: NodeParams,
  ctx: NodeContext,
  levelIndex: number,
  maxGeneration: number,
  maxTotalRemaining: number,
  scope: InstanceScope,
  cfgFor: (h: InstanceHandle) => CompiledSpineConfig,
  skin: ParentSkin | undefined,
): Skeleton {
  if (parentSk.count === 0 || parentSk.branches.length === 0 || maxTotalRemaining <= 0) {
    return emptySkeleton();
  }

  const alignBool = getBool(params, 'align', false);
  const effectiveAlignment = alignBool ? Math.max(0.75, cfg.alignment) : cfg.alignment;
  // Sub-levels inside a single Branch node scale down length & count organically
  const subScale = levelIndex === 0 ? 1 : Math.pow(0.62, levelIndex);

  const builder = new StructureSkeletonBuilder(Math.min(65536, Math.max(512, parentSk.branches.length * 32)));
  const notes = newSpineNotes();
  const env = createGenerationEnv(ctx, params, parentSk);
  const weldLevel = createWeldLevel(readWeldConfig(params), parentSk, levelIndex > 0, skin);
  // A split is one logical spine: ordinary children use the parent's true tube only, the fused halves are open ends for Extend parent
  const fused = createFusedParents(parentSk);
  let written = 0;
  let depthReported = false;

  for (let bi = 0; bi < parentSk.branches.length && written < maxTotalRemaining; bi++) {
    if ((bi & 31) === 0) ctx.cancel.throwIfCancelled();
    const pb = parentSk.branches[bi]!;
    if (pb.count < 2) continue;

    const childGen = pb.generation + 1;
    if (childGen > maxGeneration) continue;

    const prep = fused.prepare(pb, prepareParentBranch(parentSk, pb));
    const branchRng = ctx.rng.fork(`lvl:${levelIndex}:pb:${pb.id}`);
    const isHalf = fused.halves.has(pb.id);
    const placements = generateChildPlacements(prep, params, branchRng, ctx.lod, maxTotalRemaining - written, env).filter((p) => !isHalf || p.isExtension);
    const extensionCount = placements.reduce((n, p) => n + (p.isExtension ? 1 : 0), 0);
    // Several extensions on one open end: Count 2 is a virtual split (one fused stub, two halves); Count 3+ start on a Fermat spiral
    let groupBases: ExtensionBase[] | null = null;

    for (let pi = 0; pi < placements.length && written < maxTotalRemaining; pi++) {
      if ((pi & 127) === 0) ctx.cancel.throwIfCancelled();
      const pl = placements[pi]!;
      if (pl.isExtension) {
        const depth = checkExtensionDepth(childGen);
        if (!depth.ok) {
          if (!depthReported) ctx.logger.error(depth.message ?? 'Extend parent chain is too deep.');
          depthReported = true;
          continue;
        }
      }
      const extIndex = pl.isExtension ? Math.max(0, pl.slotIndex - EXTENSION_SLOT_BASE) : 0;
      const pairMode = pl.isExtension && usesVirtualSplit(extensionCount) && pl.u >= 0.5;
      // The second extension of a virtual split is the other half of the first one's fork
      if (pairMode && extIndex > 0) continue;
      const childRng = atSite(branchRng.fork(`ch:${pl.slotIndex}`), pl.u, pb.id, ctx.seed);
      const inst = scope.spawn({ parentBranch: pb.id, index: pl.slotIndex, level: levelIndex, baseU: pl.u, extension: pl.isExtension }, builder);
      if (inst.pruned) continue;
      const icfg = cfgFor(inst);
      const u = pl.isExtension ? pl.u : clamp(pl.u + inst.positionOffset, 0, 1);
      const sample = sampleParentBranch(prep, u);

      const spreadDeg = pl.isExtension
        ? 0
        : sampleVariance(childRng.fork('spr'), icfg.spreadDeg, icfg.spreadVar) * evalParentCurve(inst.params, 'spread', u, 1);
      const startRollDeg = unifiedStartRoll(
        sampleVariance(childRng.fork('srl'), icfg.startRollDeg, icfg.startRollVar, 45) * evalParentCurve(inst.params, 'startRoll', u, 1),
        pl.side ?? 0,
        icfg.unify,
      );
      // Extensions continue the parent's direction: no pitch
      const pitchDeg = pl.isExtension
        ? 0
        : sampleVariance(childRng.fork('pit'), icfg.pitchDeg, icfg.pitchVar, 30) * evalParentCurve(inst.params, 'pitch', u, 1);

      const start = buildChildInitialFrame(
        { tangent: sample.tangent, normal: sample.normal, binormal: sample.binormal },
        {
          azimuthRad: pl.azimuthRad + (pl.isExtension ? 0 : inst.rotationOffsetRad),
          spreadRad: startAngleFromDegrees(spreadDeg),
          startRollRad: deg2rad(startRollDeg),
          pitchRad: deg2rad(pitchDeg),
        },
      );
      // Orientation order: random up -> Alignment (towards world up) -> Roll
      const upRoll = randomUpRoll(branchRng.fork(`up:${pl.groupIndex ?? pl.slotIndex}`), childRng.fork('up'), icfg.unify);
      const aligned = alignedNormal(start.tangent, start.normal, effectiveAlignment, upRoll);
      const rolled = orthonormalNormal(start.tangent, rotateAroundAxis(aligned, start.tangent, deg2rad(icfg.spineRollDeg + inst.rollOffsetDeg)));
      let frame = { tangent: start.tangent, normal: rolled, binormal: v3Norm(v3Cross(start.tangent, rolled), [0, 1, 0]) };
      if (pl.isExtension) {
        // An extension IS the open end: tangent and frame are the end's own (Bottom: the synthetic end at the base, pointing back
        // out along -tangent with the normal kept and the binormal flipped). No Alignment / Roll / Start roll on top.
        const bottom = u < 0.5;
        const t: Vec3 = bottom ? [-sample.tangent[0], -sample.tangent[1], -sample.tangent[2]] : sample.tangent;
        const n = orthonormalNormal(t, sample.normal);
        // A continuation has no azimuth around its parent: the rotation edit tilts its start direction
        frame = tiltContinuation({ tangent: t, normal: n, binormal: v3Norm(v3Cross(t, n), [0, 1, 0]) }, inst.rotationOffsetRad);
      }

      let origin: Vec3 = sample.position;
      if (icfg.weldStart && !pl.isExtension) {
        const ca = Math.cos(pl.azimuthRad);
        const sa = Math.sin(pl.azimuthRad);
        const radial = v3Norm([
          sample.normal[0] * ca + sample.binormal[0] * sa,
          sample.normal[1] * ca + sample.binormal[1] * sa,
          sample.normal[2] * ca + sample.binormal[2] * sa,
        ]);
        origin = v3Add(origin, v3Scale(radial, sample.radius));
      }
      const sink = sampledSink(params, childRng);
      if (!pl.isExtension && Math.abs(sink) > 1e-5) {
        origin = v3Add(origin, v3Scale(frame.tangent, -sink));
      }

      // Count >= 3: each extension starts on its own Fermat-spiral point inside the end disc, with the radius of the area rule
      let extRadiusScale = inst.radiusScale;
      let extAzimuth = pl.azimuthRad;
      if (pl.isExtension && extensionCount >= 2 && !pairMode) {
        extRadiusScale *= extensionAreaRadiusFactor(extensionCount, icfg.splits.settings.areaExponent);
        groupBases ??= fermatBases(extensionCount, sample.radius, branchRng.fork('extGroup'), pl.azimuthRad - (extIndex / extensionCount) * Math.PI * 2);
        const base = groupBases[Math.min(extIndex, groupBases.length - 1)];
        if (base) {
          origin = v3Add(origin, v3Add(v3Scale(frame.normal, base.x), v3Scale(frame.binormal, base.y)));
          extAzimuth = base.azimuth;
        }
      }

      const levelCfg = subScale === 1 ? icfg : { ...icfg, lengthBase: Math.max(0.02, icfg.lengthBase * subScale) };
      const firstBranch = builder.branchCount;
      const grown = growSpineIntoBuilder(
        levelCfg,
        {
          parentBranch: pb.id,
          parentPoint: sample.parentPoint,
          generation: childGen,
          origin,
          initialFrame: frame,
          parentTangent: sample.tangent,
          parentU: u,
          parentLength: prep.arcLength,
          parentRadius: sample.radius,
          hasParent: true,
          isExtension: pl.isExtension,
          lengthScale: inst.lengthScale * (pl.isExtension ? icfg.extension.lengthScale : 1),
          ...(pl.isExtension ? { extensionIndex: extIndex, extensionCount: pairMode ? 1 : extensionCount, extensionAzimuth: extAzimuth, ...(pairMode ? { extensionPair: true } : {}) } : {}),
          radiusScale: extRadiusScale,
          side: pl.side,
          parentLengthSegments: Math.max(0, pb.count - 1),
          parentRadialSegments: endRingSides(parentSk.attributes.get('radialSides')?.[pb.start] ?? 0, isHalf),
          notes,
          pieces: { scope, owner: inst },
        },
        childRng,
        builder,
        ctx.cancel,
      );
      written += grown;
      if (weldLevel && grown > 0 && !pl.isExtension) {
        written -= weldChild(weldLevel, builder, { firstBranch, prep, position: sample.position, parentPoint: sample.parentPoint });
      }
      scope.finish(inst, builder);
    }
  }

  reportSpineNotes(ctx.logger, notes);
  reportWeldFailures(weldLevel, ctx.logger);
  return builder.build();
}

function mergeSkeletons(levels: readonly Skeleton[]): Skeleton {
  if (levels.length === 0) return emptySkeleton();
  if (levels.length === 1) return levels[0]!;

  let totalPoints = 0;
  for (const sk of levels) totalPoints += sk.count;
  if (totalPoints === 0) return emptySkeleton();

  const builder = new StructureSkeletonBuilder(totalPoints);
  let prevPointOffset = 0;
  let prevBranchOffset = 0;

  for (let li = 0; li < levels.length; li++) {
    const sk = levels[li]!;
    const nx = sk.attributes.get('rmfNormalX');
    const ny = sk.attributes.get('rmfNormalY');
    const nz = sk.attributes.get('rmfNormalZ');
    const tw = sk.attributes.get('twist');
    const sd = sk.attributes.get('side');
    const rs = sk.attributes.get('radialSides');
    const oe = sk.attributes.get('openEnd');
    const splitInfo = sk.attributes.get(SPLIT_ATTR);
    const extInfo = sk.attributes.get(EXTENSION_ATTR);
    const extSmooth = sk.attributes.get(EXTENSION_SMOOTH_ATTR);
    const extDisplace = sk.attributes.get(EXTENSION_DISPLACE_ATTR);
    const splitExpand = sk.attributes.get(SPLIT_EXPAND_ATTR);
    const spineOrigin = sk.attributes.get(SPINE_ORIGIN_ATTR);
    const windHost = sk.attributes.get(WIND_HOST_ATTR);
    const splitInner = sk.attributes.get(SPLIT_SMOOTH_INNER_ATTR);
    const splitOuter = sk.attributes.get(SPLIT_SMOOTH_OUTER_ATTR);
    const splitShape = SPLIT_SHAPE_ATTRS.map((d) => [d.attr, sk.attributes.get(d.attr)] as const);
    const wl = sk.attributes.get(WELD_ATTR);
    const ws = sk.attributes.get(WELD_SELF_ATTR);
    const curPointOffset = builder.pointCount;
    const curBranchOffset = builder.branchCount;

    for (const b of sk.branches) {
      const pos = sk.position.subarray(b.start * 3, (b.start + b.count) * 3);
      const rad = sk.radius.subarray(b.start, b.start + b.count);
      const ages = sk.age.subarray(b.start, b.start + b.count);
      const twists = tw ? tw.subarray(b.start, b.start + b.count) : undefined;
      const hint: Vec3 | undefined =
        nx && ny && nz ? [nx[b.start] as number, ny[b.start] as number, nz[b.start] as number] : undefined;

      // Level 0 references the external upstream node's skeleton; deeper sub-levels reference the previous level inside this merged skeleton
      const parentBranch = li === 0 ? b.parentBranch : b.parentBranch >= 0 ? prevBranchOffset + b.parentBranch : -1;
      const parentPoint = li === 0 ? b.parentPoint : b.parentPoint >= 0 ? prevPointOffset + b.parentPoint : -1;

      const added = builder.addPolylineBranch({
        parentBranch,
        parentPoint,
        generation: b.generation,
        count: b.count,
        positions: pos,
        radii: rad,
        ages,
        twists,
        initialNormalHint: hint,
        ...(sd && (sd[b.start] as number) !== 0 ? { side: sd[b.start] as number } : {}),
        ...(rs && (rs[b.start] as number) > 0 ? { radialSides: rs[b.start] as number } : {}),
        ...(oe ? { openEnd: (oe[b.start] as number) > 0 } : {}),
      });
      if (added.branchId >= 0 && li > 0) builder.setBranchExtra(added.branchId, SUB_LEVEL_ATTR, 1);
      if (added.branchId >= 0) {
        for (const [attr, arr] of [[SPLIT_ATTR, splitInfo], [EXTENSION_ATTR, extInfo], [EXTENSION_SMOOTH_ATTR, extSmooth], [EXTENSION_DISPLACE_ATTR, extDisplace], [SPLIT_EXPAND_ATTR, splitExpand], [SPLIT_SMOOTH_INNER_ATTR, splitInner], [SPLIT_SMOOTH_OUTER_ATTR, splitOuter], [SPINE_ORIGIN_ATTR, spineOrigin], [WIND_HOST_ATTR, windHost], ...splitShape] as const) {
          const v = arr ? (arr[b.start] as number) : 0;
          if (v !== 0) builder.setBranchExtra(added.branchId, attr, v);
        }
      }
      if (added.branchId >= 0 && wl && (wl[b.start] as number) > 0) {
        builder.setBranchExtra(added.branchId, WELD_ATTR, wl[b.start] as number);
        if (ws && (ws[b.start] as number) > 0) builder.setBranchExtra(added.branchId, WELD_SELF_ATTR, 1);
      }
    }

    prevPointOffset = curPointOffset;
    prevBranchOffset = curBranchOffset;
  }

  return builder.build();
}

/**
 * Branch generator (`generator.branch`): grows primary, secondary, or recursive sub-branches
 * along its upstream parent skeleton.
 */
export function evaluateBranch(ctx: NodeContext, inputs: NodeInputs, params: NodeParams, rootKind: RootLevelKind = 'branch'): NodeOutputs {
  const parent = extractParentSkeleton(inputs);
  if (!isGeneratorActive(params, ctx.lod)) {
    return emitStructureOutput(emptySkeleton(), params, ctx.lod, 'bark', 0);
  }
  if (parent.count === 0) {
    // Connected straight to the Tree node: first-generation instances inside the placement disc.
    const placement = extractPlacement(inputs);
    if (!placement) return emitStructureOutput(emptySkeleton(), params, ctx.lod, 'bark', 0);
    return evaluateRootLevel(ctx, inputs, params, rootKind, placement);
  }

  const cfg = compileSpineConfig(params, inputs, ctx.lod, ctx.seed, false);
  const subGenerations = Math.max(1, Math.min(5, Math.round(getNumber(params, 'generations', 1))));
  const maxGeneration = Math.max(1, Math.round(getNumber(params, 'maxGeneration', 8)));

  const levels: Skeleton[] = [];
  const scope = new InstanceScope(ctx.nodeId, params, extractParentTable(inputs));
  const cfgFor = createInstanceConfigResolver(cfg, (p) => compileSpineConfig(p, inputs, ctx.lod, ctx.seed, false));
  let currentParent = parent;
  let remaining = MAX_BRANCHES_PER_NODE;

  for (let lvl = 0; lvl < subGenerations && remaining > 0; lvl++) {
    const sk = growOneLevel(currentParent, cfg, params, ctx, lvl, maxGeneration, remaining, scope, cfgFor, extractParentSkin(inputs));
    if (sk.branches.length === 0) break;
    levels.push(sk);
    remaining -= sk.branches.length;
    currentParent = sk;
  }

  const merged = mergeSkeletons(levels);
  const table = scope.table(levels.map((sk) => ({ branches: sk.branches.length, points: sk.count })));
  return emitStructureOutput(merged, params, ctx.lod, 'bark', undefined, parent, ctx.seed, inputs, table);
}
