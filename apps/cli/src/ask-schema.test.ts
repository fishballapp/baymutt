import * as Result from 'effect/Result';
import type * as Schema from 'effect/Schema';
import * as SchemaParser from 'effect/SchemaParser';
import * as SchemaRepresentation from 'effect/SchemaRepresentation';
import { describe, expect, it } from 'vitest';
import { decodeAskDocument } from './ask-document.ts';
import { ASK_JSON_SCHEMA } from './ask-schema.ts';
import { EXAMPLE_ASK } from './commands/ask.ts';

// No JSON Schema validator is a dependency anywhere in the monorepo, so the printed schema is read
// back by Effect's own importer (patterns applied, excess properties refused) and compared with
// `decodeAskDocument`. That catches a schema that drifts from what `ask` takes, and the structure
// tests below pin what a reader of the schema relies on.
type Node = {
  description?: string;
  type?: string;
  enum?: string[];
  properties?: Record<string, Node>;
  required?: string[];
  additionalProperties?: boolean;
  maxItems?: number;
  maxLength?: number;
  pattern?: string;
  anyOf?: unknown[];
  $ref?: string;
};
// The printed text, read as a reader reads it.
const printed: Node & { $schema: string; $defs: Record<string, Node> } = JSON.parse(
  JSON.stringify(ASK_JSON_SCHEMA),
);
const { $schema, $defs, ...root } = printed;
// The importer types its result as needing unknown services; one made of checks needs none.
const imported = SchemaRepresentation.fromJsonSchemaDocument(
  { dialect: 'draft-2020-12', schema: root, definitions: $defs },
  { patterns: 'apply' },
) as unknown as Schema.ConstraintDecoder<unknown>;
const isAccepted = (ask: unknown) =>
  Result.isSuccess(SchemaParser.decodeUnknownResult(imported)(ask, { onExcessProperty: 'error' }));
const isTaken = (ask: unknown) => Result.isSuccess(decodeAskDocument(JSON.stringify(ask)));

const slot = { environment: 'acme/shop/preview', name: 'A' };
const one = (step: unknown) => ({ reason: 'rotate a token', steps: [step] });
const secrets = (item: unknown) => one({ type: 'secrets', items: [item] });
const key = '0b0e7a52-6f3c-4c58-9a51-3f0f7a0c1d11';

const shapeRefusals: ReadonlyArray<readonly [string, unknown]> = [
  ['an unknown field on the ask', { ...one({ type: 'access', read: ['acme/x'] }), org: 'acme' }],
  ['an unknown field on a step', one({ type: 'access', read: ['acme/x'], expiry: '1h' })],
  ['a missing field', one({ type: 'access' })],
  ['a missing reason', { steps: [{ type: 'access', read: ['acme/x'] }] }],
  ['a step of no type', one({ type: 'acces', read: ['acme/x'] })],
  ['an op of no kind', secrets({ op: 'write', ...slot })],
  ['an inline value', secrets({ op: 'set', ...slot, from: { env: 'A' }, value: 'sk_live' })],
  ['a set with no source', secrets({ op: 'set', ...slot })],
  ['two sources', secrets({ op: 'set', ...slot, from: { file: 'a', env: 'B' } })],
  ['a dotenv key on a file', secrets({ op: 'set', ...slot, from: { file: 'a', key: 'B' } })],
  ['a copy with no source', secrets({ op: 'copy', ...slot })],
  ['a copy with a file source', secrets({ op: 'copy', ...slot, from: { file: 'a' } })],
  [
    'a move with an invalid source address',
    secrets({ op: 'move', ...slot, from: { environment: 'app' } }),
  ],
  [
    'a copy with non-boolean overwrite',
    secrets({ op: 'copy', ...slot, from: { environment: 'acme/x' }, overwrite: 'true' }),
  ],
  ['overwrite on set', secrets({ op: 'set', ...slot, from: { env: 'A' }, overwrite: true })],
  ['a bad address', one({ type: 'access', read: ['app'] })],
  ['a bad duration', one({ type: 'access', read: ['acme/x'], expires: '1w' })],
  ['a rollback to version 0', secrets({ op: 'rollback', ...slot, version: 0 })],
  ['no steps', { reason: 'r', steps: [] }],
  [
    'too many steps',
    {
      reason: 'r',
      steps: Array.from({ length: 21 }, () => ({ type: 'access', read: ['acme/x'] })),
    },
  ],
  [
    'too many items',
    one({
      type: 'environments',
      items: Array.from({ length: 51 }, (_, index) => ({
        op: 'create',
        environment: `acme/e${index}`,
      })),
    }),
  ],
];

describe('the ask JSON Schema', () => {
  it('takes the ask `ask --help` shows, as `ask` does', () => {
    const ask: unknown = JSON.parse(EXAMPLE_ASK);
    expect(isTaken(ask)).toBe(true);
    expect(isAccepted(ask)).toBe(true);
  });

  it.each([
    ['access', one({ type: 'access', read: ['acme/x'], name: 'CI', expires: 'never' })],
    [
      'change',
      one({ type: 'change', key, read: ['acme/x'], giveBack: ['acme/y'], expires: '90d' }),
    ],
    [
      'a dotenv source with a key',
      secrets({ op: 'set', ...slot, from: { dotenv: '.env', key: 'B' } }),
    ],
    ['a paste with a hint', secrets({ op: 'paste', ...slot, hint: 'the dashboard' })],
    [
      'a copy with same name',
      secrets({ op: 'copy', ...slot, from: { environment: 'acme/shop/staging' } }),
    ],
    [
      'a move with rename and overwrite',
      secrets({
        op: 'move',
        ...slot,
        from: { environment: 'acme/shop/staging', name: 'OLD_A' },
        overwrite: true,
      }),
    ],
    [
      'a same-environment rename via move',
      secrets({
        op: 'move',
        environment: 'acme/shop/staging',
        name: 'NEW_A',
        from: { environment: 'acme/shop/staging', name: 'OLD_A' },
      }),
    ],
  ])('takes %s, as `ask` does', (_, ask) => {
    expect(isTaken(ask)).toBe(true);
    expect(isAccepted(ask)).toBe(true);
  });

  it.each(shapeRefusals)('refuses %s, as `ask` does', (_, ask) => {
    expect(isTaken(ask)).toBe(false);
    expect(isAccepted(ask)).toBe(false);
  });

  it('leaves to its description what a schema cannot say', () => {
    const { description } = printed;
    for (const rule of [
      'one org',
      'each environment once',
      'each secret',
      '200 environments and secrets',
      'at least one of `read`, `giveBack` and `expires`',
      'exactly one of `file`, `env` or `dotenv`',
      'cannot target itself',
      '`overwrite` must be `true`',
      'never holds a value',
      'defaults to 1h',
    ]) {
      expect(description, rule).toContain(rule);
    }
    // These pass the schema and are refused by `ask`.
    const twoOrgs = one({ type: 'access', read: ['acme/x', 'globex/y'] });
    const crossOrgSource = secrets({
      op: 'copy',
      ...slot,
      from: { environment: 'globex/shop/staging' },
    });
    const selfCopy = secrets({ op: 'copy', ...slot, from: { environment: slot.environment } });
    const sourceModified = one({
      type: 'secrets',
      items: [
        { op: 'generate', environment: 'acme/shop/staging', name: 'A' },
        { op: 'copy', ...slot, from: { environment: 'acme/shop/staging' } },
      ],
    });
    const duplicateMove = one({
      type: 'secrets',
      items: [
        {
          op: 'move',
          environment: 'acme/shop/a',
          name: 'A',
          from: { environment: 'acme/shop/staging' },
        },
        {
          op: 'move',
          environment: 'acme/shop/b',
          name: 'A',
          from: { environment: 'acme/shop/staging' },
        },
      ],
    });
    const nothingAsked = one({ type: 'change', key });
    const twice = one({ type: 'access', read: ['acme/x', 'acme/x'] });
    for (const ask of [
      twoOrgs,
      crossOrgSource,
      selfCopy,
      sourceModified,
      duplicateMove,
      nothingAsked,
      twice,
    ]) {
      expect(isTaken(ask)).toBe(false);
      expect(isAccepted(ask)).toBe(true);
    }
  });

  it('closes every object, and lists what each requires', () => {
    const objects = Object.entries($defs).filter(([, def]) => def.type === 'object');
    expect(objects.length).toBeGreaterThan(8);
    for (const [name, def] of objects) {
      expect(def.additionalProperties, name).toBe(false);
    }
    expect(printed.additionalProperties).toBe(false);
    expect(printed.required).toEqual(['reason', 'steps']);
    expect($defs.AccessStep?.required).toEqual(['type', 'read']);
    expect($defs.ChangeStep?.required).toEqual(['type', 'key']);
    expect($defs.SetItem?.required).toEqual(['op', 'environment', 'name', 'from']);
    expect($defs.RollbackItem?.required).toEqual(['op', 'environment', 'name', 'version']);
    expect($defs.CopyItem?.required).toEqual(['op', 'environment', 'name', 'from']);
    expect($defs.MoveItem?.required).toEqual(['op', 'environment', 'name', 'from']);
    expect($defs.SecretSource?.required).toEqual(['environment']);
  });

  it('names the kinds a step, an op and an expiry can be', () => {
    const types = Object.values($defs)
      .flatMap(def => def.properties?.type?.enum ?? [])
      .toSorted();
    expect(types).toEqual(['access', 'change', 'environments', 'secrets']);
    expect($defs.EnvironmentItem?.properties?.op?.enum).toEqual(['create', 'delete', 'restore']);
    expect($defs.SlotItem?.properties?.op?.enum).toEqual(['generate', 'delete', 'restore']);
    expect($defs.Duration?.pattern).toBe('^[1-9][0-9]{0,4}[mhd]$');
    expect($defs.AccessStep?.properties?.expires?.anyOf).toEqual([
      { type: 'string', enum: ['never'] },
      { $ref: '#/$defs/Duration' },
    ]);
  });

  it('carries the limits', () => {
    expect(printed.properties?.steps?.maxItems).toBe(20);
    expect($defs.EnvironmentsStep?.properties?.items?.maxItems).toBe(50);
    expect($defs.SecretsStep?.properties?.items?.maxItems).toBe(50);
    expect($defs.AccessStep?.properties?.read?.maxItems).toBe(50);
    expect($defs.ChangeStep?.properties?.giveBack?.maxItems).toBe(50);
    expect($defs.Address?.maxLength).toBe(161);
  });
});
