import { evaluateCurve } from '@/contracts/curve';
import type { NodeContext, NodeInputs, NodeOutputs } from '@/contracts/nodes';
import { getNumber, getString, type NodeParams } from '@/contracts/params';
import { emptySkeleton } from '@/contracts/skeleton';
import { markSkeletonWindStatic } from '@/geometry/windAttributes';
import { clamp, deg2rad } from '@/core/math';
import { atSite, sampleVariance } from '@/graph/engine/seeds';
import { InstanceScope } from '@/instances/scope';
import { emitStructureOutput as emitStructure, extractParentSkeleton, extractParentSkin, extractParentTable, isGeneratorActive, MAX_BRANCHES_PER_NODE } from './common';
import { generateChildPlacements, GOLDEN_ANGLE_RAD } from './distribution';
import { createGenerationEnv } from './generationEnv';
import { createInstanceConfigResolver } from './instanceSupport';
import { tiltContinuation } from './pieceSupport';
import {
  buildChildInitialFrame,
  orthonormalNormal,
  prepareParentBranch,
  sampleParentBranch,
  v3Add,
  v3Cross,
  v3Norm,
  v3Scale,
  type Frame3,
  type Vec3,
} from './frames';
import { StructureSkeletonBuilder } from './skeletonBuild';
import { compileSpineConfig, growSpineIntoBuilder, newSpineNotes, reportSpineNotes } from './spine';
import { EXTENSION_SLOT_BASE } from '@/generators/common/extend';
import { checkExtensionDepth, isGroundBase, SPINE_ORIGIN_ATTR, spineOriginName } from '@/generators/split';
import { createWeldLevel, readWeldConfig, reportWeldFailures, weldChild } from './weldApply';

function evalParentCurve(params: NodeParams, id: string, u: number, fallback = 1): number {
  const c = params[id]?.curve;
  return c ? evaluateCurve(c, u) : fallback;
}

/** Root systems live under the ground: their wind channels are all zero so they never move (children inherit this). */
const emitRootOutput: typeof emitStructure = (skeleton, ...rest) => {
  markSkeletonWindStatic(skeleton);
  return emitStructure(skeleton, ...rest);
};

/**
 * Root generator (`generator.root`): grows subterranean / buttress root systems.
 * Works both when parented to a Trunk/Root skeleton (blending smoothly with trunk base flare)
 * and when parented directly to the `Tree` output node at world origin.
 */
export function evaluateRoot(ctx: NodeContext, inputs: NodeInputs, params: NodeParams): NodeOutputs {
  if (!isGeneratorActive(params, ctx.lod)) {
    return emitRootOutput(emptySkeleton(), params, ctx.lod, 'bark', 0);
  }

  const parent = extractParentSkeleton(inputs);
  const cfg = compileSpineConfig(params, inputs, ctx.lod, ctx.seed, true);
  const sink = getNumber(params, 'sink', 0);
  const maxGeneration = Math.max(1, Math.round(getNumber(params, 'maxGeneration', 8)));

  // Case 1: Parented directly to Tree (or empty parent) -> radial roots from ground collar (0, 0, -sink)
  if (parent.count === 0 || parent.branches.length === 0) {
    const mode = getString(params, 'mode', 'absolute');
    const rawCount =
      mode === 'density'
        ? Math.max(1, Math.round(getNumber(params, 'density', 5)))
        : Math.max(0, Math.round(sampleVariance(ctx.rng.fork('rnum'), getNumber(params, 'number', 5), params.number?.variance ?? 0)));

    const rootCount = Math.min(MAX_BRANCHES_PER_NODE, rawCount);
    if (rootCount === 0) {
      return emitRootOutput(emptySkeleton(), params, ctx.lod, 'bark', 0);
    }

    const jumble = clamp(getNumber(params, 'jumble', 0.25), 0, 1);
    const sweep = clamp(getNumber(params, 'sweep', 1), 0.01, 1);
    const groupRoll = getNumber(params, 'roll', 0) * Math.PI + deg2rad(getNumber(params, 'rotationOffset', 0));
    const builder = new StructureSkeletonBuilder(rootCount * (cfg.baseSegments + 4));
    const notes = newSpineNotes();
    const scope = new InstanceScope(ctx.nodeId, params, null);
    const cfgFor = createInstanceConfigResolver(cfg, (p) => compileSpineConfig(p, inputs, ctx.lod, ctx.seed, true));

    for (let k = 0; k < rootCount; k++) {
      if ((k & 63) === 0) ctx.cancel.throwIfCancelled();
      const rootRng = ctx.rng.fork(`groot:${k}`);
      const inst = scope.spawn({ parentBranch: -1, index: k }, builder);
      if (inst.pruned) continue;
      const icfg = cfgFor(inst);
      const az =
        inst.rotationOffsetRad +
        groupRoll +
        (k / rootCount) * Math.PI * 2 * sweep +
        (rootRng.fork('az').next() - 0.5) * jumble * ((Math.PI * 1.3) / Math.max(1, rootCount));

      const diveStartRad = deg2rad(
        clamp(sampleVariance(rootRng.fork('dv'), icfg.rootDiveAngleDeg * 0.45, 0.2, 20), 4, 82),
      );
      const horizFactor = Math.cos(diveStartRad) * Math.max(0.2, icfg.rootSpread);
      const downFactor = -Math.sin(diveStartRad);

      const dir = v3Norm([Math.cos(az) * horizFactor, Math.sin(az) * horizFactor, downFactor], [0, 0, -1]);
      const nrm = orthonormalNormal(dir, [0, 0, 1]);
      const frame: Frame3 = { tangent: dir, normal: nrm, binormal: v3Norm(v3Cross(dir, nrm)) };
      const collarOffset = icfg.radiusBase * 0.6 * icfg.flareBlend;
      const origin: Vec3 = [Math.cos(az) * collarOffset, Math.sin(az) * collarOffset, 0.08 * icfg.flareBlend - sink];

      growSpineIntoBuilder(
        icfg,
        {
          parentBranch: -1,
          parentPoint: -1,
          generation: 0,
          origin,
          initialFrame: frame,
          parentTangent: [0, 0, -1],
          parentU: rootCount > 1 ? k / (rootCount - 1) : 0,
          parentLength: icfg.lengthBase,
          parentRadius: icfg.radiusBase * 1.8,
          hasParent: false,
          isExtension: false,
          lengthScale: inst.lengthScale,
          radiusScale: inst.radiusScale,
          notes,
          pieces: { scope, owner: inst },
        },
        rootRng,
        builder,
        ctx.cancel,
      );
      scope.finish(inst, builder);
    }

    reportSpineNotes(ctx.logger, notes);
    return emitRootOutput(builder.build(), params, ctx.lod, 'bark', undefined, parent, ctx.seed, inputs, scope.table());
  }

  // Case 2: Parented to Trunk or upstream Root skeleton -> grow roots along [first..last] downward & outward
  const builder = new StructureSkeletonBuilder(Math.min(32768, Math.max(256, parent.branches.length * 24)));
  const notes = newSpineNotes();
  let written = 0;
  const env = createGenerationEnv(ctx, params, parent);
  const weldLevel = createWeldLevel(readWeldConfig(params), parent, false, extractParentSkin(inputs));

  const originAttr = parent.attributes.get(SPINE_ORIGIN_ATTR);
  const radialAttr = parent.attributes.get('radialSides');
  // Extensions start exactly on the parent's open end / base ring: no trunk-style flare on top of the parent's radius
  const scope = new InstanceScope(ctx.nodeId, params, extractParentTable(inputs));
  const cfgFor = createInstanceConfigResolver(cfg, (p) => compileSpineConfig(p, inputs, ctx.lod, ctx.seed, true));
  // Roots draw from streams keyed by the ordinal among the primary spines (not by the branch id): the fused halves a split adds to
  // the parent never shift a root's seed, count or position.
  let primaryOrdinal = 0;
  let depthReported = false;

  for (let bi = 0; bi < parent.branches.length && written < MAX_BRANCHES_PER_NODE; bi++) {
    if ((bi & 31) === 0) ctx.cancel.throwIfCancelled();
    const pb = parent.branches[bi]!;
    const origin0 = spineOriginName(originAttr?.[pb.start]);
    const stableId = origin0 === 'primary' ? primaryOrdinal++ : pb.id;
    const streamKey = origin0 === 'primary' ? `rpb:${stableId}` : `rpx:${stableId}`;
    if (pb.count < 2) continue;

    const childGen = pb.generation + 1;
    if (childGen > maxGeneration) continue;

    // Ground base: the start of a primary spine that grows from nothing (the trunk instance). Roots anchor only there.
    const groundBase = isGroundBase(pb.parentBranch, origin0);
    const prep = prepareParentBranch(parent, pb);
    const parentIsAerialStem = (prep.tangents[2] as number) >= 0;
    const branchRng = ctx.rng.fork(streamKey);
    // The placement phase of a parent derives from its branch id: hand it the ordinal so the halves of an earlier trunk (which shift
    // the ids) cannot rotate the roots of a later one.
    const placementPrep = origin0 === 'primary' && stableId !== pb.id ? { ...prep, branch: { ...prep.branch, id: stableId } } : prep;
    const placements = generateChildPlacements(placementPrep, params, branchRng, ctx.lod, MAX_BRANCHES_PER_NODE - written, env);

    for (let pi = 0; pi < placements.length && written < MAX_BRANCHES_PER_NODE; pi++) {
      const pl = placements[pi]!;
      if (pl.isExtension) {
        // Bottom continues the base ring of a ground base only; the other types continue open ends. One extension per end.
        if (pl.u < 0.5 && !groundBase) continue;
        if (pl.slotIndex > EXTENSION_SLOT_BASE) continue;
        const depth = checkExtensionDepth(childGen);
        if (!depth.ok) {
          if (!depthReported) ctx.logger.error(depth.message ?? 'Extend parent chain is too deep.');
          depthReported = true;
          continue;
        }
      } else if (parentIsAerialStem) {
        if (!groundBase) continue;
      } else if (origin0 === 'splitHalf') {
        // Lateral roots never leave the fused halves of a root parent
        continue;
      }
      const childRng = atSite(branchRng.fork(`rch:${pl.slotIndex}`), pl.u, pb.id, ctx.seed);
      const inst = scope.spawn({ parentBranch: pb.id, index: pl.slotIndex, baseU: pl.u, extension: pl.isExtension }, builder);
      if (inst.pruned) continue;
      const icfg = cfgFor(inst);
      const u = pl.isExtension ? pl.u : clamp(pl.u + inst.positionOffset, 0, 1);
      const sample = sampleParentBranch(prep, u);

      let frame: Frame3;
      let origin: Vec3 = sample.position;

      if (pl.isExtension) {
        // An extension IS the open end: the end's own tangent and frame (Bottom: the synthetic end at the base, pointing back out
        // along -tangent with the normal kept and the binormal flipped), origin on the end, radius of the end.
        const t: Vec3 = u < 0.5 ? [-sample.tangent[0], -sample.tangent[1], -sample.tangent[2]] : sample.tangent;
        const n = orthonormalNormal(t, sample.normal);
        // A continuation has no azimuth around its parent: the rotation edit tilts its start direction
        frame = tiltContinuation({ tangent: t, normal: n, binormal: v3Norm(v3Cross(t, n), [0, 1, 0]) }, inst.rotationOffsetRad);
      } else if (parentIsAerialStem) {
        // Sprouting from lower Trunk base: sweep radially outward and angle downward into ground
        const ca = Math.cos(pl.azimuthRad);
        const sa = Math.sin(pl.azimuthRad);
        const radialOut = v3Norm([
          sample.normal[0] * ca + sample.binormal[0] * sa,
          sample.normal[1] * ca + sample.binormal[1] * sa,
          0,
        ], [Math.cos(pl.azimuthRad + GOLDEN_ANGLE_RAD), Math.sin(pl.azimuthRad + GOLDEN_ANGLE_RAD), 0]);

        const initialDiveDeg = clamp(
          sampleVariance(childRng.fork('rdv'), icfg.rootDiveAngleDeg * (0.4 + 0.4 * u), 0.18, 18),
          5,
          84,
        );
        const diveRad = deg2rad(initialDiveDeg);
        const spreadScale = Math.max(0.2, icfg.rootSpread);
        const rootT = v3Norm([
          radialOut[0] * Math.cos(diveRad) * spreadScale,
          radialOut[1] * Math.cos(diveRad) * spreadScale,
          -Math.sin(diveRad),
        ]);
        const rootN = orthonormalNormal(rootT, [0, 0, 1]);
        frame = { tangent: rootT, normal: rootN, binormal: v3Norm(v3Cross(rootT, rootN)) };

        // Blend origin smoothly into trunk collar surface according to flareBlend
        origin = v3Add(origin, v3Scale(radialOut, sample.radius * (0.35 + 0.35 * icfg.flareBlend)));
        origin = [origin[0], origin[1], origin[2] - sink];
      } else {
        // Secondary lateral roots branching off a primary Root
        const spreadDeg =
          sampleVariance(childRng.fork('spr'), icfg.spreadDeg, icfg.spreadVar) *
          evalParentCurve(params, 'spread', u, 1);
        frame = buildChildInitialFrame(
          { tangent: sample.tangent, normal: sample.normal, binormal: sample.binormal },
          {
            azimuthRad: pl.azimuthRad,
            spreadRad: deg2rad(clamp(spreadDeg, 5, 130)),
            pitchRad: -deg2rad(Math.abs(icfg.pitchDeg)),
            alignment: 0.25,
          },
        );
        // Ensure lateral roots never shoot upward above soil if already underground
        if (origin[2] < 0 && frame.tangent[2] > 0.05) {
          const clampedT = v3Norm([frame.tangent[0], frame.tangent[1], -Math.abs(frame.tangent[2]) * 0.35]);
          const clampedN = orthonormalNormal(clampedT, frame.normal);
          frame = { tangent: clampedT, normal: clampedN, binormal: v3Norm(v3Cross(clampedT, clampedN)) };
        }
      }

      const firstBranch = builder.branchCount;
      const grown = growSpineIntoBuilder(
        // Extensions start exactly on the parent's open end / base ring: no trunk-style flare on top of the parent's radius
        pl.isExtension ? { ...icfg, flareRadiusBase: 0 } : icfg,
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
          lengthScale: inst.lengthScale,
          radiusScale: inst.radiusScale,
          pieces: { scope, owner: inst },
          ...(pl.isExtension
            ? {
                extensionIndex: 0,
                extensionCount: 1,
                extensionAzimuth: pl.azimuthRad,
                parentLengthSegments: Math.max(0, pb.count - 1),
                parentRadialSegments: radialAttr?.[pb.start] ?? 0,
              }
            : {}),
          notes,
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
  return emitRootOutput(builder.build(), params, ctx.lod, 'bark', undefined, parent, ctx.seed, inputs, scope.table());
}
