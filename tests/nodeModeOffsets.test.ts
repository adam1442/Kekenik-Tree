import { beforeAll, describe, expect, it } from 'vitest';
import { UndoStack } from '@/app/commands/undoStack';
import type { AppContext, AppEvents } from '@/app/context';
import { EDIT_MODE_FEATURES, editModeCycle, nextEditMode, tabBelongsToTarget } from '@/app/editModes';
import { GraphSession } from '@/app/graphSession';
import { randomizeWithClear } from '@/app/nodeEdits';
import { migrateNodeOverrides } from '@/app/project/overridesMigration';
import { createAppStore } from '@/app/state';
import type { EvaluationSummary } from '@/contracts/engine';
import type { NodeParams, ParamDef } from '@/contracts/params';
import { CancellationSource } from '@/contracts/nodes';
import { addCurves, evaluateCurve, flatCurve, linearCurve } from '@/core/curve';
import { EventBus } from '@/core/eventBus';
import { GraphEvaluator, snapshotGraph } from '@/graph/engine';
import { getNodeDef, registerDiscoveredNodes } from '@/graph/registry';
import { OverrideEditor } from '@/instances/editor';
import { HANDLE_IDS, resolveHandle } from '@/instances/mappings';
import { displayParamState, offsetDef, overrideFromEdit } from '@/instances/offsets';
import { OVERRIDES_PARAM_ID, OVERRIDES_VERSION, applyParamOverrides, decodeOverrides, encodeOverrides, overridesParamState, readOverrides, upsertOverride } from '@/instances/overrides';
import { InstanceKind, type InstanceOverride, type InstanceTable, type TransformField } from '@/instances/types';
import { computeMixedParamState } from '@/ui/components/params/valueOps';
import { azimuthSign, rotationAxis } from '@/viewport/gizmos/nodeModeMath';
import { HANDLE_LABELS, handleTooltip } from '@/viewport/gizmos/nodeModeTooltips';
import { buildDemoGraph } from './fixtures/demoGraph';
import { buildGraph, type NodeSpec } from './helpers/graphSpec';

beforeAll(() => registerDiscoveredNodes());

const specs = (branch: Record<string, number> = {}): NodeSpec[] => [
  { id: 'tree', type: 'output.tree', parent: null },
  { id: 'trunk', type: 'generator.trunk', parent: 'tree', params: { number: 1, length: 6 } },
  { id: 'br', type: 'generator.branch', parent: 'trunk', params: { number: 6, length: 2, ...branch } },
];

async function run(s: NodeSpec[], list: InstanceOverride[] = []): Promise<EvaluationSummary> {
  const model = buildGraph(s);
  model.setParam('br', OVERRIDES_PARAM_ID, overridesParamState(list));
  return new GraphEvaluator().evaluate(snapshotGraph(model), { seed: 1, lod: 0, token: new CancellationSource().token });
}
const tableOf = (r: EvaluationSummary): InstanceTable => r.scene.skeletons.find((s) => s.nodeId === 'br')!.instances!;
const lengthOf = (r: EvaluationSummary, row: number): number => r.scene.skeletons.find((s) => s.nodeId === 'br')!.skeleton.branches[tableOf(r).branchStart[row] as number]!.length;

describe('Node mode offsets are added to the generator result', () => {
  it('apply additively to the generator value and keep working when it changes', () => {
    const over = { length: { mode: 'offset' as const, value: 1.5 } };
    expect(applyParamOverrides({ length: { value: 2 } }, over).length?.value).toBe(3.5);
    expect(applyParamOverrides({ length: { value: 10 } }, over).length?.value).toBe(11.5);
  });

  it('survive a generator change in a real evaluation', async () => {
    const base = await run(specs());
    const key = tableOf(base).key[0] as number;
    const list: InstanceOverride[] = [{ key, params: { length: { mode: 'offset', value: 1 } } }];
    const edited = await run(specs(), list);
    expect(lengthOf(edited, 0)).toBeGreaterThan(lengthOf(base, 0) * 1.2);
    const longer = await run(specs({ length: 4 }), list);
    const plain = await run(specs({ length: 5 }));
    expect(lengthOf(longer, 0)).toBeCloseTo(lengthOf(plain, 0), 3);
    expect(lengthOf(edited, 1)).toBeCloseTo(lengthOf(base, 1), 4);
  });

  it('neutral offsets are not stored (an untouched property is not an edit)', () => {
    const list = upsertOverride([], { key: 1, params: { length: { mode: 'offset', value: 0 }, spread: { mode: 'offset', value: 3 } } });
    expect(Object.keys(list[0]!.params)).toEqual(['spread']);
    expect(upsertOverride(list, { key: 1, params: { spread: { mode: 'offset', value: 0 } } })).toHaveLength(0);
  });

  it('legacy `set` overrides still evaluate as before', () => {
    expect(applyParamOverrides({ length: { value: 2, curve: flatCurve(1) } }, { length: { mode: 'set', value: 7 } }).length).toEqual({ value: 7, curve: null });
  });
});

describe('curve offsets', () => {
  it('addCurves sums values and slopes', () => {
    const a = linearCurve(0, 1);
    const b = flatCurve(0.5);
    const sum = addCurves(a, b);
    for (const x of [0, 0.25, 0.5, 0.9, 1]) expect(evaluateCurve(sum, x)).toBeCloseTo(evaluateCurve(a, x) + 0.5, 3);
    const mixed = addCurves(flatCurve(1), linearCurve(0, 2));
    expect(evaluateCurve(mixed, 0.5)).toBeCloseTo(2, 3);
  });

  it('are added to the generator profile curve (a missing one counts as flat 1) and to curve parameters', () => {
    const over = { number: { mode: 'offset' as const, value: 0, curveOffset: flatCurve(0.25) } };
    const withCurve = applyParamOverrides({ number: { value: 4, curve: flatCurve(1) } }, over).number;
    expect(withCurve?.value).toBe(4);
    expect(evaluateCurve(withCurve!.curve!, 0.4)).toBeCloseTo(1.25, 6);
    const noCurve = applyParamOverrides({ number: { value: 4 } }, over).number;
    expect(evaluateCurve(noCurve!.curve!, 0.4)).toBeCloseTo(1.25, 6);
    const asValue = applyParamOverrides({ profile: { value: linearCurve(0, 1) } }, { profile: { mode: 'offset', value: 0, curveOffset: flatCurve(1) } }).profile;
    expect(evaluateCurve(asValue!.value as ReturnType<typeof flatCurve>, 1)).toBeCloseTo(2, 3);
  });

  it('round-trip through the payload and a zero curve is dropped', () => {
    const list: InstanceOverride[] = [{ key: 9, params: { number: { mode: 'offset', value: 0, curveOffset: flatCurve(0.5) } } }];
    const back = decodeOverrides(encodeOverrides(list));
    expect(evaluateCurve(back[0]!.params.number!.curveOffset!, 0.5)).toBeCloseTo(0.5, 6);
    expect(upsertOverride([], { key: 9, params: { number: { mode: 'offset', value: 0, curveOffset: flatCurve(0) } } })).toHaveLength(0);
  });
});

describe('row display (offset mode) and multi-selection', () => {
  let lengthDef: ParamDef;
  beforeAll(() => {
    lengthDef = getNodeDef('generator.branch')!.params.find((d) => d.id === 'length') as ParamDef;
  });
  const base: NodeParams = { length: { value: 2 } };

  it('shows 0 for an untouched instance, the offset otherwise, with a symmetric range', () => {
    expect(displayParamState(lengthDef, base.length, undefined).value).toBe(0);
    expect(displayParamState(lengthDef, base.length, { mode: 'offset', value: 0.5 }).value).toBe(0.5);
    expect(displayParamState(lengthDef, base.length, { mode: 'set', value: 3 }).value).toBe(1);
    const d = offsetDef(lengthDef);
    expect(d.kind === 'float' && d.default === 0 && d.min !== undefined && d.min < 0 && d.max === -(d.min as number)).toBe(true);
  });

  it('turns row edits into offsets (numbers, curves) or plain sets (switches)', () => {
    expect(overrideFromEdit(lengthDef, { value: 0.5 })).toEqual({ mode: 'offset', value: 0.5 });
    expect(overrideFromEdit(lengthDef, { value: 'x' })).toBeNull();
    const curveDef = getNodeDef('generator.branch')!.params.find((d) => d.kind === 'curve') as ParamDef;
    expect(overrideFromEdit(curveDef, { value: flatCurve(0.2) })?.curveOffset).toBeDefined();
  });

  it('mixed values of several instances are reported as mixed (the row shows "—")', () => {
    const states = (offsets: number[]) => offsets.map((v) => displayParamState(lengthDef, base.length, { mode: 'offset', value: v }));
    expect(computeMixedParamState(offsetDef(lengthDef), states([0.5, 1])).valueMixed).toBe(true);
    expect(computeMixedParamState(offsetDef(lengthDef), states([0.5, 0.5])).valueMixed).toBe(false);
    const untouched = [displayParamState(lengthDef, base.length, undefined), displayParamState(lengthDef, base.length, { mode: 'offset', value: 1 })];
    expect(computeMixedParamState(offsetDef(lengthDef), untouched).valueMixed).toBe(true);
  });
});

describe('Clear Node Edits', () => {
  function make(): { editor: OverrideEditor; undo: UndoStack; session: GraphSession; app: AppContext } {
    const store = createAppStore();
    const undo = new UndoStack(store);
    const session = new GraphSession({ store, undo, appEvents: new EventBus<AppEvents>(), notify: () => undefined, initialGraph: buildDemoGraph });
    const app = { graph: session, undo, engine: { latest: null } } as unknown as AppContext;
    return { editor: new OverrideEditor(app), undo, session, app };
  }

  it('restores deleted (pruned) and hidden nodes in a real evaluation', async () => {
    const base = await run(specs());
    const t = tableOf(base);
    const list: InstanceOverride[] = [
      { key: t.key[1] as number, params: {}, pruned: true },
      { key: t.key[2] as number, params: { length: { mode: 'offset', value: 1 } }, hidden: true },
    ];
    const edited = await run(specs(), list);
    expect(tableOf(edited).count).toBe(t.count - 1);
    const cleared = await run(specs(), []);
    expect(tableOf(cleared).count).toBe(t.count);
    expect(lengthOf(cleared, 2)).toBeCloseTo(lengthOf(base, 2), 6);
  });

  it('removes every override of the generator as ONE undo step and undo brings them back', () => {
    const { editor, undo, session } = make();
    const refs = [{ nodeId: 'trunk', key: 11 }, { nodeId: 'trunk', key: 12 }];
    editor.setTransform(refs, 'lengthScale', () => 2, false);
    editor.commit();
    editor.setFlag([refs[1]!], 'pruned', true);
    const before = undo.history().length;
    expect(editor.clearNodes(['trunk', 'tree'])).toBe(2);
    expect(undo.history().length).toBe(before + 1);
    expect(readOverrides(session.model.getNode('trunk')!.params)).toHaveLength(0);
    undo.undo();
    expect(readOverrides(session.model.getNode('trunk')!.params)).toHaveLength(2);
  });

  it('clears the edits of the selection only', () => {
    const { editor } = make();
    const refs = [{ nodeId: 'trunk', key: 1 }, { nodeId: 'trunk', key: 2 }];
    editor.setTransform(refs, 'roll', () => 10, false);
    editor.commit();
    editor.clear('trunk', [1]);
    expect(editor.list('trunk').map((o) => o.key)).toEqual([2]);
  });

  it('Randomize and the clearing of node edits are one undo step', () => {
    const { editor, undo, app } = make();
    editor.setTransform([{ nodeId: 'trunk', key: 5 }], 'roll', () => 10, false);
    editor.commit();
    let seed = 1;
    const before = undo.history().length;
    const cleared = randomizeWithClear(app, { label: 'Randomize', do: () => void (seed = 2), undo: () => void (seed = 1) });
    expect(cleared).toBe(1);
    expect(seed).toBe(2);
    expect(editor.list('trunk')).toHaveLength(0);
    expect(undo.history().length).toBe(before + 1);
    undo.undo();
    expect(seed).toBe(1);
    expect(editor.list('trunk')).toHaveLength(1);
  });
});

describe('override payload migration', () => {
  it('re-encodes v0 / v1 payloads as the current version without changing the edits', () => {
    const v1 = JSON.stringify({ v: 1, items: [{ key: 3, params: { length: { mode: 'set', value: 2 } }, transform: { roll: 5 } }] });
    const params: NodeParams = { [OVERRIDES_PARAM_ID]: { value: v1 }, length: { value: 1 } };
    const out = migrateNodeOverrides(params);
    expect((JSON.parse(out[OVERRIDES_PARAM_ID]!.value as string) as { v: number }).v).toBe(OVERRIDES_VERSION);
    expect(readOverrides(out)).toEqual(readOverrides(params));
    expect(out.length).toBe(params.length);
    expect(migrateNodeOverrides(out)).toBe(out);
    const v0 = migrateNodeOverrides({ [OVERRIDES_PARAM_ID]: { value: JSON.stringify([{ key: 4, params: {} , hidden: true }]) } });
    expect(readOverrides(v0)).toHaveLength(1);
    const none: NodeParams = { length: { value: 1 } };
    expect(migrateNodeOverrides(none)).toBe(none);
    const junk: NodeParams = { [OVERRIDES_PARAM_ID]: { value: 'not json' } };
    expect(migrateNodeOverrides(junk)).toBe(junk);
  });
});

describe('edit mode cycle (Tab)', () => {
  it('cycles Generator -> Node and includes Freehand only when enabled', () => {
    expect(EDIT_MODE_FEATURES.freehandEnabled).toBe(false);
    expect(editModeCycle(false)).toEqual(['generator', 'node']);
    expect(nextEditMode('generator', false)).toBe('node');
    expect(nextEditMode('node', false)).toBe('generator');
    expect(nextEditMode('freehand', false)).toBe('generator');
    expect(nextEditMode('generator', true)).toBe('node');
    expect(nextEditMode('node', true)).toBe('freehand');
    expect(nextEditMode('freehand', true)).toBe('generator');
  });

  it('leaves Tab to form controls and buttons', () => {
    expect(tabBelongsToTarget(null)).toBe(false);
    for (const tagName of ['INPUT', 'BUTTON', 'SELECT', 'TEXTAREA']) expect(tabBelongsToTarget({ tagName } as unknown as EventTarget)).toBe(true);
    expect(tabBelongsToTarget({ tagName: 'CANVAS' } as unknown as EventTarget)).toBe(false);
  });
});

describe('gizmo handle mapping', () => {
  const kinds = [undefined, InstanceKind.Half, InstanceKind.Extension] as const;
  const fields: TransformField[] = ['positionAlongParent', 'rotation', 'roll', 'lengthScale', 'radiusScale'];

  it('every handle maps to an existing numeric parameter / transform field, or is hidden', () => {
    for (const type of ['generator.trunk', 'generator.branch', 'generator.spine', 'generator.root']) {
      const defs = getNodeDef(type)!.params;
      for (const handle of HANDLE_IDS) {
        for (const rootLevel of [true, false]) {
          for (const kind of kinds) {
            const t = resolveHandle(type, handle, { rootLevel, kind });
            if (t === null) continue;
            if (t.kind === 'transform') expect(fields).toContain(t.field);
            else expect(['float', 'int']).toContain(defs.find((d) => d.id === t.id)?.kind);
          }
        }
      }
    }
  });

  it('branches expose every handle including the radius ring; a half only angle and radius', () => {
    for (const handle of HANDLE_IDS) expect(resolveHandle('generator.branch', handle, { rootLevel: false })).not.toBeNull();
    expect(resolveHandle('generator.branch', 'radius', { rootLevel: false })).toEqual({ kind: 'transform', field: 'radiusScale' });
    const half = HANDLE_IDS.filter((h) => resolveHandle('generator.branch', h, { rootLevel: false, kind: InstanceKind.Half }));
    expect(half).toEqual(['angle', 'radius']);
  });

  it('has a tooltip name for every handle and shows the current value', () => {
    for (const h of HANDLE_IDS) expect(HANDLE_LABELS[h].length).toBeGreaterThan(2);
    const frame = { spreadDeg: 42 } as Parameters<typeof handleTooltip>[2];
    const o: InstanceOverride = { key: 1, params: { spread: { mode: 'offset', value: 5 }, gravity: { mode: 'offset', value: -0.4 } }, transform: { lengthScale: 1.25, radiusScale: 0.8, rotation: -12, positionAlongParent: 0.05 } };
    expect(handleTooltip('length', { kind: 'transform', field: 'lengthScale' }, frame, o)).toBe('Length: ×1.25');
    expect(handleTooltip('radius', { kind: 'transform', field: 'radiusScale' }, frame, o)).toBe('Radius: ×0.80');
    expect(handleTooltip('rotation', { kind: 'transform', field: 'rotation' }, frame, o)).toBe('Rotation around parent: -12.0°');
    expect(handleTooltip('position', { kind: 'transform', field: 'positionAlongParent' }, frame, o)).toBe('Position along parent: +0.050');
    expect(handleTooltip('angle', { kind: 'param', id: 'spread' }, frame, o)).toBe('Start angle: 42.0° (+5.0°)');
    expect(handleTooltip('bend', { kind: 'param', id: 'gravity' }, frame, o)).toBe('Bend (gravity): -0.40');
    expect(handleTooltip('length', { kind: 'transform', field: 'lengthScale' }, frame, undefined)).toBe('Length: ×1.00');
  });
});

describe('gizmo space', () => {
  it('local space turns about the parent axis; world space about up when the parent is steep enough', () => {
    expect(rotationAxis({ parentAxis: [1, 0, 0] }, 'local')).toEqual([1, 0, 0]);
    expect(rotationAxis({ parentAxis: [0, 0.2, 0.98] }, 'world')).toEqual([0, 0, 1]);
    expect(rotationAxis({ parentAxis: [1, 0, 0.1] }, 'world')).toEqual([1, 0, 0.1]);
  });

  it('converts an angle about the used axis to the stored azimuth', () => {
    expect(azimuthSign([0, 0, 1], { parentAxis: [0, 0, 1] })).toBe(1);
    expect(azimuthSign([0, 0, 1], { parentAxis: [0, 0, -1] })).toBe(-1);
  });
});
