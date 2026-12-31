// @vitest-environment jsdom
import { DoubleSide, FrontSide, BackSide, ShaderChunk, type MeshPhysicalMaterial } from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import type { MaterialDef } from '@/contracts/material';
import { shadingFromLabel, sheenColorFor, usesFoliageShading } from '@/materials/foliageShading';
import { MaterialLibrary } from '@/materials/library';
import { KtMaterialResolver } from '@/materials/materialResolver';
import { lightsFragmentBegin, type KtPhysicalMaterial } from '@/materials/ktShader';
import { createMaterialDef } from '@/materials/shadingMath';
import { getTextureManager } from '@/textures/textureManager';

const resolvers: KtMaterialResolver[] = [];
afterEach(() => resolvers.splice(0).forEach((r) => r.dispose()));

/** Resolver over a library holding exactly `defs`. */
function resolverFor(defs: MaterialDef[]): KtMaterialResolver {
  const lib = new MaterialLibrary();
  lib.bind(() => ({ materials: defs, materialSets: [], masks: [], displacements: [], cutoutMeshes: [], uvAreas: [], assets: [] }), null);
  const r = new KtMaterialResolver(lib, getTextureManager(), { windRand: true, vertexColors: true });
  resolvers.push(r);
  return r;
}

const plain = (over: Partial<MaterialDef> = {}): MaterialDef => ({ ...createMaterialDef('m', 'M'), ...over });
const resolved = (def: MaterialDef): KtPhysicalMaterial => resolverFor([def]).resolve(def.id) as KtPhysicalMaterial;

describe('two-sided is not foliage', () => {
  it('a plain two-sided material has no sheen and no foliage define', () => {
    const m = resolved(plain({ twoSided: true }));
    expect(m.sheen).toBe(0);
    expect(m.defines).not.toHaveProperty('KT_FOLIAGE');
    expect(m.defines).not.toHaveProperty('KT_SSS');
    expect(m.side).toBe(DoubleSide);
  });

  it('a one-sided plain material is unchanged', () => {
    const m = resolved(plain());
    expect(m.sheen).toBe(0);
    expect(m.side).toBe(FrontSide);
  });

  it('a Subsurface amount keeps the foliage shading (old projects)', () => {
    const m = resolved(plain({ twoSided: true, slots: { subsurfacePercent: { scalar: 0.35 } } }));
    expect(m.sheen).toBeGreaterThan(0);
    expect(m.defines).toHaveProperty('KT_FOLIAGE');
    expect(m.defines).toHaveProperty('KT_SSS');
  });

  it('an explicit model overrides the automatic detection', () => {
    expect(usesFoliageShading(plain({ shadingModel: 'foliage' }), false, false)).toBe(true);
    expect(usesFoliageShading(plain({ shadingModel: 'standard' }), true, true)).toBe(false);
    const m = resolved(plain({ shadingModel: 'foliage', slots: { subsurfacePercent: { scalar: 0.4 } } }));
    expect(m.defines).toHaveProperty('KT_FOLIAGE');
    const std = resolved(plain({ shadingModel: 'standard', slots: { subsurfacePercent: { scalar: 0.4 } } }));
    expect(std.sheen).toBe(0);
    expect(std.defines).not.toHaveProperty('KT_SSS');
  });

  it('cut-outs are foliage in auto mode and not with the standard model', () => {
    const cutout = { slots: { opacity: { texture: { assetId: 'a' } } } };
    expect(usesFoliageShading(plain(cutout), true, false)).toBe(true);
    expect(usesFoliageShading(plain({ ...cutout, shadingModel: 'standard' }), true, false)).toBe(false);
    expect(usesFoliageShading(plain(), false, true)).toBe(true);
  });

  it('the sheen colour comes from the material colour, never the old green constant', () => {
    expect(sheenColorFor([1, 1, 1, 1])).toEqual([1, 1, 1]);
    const red = sheenColorFor([1, 0, 0, 1]);
    expect(red[0]).toBe(1);
    expect(red[1]).toBeCloseTo(0.5);
    const m = resolved(plain({ shadingModel: 'foliage', slots: { color: { color: [1, 0, 0, 1] } } }));
    const old = resolved(plain({ shadingModel: 'foliage' }));
    expect(m.sheenColor.r).toBeGreaterThan(m.sheenColor.g);
    expect(old.sheenColor.r).toBeCloseTo(old.sheenColor.g);
    expect(old.sheenColor.g).toBeCloseTo(old.sheenColor.b);
  });

  it('parses the stored lower-case and label forms', () => {
    expect(shadingFromLabel('Foliage')).toBe('foliage');
    expect(shadingFromLabel('standard')).toBe('standard');
    expect(shadingFromLabel('')).toBe('auto');
  });
});

describe('two-sided normals and the back material', () => {
  it('owner stays front-sided and the back twin renders BackSide', () => {
    const owner = plain({ id: 'o', twoSided: true, backMaterialId: 'b' });
    const back = plain({ id: 'b', name: 'B' });
    const r = resolverFor([owner, back]);
    expect((r.resolve('o') as MeshPhysicalMaterial).side).toBe(FrontSide);
    expect((r.resolveBack('o') as MeshPhysicalMaterial).side).toBe(BackSide);
  });

  it('three flips the normal of back faces and the light hook reads that normal', () => {
    expect(ShaderChunk.normal_fragment_begin).toContain('faceDirection');
    expect(ShaderChunk.normal_fragment_begin).toMatch(/#ifdef DOUBLE_SIDED\s+normal\s*\*=\s*faceDirection/);
    expect(ShaderChunk.lights_fragment_begin).toContain('geometryNormal = normal');
    expect(lightsFragmentBegin()).toContain('dot(geometryNormal, directLight.direction)');
  });

  it('the wrap and back-light terms tint only by the material\'s own colours', () => {
    const hook = lightsFragmentBegin();
    expect(hook).toContain('ktWrapped * RECIPROCAL_PI * diffuseColor.rgb');
    expect(hook).toContain('sqrt(diffuseColor.rgb) * ktSubTint');
    expect(hook).not.toMatch(/vec3\s*\(\s*0\.85/);
  });
});
