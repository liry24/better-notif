/*
This oracle owns core schema definitions (`packages/better-notif/src/schema.ts`), notification field modeling,
validation, JSON normalization, presentation, filter/scope compilation (`packages/better-notif/src/fields.ts`), and
safe URL / inbox field presets (`packages/better-notif/src/presets.ts`).

```ts
const model = createNotificationModel(inboxFields(), { alert: { fields: inboxActionField() } }, undefined, ['title'])
const prepared = await model.prepare({ type: 'alert', title: 'Hello' })
const view = await model.present({ id: 'n1', userId: 'u1', ...prepared.content, createdAt: new Date(), readAt: null, archivedAt: null })
```

Suppose a notification configures a camelCase field collapsing into a snake_case column, passes an untyped date or
sparse array inside a `json` field, sends >10,000 JSON nodes, or includes a trailing `@` credential or lone surrogate
in an action URL: field collisions must fail at startup, malformed inputs must never produce `schemaStatus: 'current'`,
and `prepare()` must normalize and fingerprint canonically while calling input validators exactly once.

Three independent laws guard these contracts:
1. `schema/contracts`: For every `identifier`, `contentSchema`, `listQuerySchema`, and `schema.notification` check,
   bounds (1..256, 1..100, limit 1..100, cursor 1..1024), coercion, defaults, strict unknown rejection, and table
   indexes hold.
2. `fields/model-prepare-present-and-filters`: For every config fault/valid shape, adapter transform invocation,
   `prepare` input/JSON-budget/fingerprint scenario, `present` current/legacy degradation + `changes` filtering, and
   `filterWhere`/`scopeWhere` query builder, `allowAllScope`, `scopeIn`, and `createNotificationModel` enforce
   deterministic errors and outputs.
3. `presets/href-and-inbox-fields`: For every URL shape, `inboxFields` bound, and `inboxActionField` batch,
   `isSafeNotificationHref`, `safeHrefSchema`, `inboxFields`, and `inboxActionField` enforce safe protocols/characters,
   trim rules, RangeErrors, duplicate checks, and fresh array defaults.

All models compute expected outcomes solely from discriminated history parameters without importing production code.

Limits: Uses synchronous/async Standard Schema Zod and synthetic adapters in memory; database execution against SQLite
is covered in `test/integration/schemas.test.ts` and `test/integration/presets.test.ts`.
*/
import { createHash } from 'node:crypto'

import { oracleProperty } from '@tanstack/oracles'
import * as z from 'zod'

import { allowAllScope, createNotificationModel, scopeIn } from '../../packages/better-notif/src/fields'
import {
    inboxActionField,
    inboxFields,
    isSafeNotificationHref,
    safeHrefSchema,
} from '../../packages/better-notif/src/presets'
import { contentSchema, identifier, listQuerySchema, schema } from '../../packages/better-notif/src/schema'
import {
    compareTrace,
    fc,
    outcome,
    replaceAt,
    SEEDS,
    settled,
    toOutcome,
    traceCheck,
    weighted,
    type Arbitrary,
    type Entry,
} from './support'

type SchemaCase =
    | { readonly kind: 'identifier'; readonly variant: 'empty' | 'min' | 'max' | 'over' | 'non-str' }
    | { readonly kind: 'content'; readonly variant: 'ok' | 'extra-stripped' | 'empty-type' | 'max-type' | 'over-type' }
    | {
          readonly kind: 'list-query'
          readonly variant:
              | 'defaults'
              | 'coerced-bounds'
              | 'limit-zero'
              | 'limit-over'
              | 'limit-float'
              | 'cursor-bounds'
              | 'cursor-empty'
              | 'cursor-over'
              | 'type-over'
              | 'enum-bad'
              | 'strict-extra'
      }
    | { readonly kind: 'table-schema' }

const schemaCaseArb: Arbitrary<SchemaCase> = weighted(
    [
        2,
        fc.record({
            kind: fc.constant('identifier' as const),
            variant: fc.constantFrom<'empty' | 'min' | 'max' | 'over' | 'non-str'>(
                'empty',
                'min',
                'max',
                'over',
                'non-str',
            ),
        }),
    ],
    [
        2,
        fc.record({
            kind: fc.constant('content' as const),
            variant: fc.constantFrom<'ok' | 'extra-stripped' | 'empty-type' | 'max-type' | 'over-type'>(
                'ok',
                'extra-stripped',
                'empty-type',
                'max-type',
                'over-type',
            ),
        }),
    ],
    [
        4,
        fc.record({
            kind: fc.constant('list-query' as const),
            variant: fc.constantFrom<
                | 'defaults'
                | 'coerced-bounds'
                | 'limit-zero'
                | 'limit-over'
                | 'limit-float'
                | 'cursor-bounds'
                | 'cursor-empty'
                | 'cursor-over'
                | 'type-over'
                | 'enum-bad'
                | 'strict-extra'
            >(
                'defaults',
                'coerced-bounds',
                'limit-zero',
                'limit-over',
                'limit-float',
                'cursor-bounds',
                'cursor-empty',
                'cursor-over',
                'type-over',
                'enum-bad',
                'strict-extra',
            ),
        }),
    ],
    [1, fc.record({ kind: fc.constant('table-schema' as const) })],
)

const throwsErr = (fn: () => unknown) => 'threw' in outcome(fn)
const throwsMsg = (fn: () => unknown, prefix: string) => {
    const r = outcome(fn)
    return 'threw' in r && typeof r.message === 'string' && r.message.startsWith(prefix)
}

function makeDepth(n: number): Record<string, unknown> {
    let cur: Record<string, unknown> = { leaf: 1 }
    for (let i = 1; i < n; i++) cur = { c: cur }
    return cur
}

function makeArrayDepth(n: number): unknown[] {
    let cur: unknown[] = [1]
    for (let i = 1; i < n; i++) cur = [cur]
    return cur
}

class CustomJsonBox {
    v = 1
}

class CustomJsonSubArray extends Array<unknown> {}

const EXACT_ARR = Array.from({ length: 9999 }, () => 1)
const OVER_ARR = Array.from({ length: 10_000 }, () => 1)
const NESTED_EXACT = [Array.from({ length: 4999 }, () => 1), Array.from({ length: 4998 }, () => 1)]
const NESTED_OVER = [Array.from({ length: 4999 }, () => 1), Array.from({ length: 4999 }, () => 1)]
const OBJ_EXACT = Object.fromEntries(Array.from({ length: 9999 }, (_, i) => [`k${i}`, 1]))
const OBJ_OVER = Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => [`k${i}`, 1]))
const UNDEF_EXACT = { a: Array.from({ length: 9997 }, () => 1), u1: undefined }
const UNDEF_OVER = { a: Array.from({ length: 9998 }, () => 1), u1: undefined }

const SCHEMA_STATES = ['valid-parsed', 'rejected', 'table-checked'] as const
type SchemaState = (typeof SCHEMA_STATES)[number]

function reachSchema(h: SchemaCase): readonly SchemaState[] {
    if (h.kind === 'table-schema') return ['table-checked']
    if (h.kind === 'identifier') {
        return [h.variant === 'min' || h.variant === 'max' ? 'valid-parsed' : 'rejected']
    }
    if (h.kind === 'content') {
        return [
            h.variant === 'ok' || h.variant === 'extra-stripped' || h.variant === 'max-type'
                ? 'valid-parsed'
                : 'rejected',
        ]
    }
    return [
        h.variant === 'defaults' || h.variant === 'coerced-bounds' || h.variant === 'cursor-bounds'
            ? 'valid-parsed'
            : 'rejected',
    ]
}

function modelSchema(h: SchemaCase): readonly Entry[] {
    if (h.kind === 'identifier') {
        const ok = h.variant === 'min' || h.variant === 'max'
        return [['result', { ok, length: h.variant === 'min' ? 1 : h.variant === 'max' ? 256 : null }]]
    }
    if (h.kind === 'content') {
        const ok = h.variant === 'ok' || h.variant === 'extra-stripped' || h.variant === 'max-type'
        return [
            [
                'result',
                {
                    ok,
                    hasExtra: false,
                    typeLen: h.variant === 'max-type' ? 100 : ok ? 5 : null,
                },
            ],
        ]
    }
    if (h.kind === 'list-query') {
        if (h.variant === 'defaults') {
            return [['result', { ok: true, data: { limit: 20, read: 'all', archived: 'unarchived' } }]]
        }
        if (h.variant === 'coerced-bounds') {
            return [['result', { ok: true, data: { limit: 100, read: 'unread', archived: 'archived', typeLen: 100 } }]]
        }
        if (h.variant === 'cursor-bounds') {
            return [
                [
                    'result',
                    {
                        ok: true,
                        data: { limit: 1, cursorLen: 1024, read: 'read', archived: 'all' },
                    },
                ],
            ]
        }
        return [['result', { ok: false }]]
    }
    return [
        [
            'table',
            {
                fields: {
                    userId: { type: 'string', required: true, refModel: 'user', refField: 'id', onDelete: 'cascade' },
                    idempotencyKey: { type: 'string', required: true, returned: false },
                    type: { type: 'string', required: true },
                    contentHash: { type: 'string', required: false, returned: false },
                    createdAt: { type: 'date', required: true },
                    readAt: { type: 'date', required: false },
                    archivedAt: { type: 'date', required: false },
                },
                indexes: [
                    { fields: ['userId', 'idempotencyKey'], unique: true },
                    { fields: ['userId', 'createdAt'], unique: false },
                ],
            },
        ],
    ]
}

oracleProperty<SchemaCase, readonly Entry[]>({
    id: 'schema/contracts',
    owns: ['packages/better-notif/src/schema.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'For every identifier, content, list-query, and database schema check, identifier (1..256), contentSchema (type 1..100 stripping unknown keys), listQuerySchema (strict, coerced int limit 1..100 default 20, cursor 1..1024, read/archived defaults), and table schema fields/indexes satisfy exact schema bounds.',
        authority: 'packages/better-notif/src/schema.ts and test/unit/validation.test.ts.',
        limits: 'Evaluates exported Zod schemas and static DB schema metadata directly.',
    },
    histories: {
        arbitrary: schemaCaseArb,
        runs: 100,
        fixedSeeds: SEEDS,
        states: SCHEMA_STATES,
        constructed: [
            { name: 'id-max', enters: ['valid-parsed'], build: () => ({ kind: 'identifier', variant: 'max' }) },
            { name: 'id-over', enters: ['rejected'], build: () => ({ kind: 'identifier', variant: 'over' }) },
            {
                name: 'content-stripped',
                enters: ['valid-parsed'],
                build: () => ({ kind: 'content', variant: 'extra-stripped' }),
            },
            {
                name: 'query-defaults',
                enters: ['valid-parsed'],
                build: () => ({ kind: 'list-query', variant: 'defaults' }),
            },
            {
                name: 'query-coerced',
                enters: ['valid-parsed'],
                build: () => ({ kind: 'list-query', variant: 'coerced-bounds' }),
            },
            {
                name: 'query-strict',
                enters: ['rejected'],
                build: () => ({ kind: 'list-query', variant: 'strict-extra' }),
            },
            { name: 'table', enters: ['table-checked'], build: () => ({ kind: 'table-schema' }) },
        ],
    },
    reached: reachSchema,
    model: modelSchema,
    driver: (h, observe) => {
        try {
            if (h.kind === 'identifier') {
                const raw: unknown =
                    h.variant === 'empty'
                        ? ''
                        : h.variant === 'min'
                          ? 'x'
                          : h.variant === 'max'
                            ? 'x'.repeat(256)
                            : h.variant === 'over'
                              ? 'x'.repeat(257)
                              : 123
                const parsed = identifier.safeParse(raw)
                observe('result', { ok: parsed.success, length: parsed.success ? parsed.data.length : null })
                return
            }
            if (h.kind === 'content') {
                const raw =
                    h.variant === 'ok'
                        ? { type: 'alert' }
                        : h.variant === 'extra-stripped'
                          ? { type: 'alert', extra: 1 }
                          : h.variant === 'empty-type'
                            ? { type: '' }
                            : h.variant === 'max-type'
                              ? { type: 't'.repeat(100) }
                              : { type: 't'.repeat(101) }
                const parsed = contentSchema.safeParse(raw)
                observe('result', {
                    ok: parsed.success,
                    hasExtra: parsed.success ? Object.hasOwn(parsed.data, 'extra') : false,
                    typeLen: parsed.success ? parsed.data.type.length : null,
                })
                return
            }
            if (h.kind === 'list-query') {
                const inputs: Record<string, unknown> = {
                    defaults: {},
                    'coerced-bounds': { limit: '100', read: 'unread', archived: 'archived', type: 't'.repeat(100) },
                    'limit-zero': { limit: 0 },
                    'limit-over': { limit: 101 },
                    'limit-float': { limit: 10.5 },
                    'cursor-bounds': { limit: '1', cursor: 'c'.repeat(1024), read: 'read', archived: 'all' },
                    'cursor-empty': { cursor: '' },
                    'cursor-over': { cursor: 'c'.repeat(1025) },
                    'type-over': { type: 't'.repeat(101) },
                    'enum-bad': { read: 'invalid' },
                    'strict-extra': { extra: 1 },
                }
                const parsed = listQuerySchema.safeParse(inputs[h.variant])
                if (!parsed.success) {
                    observe('result', { ok: false })
                    return
                }
                if (h.variant === 'defaults') {
                    observe('result', {
                        ok: true,
                        data: {
                            limit: parsed.data.limit,
                            read: parsed.data.read,
                            archived: parsed.data.archived,
                        },
                    })
                    return
                }
                if (h.variant === 'coerced-bounds') {
                    observe('result', {
                        ok: true,
                        data: {
                            limit: parsed.data.limit,
                            read: parsed.data.read,
                            archived: parsed.data.archived,
                            typeLen: parsed.data.type?.length ?? 0,
                        },
                    })
                    return
                }
                observe('result', {
                    ok: true,
                    data: {
                        limit: parsed.data.limit,
                        cursorLen: parsed.data.cursor?.length ?? 0,
                        read: parsed.data.read,
                        archived: parsed.data.archived,
                    },
                })
                return
            }

            const f = schema.notification.fields
            observe('table', {
                fields: {
                    userId: {
                        type: f.userId.type,
                        required: f.userId.required,
                        refModel: f.userId.references.model,
                        refField: f.userId.references.field,
                        onDelete: f.userId.references.onDelete,
                    },
                    idempotencyKey: {
                        type: f.idempotencyKey.type,
                        required: f.idempotencyKey.required,
                        returned: f.idempotencyKey.returned,
                    },
                    type: { type: f.type.type, required: f.type.required },
                    contentHash: {
                        type: f.contentHash.type,
                        required: f.contentHash.required,
                        returned: f.contentHash.returned,
                    },
                    createdAt: { type: f.createdAt.type, required: f.createdAt.required },
                    readAt: { type: f.readAt.type, required: f.readAt.required },
                    archivedAt: { type: f.archivedAt.type, required: f.archivedAt.required },
                },
                indexes: schema.notification.indexes.map((idx) => ({
                    fields: [...idx.fields],
                    unique: 'unique' in idx ? idx.unique : false,
                })),
            })
        } catch (error) {
            observe('crash', toOutcome(error))
        }
    },
    check: traceCheck('schema/contracts'),
    calibrations: [
        {
            name: 'allow-unknown-list-query-key',
            law: 'schema/contracts',
            history: { constructed: 'query-strict' },
            corrupt: (trace) => replaceAt(trace, 'result', () => ({ ok: true })),
        },
        {
            name: 'allow-overlong-identifier',
            law: 'schema/contracts',
            history: { constructed: 'id-over' },
            corrupt: (trace) => replaceAt(trace, 'result', () => ({ ok: true, length: 257 })),
        },
    ],
})

type FieldsOp =
    | { readonly op: 'scope-helpers'; readonly empty: boolean }
    | { readonly op: 'config-matrix' }
    | {
          readonly op: 'adapter-transform'
          readonly mode:
              | 'native-req'
              | 'native-opt-null'
              | 'native-bad'
              | 'json-valid'
              | 'json-bad'
              | 'json-out-string'
              | 'json-out-nonstring'
              | 'json-out-bad'
              | 'json-out-null-opt'
      }
    | {
          readonly op: 'prepare'
          readonly mode:
              | 'valid-shared-hash'
              | 'unknown-type'
              | 'unknown-field'
              | 'input-false-supplied'
              | 'input-false-default'
              | 'validator-once-and-throw'
              | 'validator-issues'
              | 'required-missing'
              | 'json-depth-boundary'
              | 'json-node-boundary'
              | 'json-bad-shapes'
              | 'array-fields'
              | 'enum-boolean-number-date'
      }
    | {
          readonly op: 'present'
          readonly mode:
              | 'current-valid'
              | 'unregistered-type'
              | 'missing-required'
              | 'bad-types-and-date'
              | 'standalone-transform-out'
              | 'output-validator-ok'
              | 'output-validator-bad'
              | 'changes-filter'
      }
    | {
          readonly op: 'filter-where'
          readonly mode:
              | 'empty'
              | 'json-str-valid'
              | 'valid-bounds'
              | 'str-oversized'
              | 'bad-json'
              | 'not-obj'
              | 'too-many'
              | 'not-filterable'
              | 'bad-val-type'
              | 'bad-undef-val'
              | 'over-2048'
              | 'all-bad'
      }
    | {
          readonly op: 'scope-where'
          readonly mode:
              | 'valid-all'
              | 'bad-shape'
              | 'bad-shape-arr'
              | 'too-many-terms'
              | 'bad-term'
              | 'bad-term-arr'
              | 'bad-field-or-op'
              | 'transformed-field'
              | 'in-invalid'
              | 'in-empty'
              | 'in-over'
              | 'in-nonarr'
              | 'json-field'
              | 'missing-value'
              | 'undef-value'
              | 'null-order-op'
              | 'all-bad'
      }

const fieldsOpArb: Arbitrary<FieldsOp> = weighted(
    [1, fc.record({ op: fc.constant('scope-helpers' as const), empty: fc.boolean() })],
    [2, fc.record({ op: fc.constant('config-matrix' as const) })],
    [
        2,
        fc.record({
            op: fc.constant('adapter-transform' as const),
            mode: fc.constantFrom<
                | 'native-req'
                | 'native-opt-null'
                | 'native-bad'
                | 'json-valid'
                | 'json-bad'
                | 'json-out-string'
                | 'json-out-nonstring'
                | 'json-out-bad'
                | 'json-out-null-opt'
            >(
                'native-req',
                'native-opt-null',
                'native-bad',
                'json-valid',
                'json-bad',
                'json-out-string',
                'json-out-nonstring',
                'json-out-bad',
                'json-out-null-opt',
            ),
        }),
    ],
    [
        3,
        fc.record({
            op: fc.constant('prepare' as const),
            mode: fc.constantFrom<
                | 'valid-shared-hash'
                | 'unknown-type'
                | 'unknown-field'
                | 'input-false-supplied'
                | 'input-false-default'
                | 'validator-once-and-throw'
                | 'validator-issues'
                | 'required-missing'
                | 'json-depth-boundary'
                | 'json-node-boundary'
                | 'json-bad-shapes'
                | 'array-fields'
                | 'enum-boolean-number-date'
            >(
                'valid-shared-hash',
                'unknown-type',
                'unknown-field',
                'input-false-supplied',
                'input-false-default',
                'validator-once-and-throw',
                'validator-issues',
                'required-missing',
                'json-depth-boundary',
                'json-node-boundary',
                'json-bad-shapes',
                'array-fields',
                'enum-boolean-number-date',
            ),
        }),
    ],
    [
        2,
        fc.record({
            op: fc.constant('present' as const),
            mode: fc.constantFrom<
                | 'current-valid'
                | 'unregistered-type'
                | 'missing-required'
                | 'bad-types-and-date'
                | 'standalone-transform-out'
                | 'output-validator-ok'
                | 'output-validator-bad'
                | 'changes-filter'
            >(
                'current-valid',
                'unregistered-type',
                'missing-required',
                'bad-types-and-date',
                'standalone-transform-out',
                'output-validator-ok',
                'output-validator-bad',
                'changes-filter',
            ),
        }),
    ],
    [
        2,
        fc.record({
            op: fc.constant('filter-where' as const),
            mode: fc.constantFrom<
                | 'empty'
                | 'json-str-valid'
                | 'valid-bounds'
                | 'str-oversized'
                | 'bad-json'
                | 'not-obj'
                | 'too-many'
                | 'not-filterable'
                | 'bad-val-type'
                | 'bad-undef-val'
                | 'over-2048'
                | 'all-bad'
            >(
                'empty',
                'json-str-valid',
                'valid-bounds',
                'str-oversized',
                'bad-json',
                'not-obj',
                'too-many',
                'not-filterable',
                'bad-val-type',
                'bad-undef-val',
                'over-2048',
                'all-bad',
            ),
        }),
    ],
    [
        2,
        fc.record({
            op: fc.constant('scope-where' as const),
            mode: fc.constantFrom<
                | 'valid-all'
                | 'bad-shape'
                | 'bad-shape-arr'
                | 'too-many-terms'
                | 'bad-term'
                | 'bad-term-arr'
                | 'bad-field-or-op'
                | 'transformed-field'
                | 'in-invalid'
                | 'in-empty'
                | 'in-over'
                | 'in-nonarr'
                | 'json-field'
                | 'missing-value'
                | 'undef-value'
                | 'null-order-op'
                | 'all-bad'
            >(
                'valid-all',
                'bad-shape',
                'bad-shape-arr',
                'too-many-terms',
                'bad-term',
                'bad-term-arr',
                'bad-field-or-op',
                'transformed-field',
                'in-invalid',
                'in-empty',
                'in-over',
                'in-nonarr',
                'json-field',
                'missing-value',
                'undef-value',
                'null-order-op',
                'all-bad',
            ),
        }),
    ],
)

const FIELDS_STATES = [
    'scope-helper',
    'config-validated',
    'transform-checked',
    'prepared-ok',
    'prepared-rejected',
    'presented-current',
    'presented-legacy',
    'filter-compiled',
    'filter-rejected',
    'scope-compiled',
    'scope-denied',
] as const

type FieldsState = (typeof FIELDS_STATES)[number]

function reachFields(h: FieldsOp): readonly FieldsState[] {
    switch (h.op) {
        case 'scope-helpers':
            return ['scope-helper']
        case 'config-matrix':
            return ['config-validated']
        case 'adapter-transform':
            return ['transform-checked']
        case 'prepare':
            return [
                h.mode === 'valid-shared-hash' ||
                h.mode === 'input-false-default' ||
                h.mode === 'enum-boolean-number-date'
                    ? 'prepared-ok'
                    : 'prepared-rejected',
            ]
        case 'present':
            return [
                h.mode === 'current-valid' || h.mode === 'output-validator-ok' || h.mode === 'changes-filter'
                    ? 'presented-current'
                    : 'presented-legacy',
            ]
        case 'filter-where':
            return [
                h.mode === 'empty' || h.mode === 'json-str-valid' || h.mode === 'valid-bounds'
                    ? 'filter-compiled'
                    : 'filter-rejected',
            ]
        case 'scope-where':
            return [h.mode === 'valid-all' ? 'scope-compiled' : 'scope-denied']
        default: {
            const neverOp: never = h
            throw new Error(`Unexpected fields op: ${String(neverOp)}`)
        }
    }
}

function modelFields(h: FieldsOp): readonly Entry[] {
    switch (h.op) {
        case 'scope-helpers':
            return [
                [
                    'helpers',
                    {
                        allowEmptyWhere: true,
                        allowFrozen: true,
                        scopeRes: h.empty ? false : { where: [{ field: 'kind', operator: 'in', value: ['a', 'b'] }] },
                    },
                ],
            ]
        case 'config-matrix':
            return [
                [
                    'matrix',
                    {
                        conflictValidator: true,
                        unknownTypeOpt: true,
                        legacyType: true,
                        protoType: true,
                        redeclareCommon: true,
                        conflictStorage: true,
                        diffStorageNullVsObj: true,
                        diffStorageObjVsNull: true,
                        diffStorageBoolVsObj: true,
                        diffStorageObjVsBool: true,
                        diffStorageSameLenDiffKey: true,
                        sharedNestedValid: true,
                        diffEnumLen: true,
                        diffEnumElem: true,
                        diffColMeta: true,
                        maxTypeLenOk: true,
                        overTypeLen: true,
                        badTypeId: true,
                        reservedField: true,
                        reservedFieldSafeCol: true,
                        snakeCollision: true,
                        fieldColId: true,
                        fieldColSchemaStatus: true,
                        fieldColProto: true,
                        fieldColUserSnake: true,
                        badFieldNameIdent: true,
                        badKeyIdent: true,
                        badKeyIdentSafeCol: true,
                        dupFieldCaseDistinctCols: true,
                        customColCaseOnly: true,
                        badSchemaOverride: true,
                        schemaOverrideCollision: true,
                        baseOverrideColConflict: true,
                        baseOverrideColLowerCase: true,
                        baseOverridePairCaseOnly: true,
                        customColRenamedBaseLower: true,
                        customColRenamedBaseSnake: true,
                        baseOverrideColId: true,
                        badFieldsNotObj: true,
                        badFieldsNull: true,
                        badFieldsNum: true,
                        badFieldsArray: true,
                        undefOverrideSkipped: true,
                        emptyOverrideOk: true,
                        badOverrideStr: true,
                        badOverrideArr: true,
                        badOverrideNull: true,
                        badOverrideNum: true,
                        badOverrideExtraKey: true,
                        badOverrideNonStr: true,
                        badOverrideBadIdent: true,
                        nonInputReqNoDefault: true,
                        typeNonInputReqNoDefault: true,
                        inputFalseWithDefaultOk: true,
                        inputTrueAllowed: true,
                        nonInputOptionalOk: true,
                        badModelName: true,
                        nonFilterableJson: true,
                        nonFilterableTransform: true,
                        nonFilterableHidden: true,
                        nonFilterableMissing: true,
                        nonFilterableProto: true,
                        customSchemaModelName: 'custom_notifications',
                        customFieldsMeta: {
                            readAtFieldName: 'read_at_col',
                            readAtReq: false,
                            teamTagReq: false,
                            teamTagNoTransform: true,
                            countSchemaReq: false,
                            sysReturned: false,
                            titleSchemaReq: true,
                        },
                    },
                ],
            ]
        case 'adapter-transform': {
            if (h.mode === 'native-req')
                return [['tx', { inOk: true, inVal: 42, outVal: 'decoded:21', nativeJsonStrOut: '{"K":1}' }]]
            if (h.mode === 'native-opt-null') return [['tx', { inNull: null, outNull: null }]]
            if (h.mode === 'native-bad')
                return [
                    [
                        'tx',
                        {
                            threw: 'APIError',
                            statusCode: 400,
                            code: 'NOTIFICATION_INVALID_FIELDS',
                            message: 'Invalid transformed notification field: numReq',
                        },
                    ],
                ]
            if (h.mode === 'json-valid') return [['tx', { inOk: true, normalized: { ok: true } }]]
            if (h.mode === 'json-bad')
                return [
                    [
                        'tx',
                        {
                            threw: 'APIError',
                            statusCode: 400,
                            code: 'NOTIFICATION_INVALID_FIELDS',
                            message: 'Invalid transformed notification field: optJson',
                        },
                    ],
                ]
            if (h.mode === 'json-out-string')
                return [
                    [
                        'tx',
                        {
                            returned: { decoded: 'val', nested: [1] },
                            strArrOut: ['a', 'b'],
                            numArrOut: [1, 2],
                            scalarOut: '"scalar"',
                            reqJsonNullStr: 'null',
                            plainJsonOut: { k: 2 },
                        },
                    ],
                ]
            if (h.mode === 'json-out-nonstring')
                return [['tx', { returned: { customObj: 9 }, arrJsonStrOut: ['{"k":1}'] }]]
            if (h.mode === 'json-out-bad') return [['tx', { returned: '{broken' }]]
            return [
                [
                    'tx',
                    {
                        returnedNull: null,
                        returnedJsonNull: null,
                        callsBeforeWrapped: 0,
                        wrappedNull: null,
                        callsAfterWrapped: 1,
                        strArrNullStr: 'null',
                    },
                ],
            ]
        }
        case 'prepare': {
            if (h.mode === 'valid-shared-hash') {
                const exactHash = createHash('sha256')
                    .update(
                        '{"optVal":null,"payload":{"a":[1,2],"b":{"x":1,"y":2},"z":3},"title":"Hi","txPayload":{"custom":true},"type":"alert"}',
                    )
                    .digest('hex')
                return [
                    [
                        'prep',
                        {
                            exactHash,
                            sameHash: true,
                            diffValHash: true,
                            arrVsObjHashDiff: true,
                            optTagVal: 'def-1',
                            cloned: true,
                            secretVal: null,
                            otherTypeFieldNull: true,
                            optNullCalls: 0,
                            optValTrimmed: 'opt-ok',
                            optNonNullCalls: 1,
                            txOk: true,
                        },
                    ],
                ]
            }
            if (h.mode === 'unknown-type') {
                return [
                    [
                        'prep',
                        {
                            threw: 'APIError',
                            statusCode: 400,
                            code: 'NOTIFICATION_UNKNOWN_TYPE',
                            message: 'Notification type is not registered',
                        },
                    ],
                ]
            }
            if (h.mode === 'unknown-field') {
                return [
                    [
                        'prep',
                        {
                            threw: 'APIError',
                            statusCode: 400,
                            code: 'NOTIFICATION_INVALID_FIELDS',
                            message: 'Unknown notification field: bogus',
                        },
                    ],
                ]
            }
            if (h.mode === 'input-false-supplied') {
                return [
                    [
                        'prep',
                        {
                            threw: 'APIError',
                            statusCode: 400,
                            code: 'NOTIFICATION_INVALID_FIELDS',
                            message: 'Notification field cannot be supplied: sysVal',
                        },
                    ],
                ]
            }
            if (h.mode === 'validator-issues') {
                return [
                    [
                        'prep',
                        {
                            threw: 'APIError',
                            statusCode: 400,
                            code: 'NOTIFICATION_INVALID_FIELDS',
                            message: 'Notification field does not match its validator',
                            callCountOk: true,
                        },
                    ],
                ]
            }
            if (h.mode === 'required-missing') {
                return [
                    [
                        'prep',
                        {
                            threw: 'APIError',
                            statusCode: 400,
                            code: 'NOTIFICATION_INVALID_FIELDS',
                            message: 'Required notification field: title',
                            callCountOk: true,
                        },
                    ],
                ]
            }
            if (h.mode === 'input-false-default') {
                return [['prep', { systemVal: 'auto', optNull: null }]]
            }
            if (h.mode === 'validator-once-and-throw') {
                return [
                    [
                        'prep',
                        {
                            okCalls: 1,
                            threw: 'APIError',
                            statusCode: 500,
                            code: 'NOTIFICATION_SCHEMA_ERROR',
                            message: 'Notification field validator failed',
                        },
                    ],
                ]
            }
            if (h.mode === 'json-depth-boundary') {
                return [
                    [
                        'prep',
                        { depth32Ok: true, depth33Threw: 'APIError', arrDepth32Ok: true, arrDepth33Threw: 'APIError' },
                    ],
                ]
            }
            if (h.mode === 'json-node-boundary') {
                return [
                    [
                        'prep',
                        {
                            nodes10kOk: true,
                            nodesOverThrew: 'APIError',
                            nestedNodes10kOk: true,
                            nestedNodesOverThrew: 'APIError',
                            objExactOk: true,
                            objOverThrew: 'APIError',
                            undefExactOk: true,
                            undefBudgetOverThrew: 'APIError',
                            overArrSkippedOwnKeys: true,
                            proxyOverThrew: 'APIError',
                        },
                    ],
                ]
            }
            if (h.mode === 'json-bad-shapes') {
                return [
                    [
                        'prep',
                        {
                            nanThrew: true,
                            protoKeyThrew: true,
                            customProtoThrew: true,
                            sparseThrew: true,
                            dateInJsonThrew: true,
                            symKeyThrew: true,
                            nonEnumObjThrew: true,
                            getterObjThrew: true,
                            subArrThrew: true,
                            arrExtraKeyThrew: true,
                            arrGetterThrew: true,
                            arrHiddenThrew: true,
                            circularObjThrew: true,
                            circularArrThrew: true,
                            badArrChildThrew: true,
                            nestedNonEnumThrew: true,
                            nestedGetterThrew: true,
                            undefInArrCode: 'NOTIFICATION_INVALID_FIELDS',
                            nullProtoOk: true,
                            dagSharedOk: true,
                        },
                    ],
                ]
            }
            if (h.mode === 'array-fields') {
                return [
                    [
                        'prep',
                        {
                            strOk: true,
                            badStrThrew: true,
                            badNumThrew: true,
                            badNumNanThrew: true,
                            badStrArrExtraThrew: true,
                            badNumArrExtraThrew: true,
                            badNumObjCode: 'NOTIFICATION_INVALID_FIELDS',
                        },
                    ],
                ]
            }
            return [
                [
                    'prep',
                    {
                        ok: true,
                        nanNumThrew: true,
                        badEnumThrew: true,
                        invalidDateThrew: true,
                        unsupportedTypeThrew: true,
                        unsupportedNumArrThrew: true,
                    },
                ],
            ]
        }
        case 'present': {
            if (h.mode === 'current-valid') {
                return [
                    [
                        'present',
                        {
                            schemaStatus: 'current',
                            hasSecret: false,
                            title: 'Hello',
                            id: 'n1',
                            userId: 'u1',
                            type: 'alert',
                            createdAtIso: '2026-01-01T00:00:00.000Z',
                            hasReadAtDate: true,
                            archivedAt: null,
                            metaOk: true,
                            noRegStatus: 'current',
                            emptyRegStatus: 'current',
                        },
                    ],
                ]
            }
            if (h.mode === 'unregistered-type') {
                return [
                    [
                        'present',
                        {
                            schemaStatus: 'legacy',
                            resType: 'old_kind',
                            badTypeStatus: 'legacy',
                            badHasType: true,
                            badType: '',
                        },
                    ],
                ]
            }
            if (h.mode === 'missing-required') {
                return [['present', { schemaStatus: 'legacy', badTypeStatus: 'legacy' }]]
            }
            if (h.mode === 'bad-types-and-date') {
                return [
                    [
                        'present',
                        {
                            schemaStatus: 'legacy',
                            badDateCoercedNull: true,
                            badStrDateLegacy: 'legacy',
                            badStrDateNull: true,
                            badMetaLegacy: 'legacy',
                            wrongTitleLegacy: 'legacy',
                            wrongTitlePreserved: true,
                        },
                    ],
                ]
            }
            if (h.mode === 'standalone-transform-out') {
                return [
                    [
                        'present',
                        {
                            jsonOkStatus: 'current',
                            dateOkStatus: 'current',
                            badDateLegacy: 'legacy',
                            badProtoLegacy: 'legacy',
                            overNodesLegacy: 'legacy',
                        },
                    ],
                ]
            }
            if (h.mode === 'output-validator-ok') {
                return [
                    [
                        'present',
                        {
                            schemaStatus: 'current',
                            label: 'VALID:hi',
                            optUndefToNull: null,
                            digestDateStatus: 'current',
                        },
                    ],
                ]
            }
            if (h.mode === 'output-validator-bad') {
                return [
                    [
                        'present',
                        {
                            throwLegacy: 'legacy',
                            throwNull: true,
                            reqNullLegacy: 'legacy',
                            reqRowNullLegacy: 'legacy',
                            badDateLegacy: 'legacy',
                            badDateNull: true,
                            badArrOutLegacy: 'legacy',
                            badArrOutNull: true,
                        },
                    ],
                ]
            }
            return [
                [
                    'present',
                    {
                        hasTitle: true,
                        hasOwnTypeField: true,
                        hasHidden: false,
                        hasOtherTypeField: false,
                        hasType: true,
                        hasExtra: true,
                        unregHasTitle: true,
                        unregHasSummary: false,
                        unregHasSecret: false,
                    },
                ],
            ]
        }
        case 'filter-where': {
            if (h.mode === 'empty') return [['filter', { len: 0 }]]
            if (h.mode === 'json-str-valid') {
                return [
                    [
                        'filter',
                        {
                            fields: [
                                { field: 'tag', value: 'news' },
                                { field: 'dueAt', isDate: true },
                                { field: 'note', value: null },
                            ],
                        },
                    ],
                ]
            }
            if (h.mode === 'valid-bounds') {
                return [['filter', { count: 16, tagLen: 2048, hasNum: true, hasBool: true, hasDate: true }]]
            }
            const messages: Record<
                Exclude<
                    Extract<FieldsOp, { op: 'filter-where' }>['mode'],
                    'empty' | 'json-str-valid' | 'valid-bounds' | 'all-bad'
                >,
                string
            > = {
                'str-oversized': 'Notification field filters are too large',
                'bad-json': 'Invalid notification field filters',
                'not-obj': 'Expected notification field filters',
                'too-many': 'Too many notification field filters',
                'not-filterable': 'Notification field is not filterable: secret',
                'bad-val-type': 'Invalid notification filter value: tag',
                'bad-undef-val': 'Invalid notification filter value: tag',
                'over-2048': 'Invalid notification filter value: tag',
            }
            if (h.mode === 'all-bad') {
                const allMessages: ReadonlyArray<readonly [string, string]> = [
                    ...Object.entries(messages),
                    ['null-input', 'Expected notification field filters'],
                    ['num-input', 'Expected notification field filters'],
                    ['unknown-field', 'Notification field is not filterable: missing'],
                    ['proto-field', 'Notification field is not filterable: toString'],
                ]
                return [
                    [
                        'filter',
                        Object.fromEntries(
                            allMessages.map(([k, message]) => [
                                k,
                                {
                                    threw: 'APIError',
                                    statusCode: 400,
                                    code: 'NOTIFICATION_INVALID_FIELDS',
                                    message,
                                },
                            ]),
                        ),
                    ],
                ]
            }
            const mode = h.mode
            return [
                [
                    'filter',
                    {
                        threw: 'APIError',
                        statusCode: 400,
                        code: 'NOTIFICATION_INVALID_FIELDS',
                        message: messages[mode],
                    },
                ],
            ]
        }
        case 'scope-where': {
            if (h.mode === 'valid-all') {
                return [
                    [
                        'scope',
                        {
                            count: 20,
                            in1Len: 1,
                            in100Len: 100,
                            allAnd: true,
                            terms: [
                                { field: 'id', operator: 'eq', value: 'n1', connector: 'AND' },
                                { field: 'tag', operator: 'in', value: ['a', 'b'], connector: 'AND' },
                                { field: 'createdAt', operator: 'gte', isDate: true, connector: 'AND' },
                                { field: 'readAt', operator: 'eq', value: null, connector: 'AND' },
                            ],
                        },
                    ],
                ]
            }
            const denied = {
                threw: 'APIError',
                statusCode: 403,
                code: 'NOTIFICATION_ACCESS_DENIED',
                message: 'Invalid notification list access scope',
            }
            if (h.mode === 'all-bad') {
                const badScopeKeys = [
                    'bad-shape',
                    'bad-shape-arr',
                    'too-many-terms',
                    'bad-term',
                    'bad-term-arr',
                    'bad-field-or-op',
                    'transformed-field',
                    'in-invalid',
                    'in-empty',
                    'in-over',
                    'in-nonarr',
                    'json-field',
                    'missing-value',
                    'undef-value',
                    'null-order-op',
                    'null-scope',
                    'num-scope',
                    'nope-where',
                    'term-null',
                    'term-num',
                    'field-num',
                    'field-unknown',
                    'field-proto',
                    'op-num',
                    'in-null-elem',
                    'in-num-elem',
                ] as const
                return [['scope', Object.fromEntries(badScopeKeys.map((k) => [k, denied]))]]
            }
            return [['scope', denied]]
        }
        default: {
            const neverOp: never = h
            throw new Error(`Unexpected fields op: ${String(neverOp)}`)
        }
    }
}

oracleProperty<FieldsOp, readonly Entry[]>({
    id: 'fields/model-prepare-present-and-filters',
    owns: ['packages/better-notif/src/fields.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'For every scope helper, schema config matrix, adapter transform, prepare normalization/hashing/JSON-budget scenario, present/changes degradation, filterWhere, and scopeWhere check, fields.ts rejects collisions/bounds deterministically, invokes validators once, preserves transform.output -> JSON decoding, degrades invalid stored rows to legacy, and builds ANDed adapter filters.',
        authority: 'packages/better-notif/src/fields.ts and test/integration/schemas.test.ts.',
        limits: 'Tests model helpers in memory without running SQL queries.',
    },
    histories: {
        arbitrary: fieldsOpArb,
        runs: 150,
        fixedSeeds: SEEDS,
        states: FIELDS_STATES,
        constructed: [
            { name: 'scope-helpers', enters: ['scope-helper'], build: () => ({ op: 'scope-helpers', empty: false }) },
            { name: 'config-matrix', enters: ['config-validated'], build: () => ({ op: 'config-matrix' }) },
            {
                name: 'tx-json-string',
                enters: ['transform-checked'],
                build: () => ({ op: 'adapter-transform', mode: 'json-out-string' }),
            },
            {
                name: 'tx-native-bad',
                enters: ['transform-checked'],
                build: () => ({ op: 'adapter-transform', mode: 'native-bad' }),
            },
            { name: 'prep-hash', enters: ['prepared-ok'], build: () => ({ op: 'prepare', mode: 'valid-shared-hash' }) },
            {
                name: 'prep-depth',
                enters: ['prepared-rejected'],
                build: () => ({ op: 'prepare', mode: 'json-depth-boundary' }),
            },
            {
                name: 'prep-nodes',
                enters: ['prepared-rejected'],
                build: () => ({ op: 'prepare', mode: 'json-node-boundary' }),
            },
            {
                name: 'prep-arrays',
                enters: ['prepared-rejected'],
                build: () => ({ op: 'prepare', mode: 'array-fields' }),
            },
            {
                name: 'prep-primitives',
                enters: ['prepared-ok'],
                build: () => ({ op: 'prepare', mode: 'enum-boolean-number-date' }),
            },
            {
                name: 'present-cur',
                enters: ['presented-current'],
                build: () => ({ op: 'present', mode: 'current-valid' }),
            },
            {
                name: 'present-legacy',
                enters: ['presented-legacy'],
                build: () => ({ op: 'present', mode: 'standalone-transform-out' }),
            },
            {
                name: 'filter-ok',
                enters: ['filter-compiled'],
                build: () => ({ op: 'filter-where', mode: 'json-str-valid' }),
            },
            {
                name: 'filter-bad',
                enters: ['filter-rejected'],
                build: () => ({ op: 'filter-where', mode: 'all-bad' }),
            },
            { name: 'scope-ok', enters: ['scope-compiled'], build: () => ({ op: 'scope-where', mode: 'valid-all' }) },
            { name: 'scope-bad', enters: ['scope-denied'], build: () => ({ op: 'scope-where', mode: 'all-bad' }) },
        ],
    },
    reached: reachFields,
    model: modelFields,
    driver: async (h, observe) => {
        try {
            if (h.op === 'scope-helpers') {
                observe('helpers', {
                    allowEmptyWhere: allowAllScope.where.length === 0,
                    allowFrozen: Object.isFrozen(allowAllScope) && Object.isFrozen(allowAllScope.where),
                    scopeRes: h.empty ? scopeIn('kind', []) : scopeIn('kind', ['a', 'a', 'b']),
                })
                return
            }

            if (h.op === 'config-matrix') {
                const s = z.string()
                const customModel = createNotificationModel(
                    {
                        teamTag: { type: 'string', required: false },
                        prio: { type: ['low', 'high'], required: false },
                        sysRet: { type: 'string', input: false, defaultValue: 'v', returned: false },
                    },
                    { alert: { fields: { count: { type: 'number', required: true } } } },
                    { modelName: 'custom_notifications', fields: { readAt: { fieldName: 'read_at_col' } } },
                    ['teamTag', 'prio'],
                )
                const reqSharedModel = createNotificationModel({ title: { type: 'string' } }, undefined)
                observe('matrix', {
                    conflictValidator: throwsErr(() =>
                        createNotificationModel(
                            { x: { type: 'string', validate: s, validator: { input: s } } },
                            undefined,
                        ),
                    ),
                    unknownTypeOpt: throwsErr(() =>
                        createNotificationModel(undefined, { alert: { extra: 1 } } as unknown as Record<string, never>),
                    ),
                    legacyType: throwsErr(() => createNotificationModel(undefined, { legacy: {} })),
                    protoType: throwsErr(() =>
                        createNotificationModel(
                            undefined,
                            Object.defineProperty({}, '__proto__', { value: {}, enumerable: true }),
                        ),
                    ),
                    redeclareCommon: throwsErr(() =>
                        createNotificationModel(
                            { x: { type: 'string' } },
                            { a: { fields: { x: { type: 'string' } } } },
                        ),
                    ),
                    conflictStorage: throwsMsg(
                        () =>
                            createNotificationModel(undefined, {
                                a: { fields: { x: { type: 'string' } } },
                                b: { fields: { x: { type: 'number' } } },
                            }),
                        'Conflicting notification storage definitions:',
                    ),
                    diffStorageNullVsObj: throwsMsg(
                        () =>
                            createNotificationModel(undefined, {
                                a: { fields: { x: { type: 'string', references: null as never } } },
                                b: { fields: { x: { type: 'string', references: { model: 'u', field: 'id' } } } },
                            }),
                        'Conflicting notification storage definitions:',
                    ),
                    diffStorageObjVsNull: throwsMsg(
                        () =>
                            createNotificationModel(undefined, {
                                a: { fields: { x: { type: 'string', references: { model: 'u', field: 'id' } } } },
                                b: { fields: { x: { type: 'string', references: null as never } } },
                            }),
                        'Conflicting notification storage definitions:',
                    ),
                    diffStorageBoolVsObj: throwsMsg(
                        () =>
                            createNotificationModel(undefined, {
                                a: { fields: { x: { type: 'string', index: true } } },
                                b: { fields: { x: { type: 'string', index: {} as never } } },
                            }),
                        'Conflicting notification storage definitions:',
                    ),
                    diffStorageObjVsBool: throwsMsg(
                        () =>
                            createNotificationModel(undefined, {
                                a: { fields: { x: { type: 'string', index: {} as never } } },
                                b: { fields: { x: { type: 'string', index: true } } },
                            }),
                        'Conflicting notification storage definitions:',
                    ),
                    diffStorageSameLenDiffKey: throwsMsg(
                        () =>
                            createNotificationModel(undefined, {
                                a: { fields: { x: { type: 'string', index: true } } },
                                b: { fields: { x: { type: 'string', unique: true } } },
                            }),
                        'Conflicting notification storage definitions:',
                    ),
                    sharedNestedValid: !throwsErr(() =>
                        createNotificationModel(undefined, {
                            a: { fields: { level: { type: ['low', 'high'], required: true, validate: s } } },
                            b: { fields: { level: { type: ['low', 'high'], required: false } } },
                        }),
                    ),
                    diffEnumLen: throwsErr(() =>
                        createNotificationModel(undefined, {
                            a: { fields: { level: { type: ['a', 'b'] } } },
                            b: { fields: { level: { type: ['a'] } } },
                        }),
                    ),
                    diffEnumElem: throwsErr(() =>
                        createNotificationModel(undefined, {
                            a: { fields: { level: { type: ['a', 'b'] } } },
                            b: { fields: { level: { type: ['a', 'c'] } } },
                        }),
                    ),
                    diffColMeta: throwsErr(() =>
                        createNotificationModel(undefined, {
                            a: { fields: { x: { type: 'string', fieldName: 'col_a' } } },
                            b: { fields: { x: { type: 'string', fieldName: 'col_b' } } },
                        }),
                    ),
                    maxTypeLenOk: !throwsErr(() => createNotificationModel(undefined, { ['t'.repeat(100)]: {} })),
                    overTypeLen: throwsErr(() => createNotificationModel(undefined, { ['t'.repeat(101)]: {} })),
                    badTypeId: throwsErr(() => createNotificationModel(undefined, { '': {} })),
                    reservedField: throwsErr(() =>
                        createNotificationModel({ toString: { type: 'string' as const } } as never, undefined),
                    ),
                    reservedFieldSafeCol: throwsMsg(
                        () =>
                            createNotificationModel(
                                { toString: { type: 'string' as const, fieldName: 'safe_col' } } as never,
                                undefined,
                            ),
                        'Invalid notification field name:',
                    ),
                    snakeCollision: throwsErr(() =>
                        createNotificationModel({ teamId: { type: 'string' }, team_id: { type: 'string' } }, undefined),
                    ),
                    fieldColId: throwsErr(() =>
                        createNotificationModel({ tag: { type: 'string', fieldName: 'id' } }, undefined),
                    ),
                    fieldColSchemaStatus: throwsErr(() =>
                        createNotificationModel({ tag: { type: 'string', fieldName: 'schema_status' } }, undefined),
                    ),
                    fieldColProto: throwsErr(() =>
                        createNotificationModel({ tag: { type: 'string', fieldName: 'prototype' } }, undefined),
                    ),
                    fieldColUserSnake: throwsErr(() =>
                        createNotificationModel({ tag: { type: 'string', fieldName: 'user_id' } }, undefined),
                    ),
                    badFieldNameIdent: throwsErr(() =>
                        createNotificationModel({ tag: { type: 'string', fieldName: '1bad' } }, undefined),
                    ),
                    badKeyIdent: throwsErr(() => createNotificationModel({ ['1bad']: { type: 'string' } }, undefined)),
                    badKeyIdentSafeCol: throwsMsg(
                        () =>
                            createNotificationModel({ ['1bad']: { type: 'string', fieldName: 'safe_col' } }, undefined),
                        'Invalid notification field name:',
                    ),
                    dupFieldCaseDistinctCols: throwsMsg(
                        () =>
                            createNotificationModel(
                                {
                                    myTag: { type: 'string', fieldName: 'col_a' },
                                    mytag: { type: 'string', fieldName: 'col_b' },
                                },
                                undefined,
                            ),
                        'Invalid notification field name:',
                    ),
                    customColCaseOnly: throwsMsg(
                        () =>
                            createNotificationModel(
                                {
                                    a: { type: 'string', fieldName: 'myCol' },
                                    b: { type: 'string', fieldName: 'mycol' },
                                },
                                undefined,
                            ),
                        'Conflicting notification column:',
                    ),
                    badSchemaOverride: throwsErr(() =>
                        createNotificationModel(undefined, undefined, {
                            fields: { unknownBase: { fieldName: 'u' } } as unknown as { readAt: { fieldName: string } },
                        }),
                    ),
                    schemaOverrideCollision: throwsErr(() =>
                        createNotificationModel({ customCol: { type: 'string', fieldName: 'shared_col' } }, undefined, {
                            fields: { readAt: { fieldName: 'shared_col' } },
                        }),
                    ),
                    baseOverrideColConflict: throwsErr(() =>
                        createNotificationModel(undefined, undefined, { fields: { readAt: { fieldName: 'user_id' } } }),
                    ),
                    baseOverrideColLowerCase: throwsMsg(
                        () =>
                            createNotificationModel(undefined, undefined, {
                                fields: { readAt: { fieldName: 'schemastatus' } },
                            }),
                        'Conflicting notification column:',
                    ),
                    baseOverridePairCaseOnly: throwsMsg(
                        () =>
                            createNotificationModel(undefined, undefined, {
                                fields: { readAt: { fieldName: 'myCol' }, archivedAt: { fieldName: 'mycol' } },
                            }),
                        'Conflicting notification column:',
                    ),
                    customColRenamedBaseLower: throwsMsg(
                        () =>
                            createNotificationModel({ tag: { type: 'string', fieldName: 'readat' } }, undefined, {
                                fields: { readAt: { fieldName: 'read_at_col' } },
                            }),
                        'Conflicting notification column:',
                    ),
                    customColRenamedBaseSnake: throwsMsg(
                        () =>
                            createNotificationModel({ tag: { type: 'string', fieldName: 'read_at' } }, undefined, {
                                fields: { readAt: { fieldName: 'read_at_col' } },
                            }),
                        'Conflicting notification column:',
                    ),
                    baseOverrideColId: throwsErr(() =>
                        createNotificationModel(undefined, undefined, { fields: { readAt: { fieldName: 'id' } } }),
                    ),
                    badFieldsNotObj: throwsMsg(
                        () => createNotificationModel(undefined, undefined, { fields: 'bad' } as never),
                        'Invalid notification schema fields',
                    ),
                    badFieldsNull: throwsMsg(
                        () => createNotificationModel(undefined, undefined, { fields: null } as never),
                        'Invalid notification schema fields',
                    ),
                    badFieldsNum: throwsMsg(
                        () => createNotificationModel(undefined, undefined, { fields: 123 } as never),
                        'Invalid notification schema fields',
                    ),
                    badFieldsArray: throwsMsg(
                        () => createNotificationModel(undefined, undefined, { fields: [] } as never),
                        'Invalid notification schema fields',
                    ),
                    undefOverrideSkipped: !throwsErr(() =>
                        createNotificationModel(undefined, undefined, { fields: { readAt: undefined } }),
                    ),
                    emptyOverrideOk: !throwsErr(() =>
                        createNotificationModel(undefined, undefined, { fields: { readAt: {} } }),
                    ),
                    badOverrideStr: throwsMsg(
                        () => createNotificationModel(undefined, undefined, { fields: { readAt: 'bad' } } as never),
                        'Invalid notification schema field:',
                    ),
                    badOverrideArr: throwsMsg(
                        () => createNotificationModel(undefined, undefined, { fields: { readAt: [] } } as never),
                        'Invalid notification schema field:',
                    ),
                    badOverrideNull: throwsMsg(
                        () => createNotificationModel(undefined, undefined, { fields: { readAt: null } } as never),
                        'Invalid notification schema field:',
                    ),
                    badOverrideNum: throwsMsg(
                        () => createNotificationModel(undefined, undefined, { fields: { readAt: 123 } } as never),
                        'Invalid notification schema field:',
                    ),
                    badOverrideExtraKey: throwsErr(() =>
                        createNotificationModel(undefined, undefined, { fields: { readAt: { extra: 1 } } } as never),
                    ),
                    badOverrideNonStr: throwsErr(() =>
                        createNotificationModel(undefined, undefined, {
                            fields: { readAt: { fieldName: 123 } },
                        } as never),
                    ),
                    badOverrideBadIdent: throwsErr(() =>
                        createNotificationModel(undefined, undefined, {
                            fields: { readAt: { fieldName: '1bad' } },
                        }),
                    ),
                    nonInputReqNoDefault: throwsErr(() =>
                        createNotificationModel({ sys: { type: 'string', input: false, required: true } }, undefined),
                    ),
                    typeNonInputReqNoDefault: throwsErr(() =>
                        createNotificationModel(undefined, {
                            alert: { fields: { sys: { type: 'string', input: false, required: true } } },
                        }),
                    ),
                    inputFalseWithDefaultOk: !throwsErr(() =>
                        createNotificationModel(
                            { sys: { type: 'string', input: false, required: true, defaultValue: 'ok' } },
                            undefined,
                        ),
                    ),
                    inputTrueAllowed: !throwsErr(() =>
                        createNotificationModel({ ok: { type: 'string', input: true, required: true } }, undefined),
                    ),
                    nonInputOptionalOk: !throwsErr(() =>
                        createNotificationModel({ opt: { type: 'string', input: false, required: false } }, undefined),
                    ),
                    badModelName: throwsErr(() => createNotificationModel(undefined, undefined, { modelName: 'User' })),
                    nonFilterableJson: throwsErr(() =>
                        createNotificationModel({ meta: { type: 'json' } }, undefined, undefined, [
                            'meta',
                        ] as unknown as never[]),
                    ),
                    nonFilterableTransform: throwsErr(() =>
                        createNotificationModel(
                            { meta: { type: 'string', transform: { input: (v: string) => v } } },
                            undefined,
                            undefined,
                            ['meta'] as unknown as never[],
                        ),
                    ),
                    nonFilterableHidden: throwsErr(() =>
                        createNotificationModel({ meta: { type: 'string', returned: false } }, undefined, undefined, [
                            'meta',
                        ] as unknown as never[]),
                    ),
                    nonFilterableMissing: throwsMsg(
                        () =>
                            createNotificationModel(undefined, undefined, undefined, ['missing'] as unknown as never[]),
                        'Notification field cannot be filtered:',
                    ),
                    nonFilterableProto: throwsMsg(
                        () =>
                            createNotificationModel(undefined, undefined, undefined, [
                                'toString',
                            ] as unknown as never[]),
                        'Notification field cannot be filtered:',
                    ),
                    customSchemaModelName: customModel.schema.notification.modelName,
                    customFieldsMeta: {
                        readAtFieldName: customModel.schema.notification.fields.readAt?.fieldName,
                        readAtReq: customModel.schema.notification.fields.readAt?.required,
                        teamTagReq: customModel.schema.notification.fields.teamTag?.required,
                        teamTagNoTransform: customModel.schema.notification.fields.teamTag?.transform === undefined,
                        countSchemaReq: customModel.schema.notification.fields.count?.required,
                        sysReturned: customModel.schema.notification.fields.sysRet?.returned,
                        titleSchemaReq: reqSharedModel.schema.notification.fields.title?.required,
                    },
                })
                return
            }

            if (h.op === 'adapter-transform') {
                let optJsonOutCalls = 0
                const txModel = createNotificationModel(
                    {
                        numReq: {
                            type: 'number',
                            transform: {
                                input: (v: number) => (v < 0 ? 'bad-type' : v * 2),
                                output: (v: number) => `decoded:${v / 2}`,
                            },
                        },
                        optNative: {
                            type: 'string',
                            required: false,
                            transform: { input: (v: string) => v.trim(), output: (v: string) => v.toUpperCase() },
                        },
                        optJson: {
                            type: 'json',
                            required: false,
                            transform: {
                                input: (v: unknown) => v,
                                output: (raw: unknown) => {
                                    optJsonOutCalls++
                                    if (typeof raw === 'string' && raw.startsWith('wrap:')) return raw.slice(5)
                                    return raw
                                },
                            },
                        },
                        reqJson: {
                            type: 'json',
                            required: true,
                            transform: {
                                input: (v: unknown) => v,
                                output: (raw: unknown) => {
                                    if (typeof raw === 'string' && raw.startsWith('wrap:')) return raw.slice(5)
                                    return raw
                                },
                            },
                        },
                        plainJson: { type: 'json', required: false },
                        strArr: { type: 'string[]', required: false },
                        numArr: { type: 'number[]', required: false },
                    },
                    undefined,
                )
                const fields = txModel.schema.notification.fields
                const numTx = fields.numReq!.transform!
                const optNativeTx = fields.optNative!.transform!
                const optJsonTx = fields.optJson!.transform!
                const reqJsonTx = fields.reqJson!.transform!
                const plainJsonTx = fields.plainJson!.transform!
                const strArrTx = fields.strArr!.transform!
                const numArrTx = fields.numArr!.transform!

                if (h.mode === 'native-req') {
                    const inVal = (await numTx.input!(21)) as number
                    const outVal = (await numTx.output!(inVal)) as string
                    const nativeJsonStrOut = await optNativeTx.output!('{"k":1}')
                    observe('tx', { inOk: inVal === 42, inVal, outVal, nativeJsonStrOut })
                    return
                }
                if (h.mode === 'native-opt-null') {
                    observe('tx', {
                        inNull: await optNativeTx.input!(null),
                        outNull: await optNativeTx.output!(null),
                    })
                    return
                }
                if (h.mode === 'native-bad') {
                    const r = await settled(() => Promise.resolve(numTx.input!(-1)))
                    observe('tx', r)
                    return
                }
                if (h.mode === 'json-valid') {
                    const res = await optJsonTx.input!({ ok: true, undef: undefined })
                    observe('tx', { inOk: true, normalized: res })
                    return
                }
                if (h.mode === 'json-bad') {
                    const r = await settled(() => Promise.resolve(optJsonTx.input!('primitive-not-container')))
                    observe('tx', r)
                    return
                }
                if (h.mode === 'json-out-string') {
                    const returned = await optJsonTx.output!('wrap:{"decoded":"val","nested":[1]}')
                    observe('tx', {
                        returned,
                        strArrOut: await strArrTx.output!('["a","b"]'),
                        numArrOut: await numArrTx.output!('[1,2]'),
                        scalarOut: await reqJsonTx.output!('wrap:"scalar"'),
                        reqJsonNullStr: await reqJsonTx.output!('wrap:null'),
                        plainJsonOut: await plainJsonTx.output!('{"k":2}'),
                    })
                    return
                }
                if (h.mode === 'json-out-nonstring') {
                    const returned = await optJsonTx.output!({ customObj: 9 })
                    const arrJsonStrOut = await optJsonTx.output!(['{"k":1}'])
                    observe('tx', { returned, arrJsonStrOut })
                    return
                }
                if (h.mode === 'json-out-bad') {
                    const returned = await optJsonTx.output!('{broken')
                    observe('tx', { returned })
                    return
                }
                const returnedNull = await optJsonTx.output!(null)
                const returnedJsonNull = await optJsonTx.output!('null')
                const callsBeforeWrapped = optJsonOutCalls
                const wrappedNull = await optJsonTx.output!('wrap:null')
                const callsAfterWrapped = optJsonOutCalls
                const strArrNullStr = await strArrTx.output!('null')
                observe('tx', {
                    returnedNull,
                    returnedJsonNull,
                    callsBeforeWrapped,
                    wrappedNull,
                    callsAfterWrapped,
                    strArrNullStr,
                })
                return
            }

            if (h.op === 'prepare') {
                let inputCalls = 0
                let optValCalls = 0
                let defSeq = 0
                const spyValidator = z.string().transform((s) => {
                    inputCalls++
                    return s.trim()
                })
                const spyOptVal = z.string().transform((s) => {
                    optValCalls++
                    return s.trim()
                })
                const m = createNotificationModel(
                    {
                        title: { type: 'string', validate: spyValidator },
                        optVal: { type: 'string', required: false, validate: spyOptVal },
                        optTag: { type: 'string', required: false, defaultValue: () => `def-${++defSeq}` },
                        sysVal: { type: 'string', input: false, defaultValue: 'auto' },
                        secret: { type: 'string', required: false, returned: false },
                    },
                    {
                        alert: {
                            fields: {
                                payload: { type: 'json', required: false },
                                txPayload: { type: 'json', required: false, transform: { input: (v: unknown) => v } },
                                tags: { type: 'string[]', required: false },
                                nums: { type: 'number[]', required: false },
                                level: { type: ['low', 'high'], required: false },
                                qty: { type: 'number', required: false },
                                flag: { type: 'boolean', required: false },
                                at: { type: 'date', required: false },
                            },
                        },
                        boom: {
                            fields: {
                                failing: {
                                    type: 'string',
                                    validator: {
                                        input: {
                                            '~standard': {
                                                version: 1,
                                                vendor: 'test',
                                                validate: () => {
                                                    throw new Error('boom-val')
                                                },
                                            },
                                        },
                                    },
                                },
                            },
                        },
                    },
                )

                if (h.mode === 'valid-shared-hash') {
                    const a = await m.prepare({
                        type: 'alert',
                        title: ' Hi ',
                        optVal: null,
                        payload: { z: 3, a: [1, 2], b: { x: 1, y: 2 } },
                        txPayload: { custom: true },
                    } as never)
                    const b = await m.prepare({
                        type: 'alert',
                        title: 'Hi',
                        optVal: null,
                        payload: { b: { y: 2, x: 1 }, a: [1, 2], z: 3 },
                        optTag: undefined,
                        txPayload: { custom: true },
                    } as never)
                    const c = await m.prepare({
                        type: 'alert',
                        title: 'Other',
                        optVal: null,
                        payload: { a: [1, 2], b: { x: 1, y: 2 }, z: 3 },
                        txPayload: { custom: true },
                    } as never)
                    const d = await m.prepare({
                        type: 'alert',
                        title: ' Hi ',
                        optVal: null,
                        payload: { z: 3, a: { '0': 1, '1': 2 }, b: { x: 1, y: 2 } },
                        txPayload: { custom: true },
                    } as never)
                    const optNullCalls = optValCalls
                    const e = await m.prepare({
                        type: 'alert',
                        title: ' Hi ',
                        optVal: '  opt-ok  ',
                    } as never)
                    observe('prep', {
                        exactHash: a.contentHash,
                        sameHash: a.contentHash === b.contentHash,
                        diffValHash: a.contentHash !== c.contentHash,
                        arrVsObjHashDiff: a.contentHash !== d.contentHash,
                        optTagVal: a.content.optTag,
                        cloned: a.content !== (b.content as unknown),
                        secretVal: a.content.secret,
                        otherTypeFieldNull: Object.hasOwn(a.content, 'failing') && a.content.failing === null,
                        optNullCalls,
                        optValTrimmed: e.content.optVal,
                        optNonNullCalls: optValCalls,
                        txOk: (a.content.txPayload as { custom?: boolean } | undefined)?.custom === true,
                    })
                    return
                }
                if (h.mode === 'unknown-type') {
                    observe('prep', await settled(() => m.prepare({ type: 'missing', title: 'x' } as never)))
                    return
                }
                if (h.mode === 'unknown-field') {
                    observe('prep', await settled(() => m.prepare({ type: 'alert', title: 'x', bogus: 1 } as never)))
                    return
                }
                if (h.mode === 'input-false-supplied') {
                    observe(
                        'prep',
                        await settled(() => m.prepare({ type: 'alert', title: 'x', sysVal: 'bad' } as never)),
                    )
                    return
                }
                if (h.mode === 'input-false-default') {
                    const res = await m.prepare({ type: 'alert', title: 'x' } as never)
                    const rec = res.content
                    observe('prep', { systemVal: rec.sysVal, optNull: rec.qty })
                    return
                }
                if (h.mode === 'validator-once-and-throw') {
                    await m.prepare({ type: 'alert', title: ' ok ' } as never)
                    const okCalls = inputCalls
                    const err = await settled(() => m.prepare({ type: 'boom', title: 'x', failing: 'v' } as never))
                    observe('prep', { okCalls, ...err })
                    return
                }
                if (h.mode === 'validator-issues') {
                    const r = await settled(() => m.prepare({ type: 'alert', title: 123 } as never))
                    observe('prep', { ...r, callCountOk: inputCalls === 0 })
                    return
                }
                if (h.mode === 'required-missing') {
                    const r = await settled(() => m.prepare({ type: 'alert' } as never))
                    observe('prep', { ...r, callCountOk: inputCalls === 0 })
                    return
                }
                if (h.mode === 'json-depth-boundary') {
                    const d32 = await m.prepare({ type: 'alert', title: 'x', payload: makeDepth(32) } as never)
                    const d33 = await settled(() =>
                        m.prepare({ type: 'alert', title: 'x', payload: makeDepth(33) } as never),
                    )
                    const a32 = await m.prepare({ type: 'alert', title: 'x', payload: makeArrayDepth(32) } as never)
                    const a33 = await settled(() =>
                        m.prepare({ type: 'alert', title: 'x', payload: makeArrayDepth(33) } as never),
                    )
                    observe('prep', {
                        depth32Ok: Boolean(d32.contentHash),
                        depth33Threw: 'threw' in d33 ? d33.threw : null,
                        arrDepth32Ok: Boolean(a32.contentHash),
                        arrDepth33Threw: 'threw' in a33 ? a33.threw : null,
                    })
                    return
                }
                if (h.mode === 'json-node-boundary') {
                    const ok = await m.prepare({ type: 'alert', title: 'x', payload: EXACT_ARR } as never)
                    const over = await settled(() =>
                        m.prepare({ type: 'alert', title: 'x', payload: OVER_ARR } as never),
                    )
                    const nestedOk = await m.prepare({ type: 'alert', title: 'x', payload: NESTED_EXACT } as never)
                    const nestedFail = await settled(() =>
                        m.prepare({ type: 'alert', title: 'x', payload: NESTED_OVER } as never),
                    )
                    const objOk = await m.prepare({ type: 'alert', title: 'x', payload: OBJ_EXACT } as never)
                    const objFail = await settled(() =>
                        m.prepare({ type: 'alert', title: 'x', payload: OBJ_OVER } as never),
                    )
                    const uOk = await m.prepare({ type: 'alert', title: 'x', payload: UNDEF_EXACT } as never)
                    const uFail = await settled(() =>
                        m.prepare({ type: 'alert', title: 'x', payload: UNDEF_OVER } as never),
                    )
                    let ownKeysCalled = false
                    const proxyOverArr = new Proxy(OVER_ARR, {
                        ownKeys(target) {
                            ownKeysCalled = true
                            return Reflect.ownKeys(target)
                        },
                    })
                    const proxyOver = await settled(() =>
                        m.prepare({ type: 'alert', title: 'x', payload: proxyOverArr } as never),
                    )
                    observe('prep', {
                        nodes10kOk: Boolean(ok.contentHash),
                        nodesOverThrew: 'threw' in over ? over.threw : null,
                        nestedNodes10kOk: Boolean(nestedOk.contentHash),
                        nestedNodesOverThrew: 'threw' in nestedFail ? nestedFail.threw : null,
                        objExactOk: Boolean(objOk.contentHash),
                        objOverThrew: 'threw' in objFail ? objFail.threw : null,
                        undefExactOk: Boolean(uOk.contentHash),
                        undefBudgetOverThrew: 'threw' in uFail ? uFail.threw : null,
                        overArrSkippedOwnKeys: !ownKeysCalled,
                        proxyOverThrew: 'threw' in proxyOver ? proxyOver.threw : null,
                    })
                    return
                }
                if (h.mode === 'json-bad-shapes') {
                    const sparse: unknown[] = [1]
                    sparse[2] = 3
                    const nonEnumObj = Object.defineProperty({ a: 1 }, 'hidden', { value: 2, enumerable: false })
                    const getterObj = Object.defineProperty({}, 'g', { get: () => 1, enumerable: true })
                    const subArr = Object.assign(new CustomJsonSubArray(), [1, 2])
                    const arrExtra = Object.assign([1], { extra: 2 })
                    const arrGetter = [1]
                    Object.defineProperty(arrGetter, 0, { get: () => 1, enumerable: true })
                    const arrHidden = [1]
                    Object.defineProperty(arrHidden, 0, { value: 1, enumerable: false })
                    const circObj: Record<string, unknown> = {}
                    circObj.self = circObj
                    const circArr: unknown[] = []
                    circArr.push(circArr)
                    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { ok: 1 })
                    const sharedObj = { x: 1 }
                    const sharedArr = [2]
                    observe('prep', {
                        nanThrew:
                            'threw' in
                            (await settled(() =>
                                m.prepare({ type: 'alert', title: 'x', payload: { n: Number.NaN } } as never),
                            )),
                        protoKeyThrew:
                            'threw' in
                            (await settled(() =>
                                m.prepare({
                                    type: 'alert',
                                    title: 'x',
                                    payload: Object.defineProperty({}, '__proto__', { value: 1, enumerable: true }),
                                } as never),
                            )),
                        customProtoThrew:
                            'threw' in
                            (await settled(() =>
                                m.prepare({ type: 'alert', title: 'x', payload: new CustomJsonBox() } as never),
                            )),
                        sparseThrew:
                            'threw' in
                            (await settled(() => m.prepare({ type: 'alert', title: 'x', payload: sparse } as never))),
                        dateInJsonThrew:
                            'threw' in
                            (await settled(() =>
                                m.prepare({ type: 'alert', title: 'x', payload: { d: new Date() } } as never),
                            )),
                        symKeyThrew:
                            'threw' in
                            (await settled(() =>
                                m.prepare({ type: 'alert', title: 'x', payload: { [Symbol('s')]: 1 } } as never),
                            )),
                        nonEnumObjThrew:
                            'threw' in
                            (await settled(() =>
                                m.prepare({ type: 'alert', title: 'x', payload: nonEnumObj } as never),
                            )),
                        getterObjThrew:
                            'threw' in
                            (await settled(() =>
                                m.prepare({ type: 'alert', title: 'x', payload: getterObj } as never),
                            )),
                        subArrThrew:
                            'threw' in
                            (await settled(() => m.prepare({ type: 'alert', title: 'x', payload: subArr } as never))),
                        arrExtraKeyThrew:
                            'threw' in
                            (await settled(() => m.prepare({ type: 'alert', title: 'x', payload: arrExtra } as never))),
                        arrGetterThrew:
                            'threw' in
                            (await settled(() =>
                                m.prepare({ type: 'alert', title: 'x', payload: arrGetter } as never),
                            )),
                        arrHiddenThrew:
                            'threw' in
                            (await settled(() =>
                                m.prepare({ type: 'alert', title: 'x', payload: arrHidden } as never),
                            )),
                        circularObjThrew:
                            'threw' in
                            (await settled(() => m.prepare({ type: 'alert', title: 'x', payload: circObj } as never))),
                        circularArrThrew:
                            'threw' in
                            (await settled(() => m.prepare({ type: 'alert', title: 'x', payload: circArr } as never))),
                        badArrChildThrew:
                            'threw' in
                            (await settled(() =>
                                m.prepare({ type: 'alert', title: 'x', payload: [{ bad: Number.NaN }] } as never),
                            )),
                        nestedNonEnumThrew:
                            'threw' in
                            (await settled(() =>
                                m.prepare({ type: 'alert', title: 'x', payload: { nested: nonEnumObj } } as never),
                            )),
                        nestedGetterThrew:
                            'threw' in
                            (await settled(() =>
                                m.prepare({ type: 'alert', title: 'x', payload: { nested: getterObj } } as never),
                            )),
                        undefInArrCode:
                            (
                                (await settled(() =>
                                    m.prepare({ type: 'alert', title: 'x', payload: [undefined] } as never),
                                )) as { code?: string }
                            ).code ?? null,
                        nullProtoOk: Boolean(
                            (await m.prepare({ type: 'alert', title: 'x', payload: nullProto } as never)).contentHash,
                        ),
                        dagSharedOk: Boolean(
                            (
                                await m.prepare({
                                    type: 'alert',
                                    title: 'x',
                                    payload: { o1: sharedObj, o2: sharedObj, a1: sharedArr, a2: sharedArr },
                                } as never)
                            ).contentHash,
                        ),
                    })
                    return
                }
                if (h.mode === 'array-fields') {
                    const ok = await m.prepare({ type: 'alert', title: 'x', tags: ['a'], nums: [1, 2] } as never)
                    const badStr = await settled(() => m.prepare({ type: 'alert', title: 'x', tags: [1] } as never))
                    const badNum = await settled(() => m.prepare({ type: 'alert', title: 'x', nums: ['x'] } as never))
                    const badNumNan = await settled(() =>
                        m.prepare({ type: 'alert', title: 'x', nums: [Number.NaN] } as never),
                    )
                    const badStrArrExtra = await settled(() =>
                        m.prepare({ type: 'alert', title: 'x', tags: Object.assign(['a'], { extra: 1 }) } as never),
                    )
                    const badNumArrExtra = await settled(() =>
                        m.prepare({ type: 'alert', title: 'x', nums: Object.assign([1], { extra: 1 }) } as never),
                    )
                    const badNumObj = await settled(() => m.prepare({ type: 'alert', title: 'x', nums: {} } as never))
                    observe('prep', {
                        strOk: Boolean(ok.contentHash),
                        badStrThrew: 'threw' in badStr,
                        badNumThrew: 'threw' in badNum,
                        badNumNanThrew: 'threw' in badNumNan,
                        badStrArrExtraThrew: 'threw' in badStrArrExtra,
                        badNumArrExtraThrew: 'threw' in badNumArrExtra,
                        badNumObjCode: (badNumObj as { code?: string }).code ?? null,
                    })
                    return
                }
                const ok = await m.prepare({
                    type: 'alert',
                    title: 'x',
                    level: 'high',
                    qty: 3,
                    flag: true,
                    at: new Date('2026-01-01T00:00:00.000Z'),
                } as never)
                const nanNum = await settled(() =>
                    m.prepare({ type: 'alert', title: 'x', qty: Number.POSITIVE_INFINITY } as never),
                )
                const badEnum = await settled(() => m.prepare({ type: 'alert', title: 'x', level: 'med' } as never))
                const invalidDate = await settled(() =>
                    m.prepare({ type: 'alert', title: 'x', at: new Date(Number.NaN) } as never),
                )
                const weirdModel = createNotificationModel(
                    { weird: { type: 'bigint' as unknown as 'string', required: false } },
                    undefined,
                )
                const unsupportedRes = await settled(() => weirdModel.prepare({ type: 'alert', weird: 'non-null' }))
                const unsupportedNumArr = await settled(() =>
                    weirdModel.prepare({ type: 'alert', weird: [1, 2] } as never),
                )
                observe('prep', {
                    ok: Boolean(ok.contentHash),
                    nanNumThrew: 'threw' in nanNum,
                    badEnumThrew: 'threw' in badEnum,
                    invalidDateThrew: 'threw' in invalidDate,
                    unsupportedTypeThrew: 'threw' in unsupportedRes,
                    unsupportedNumArrThrew:
                        'threw' in unsupportedNumArr &&
                        (unsupportedNumArr as { code?: string }).code === 'NOTIFICATION_INVALID_FIELDS',
                })
                return
            }

            if (h.op === 'present') {
                const m = createNotificationModel(
                    {
                        title: { type: 'string' },
                        secret: { type: 'string', required: false, returned: false },
                    },
                    {
                        alert: {
                            fields: {
                                due: { type: 'date', required: false },
                                meta: { type: 'json', required: false },
                                standaloneTx: {
                                    type: 'string',
                                    required: false,
                                    transform: { output: (v: unknown) => v },
                                },
                                checked: {
                                    type: 'string',
                                    required: false,
                                    validator: {
                                        output: z.string().transform((v) => `VALID:${v}`),
                                    },
                                },
                                optUndef: {
                                    type: 'string',
                                    required: false,
                                    validator: {
                                        output: {
                                            '~standard': {
                                                version: 1,
                                                vendor: 'test',
                                                validate: () => ({ value: undefined }),
                                            },
                                        },
                                    },
                                },
                            },
                        },
                        digest: {
                            fields: {
                                summary: { type: 'string' },
                                optDateOut: {
                                    type: 'string',
                                    required: false,
                                    validator: {
                                        output: {
                                            '~standard': {
                                                version: 1,
                                                vendor: 'test',
                                                validate: (v: unknown) => ({ value: v }),
                                            },
                                        },
                                    },
                                },
                            },
                        },
                    },
                )
                const baseRow = {
                    id: 'n1',
                    userId: 'u1',
                    type: 'alert',
                    title: 'Hello',
                    secret: 'hidden',
                    createdAt: new Date('2026-01-01T00:00:00.000Z'),
                    readAt: null,
                    archivedAt: null,
                }

                if (h.mode === 'current-valid') {
                    const res = await m.present({
                        ...baseRow,
                        readAt: new Date('2026-01-02T00:00:00.000Z'),
                        archivedAt: undefined,
                        meta: { k: 1 },
                    } as never)
                    const noReg = createNotificationModel({ title: { type: 'string' } }, undefined)
                    const noRegRes = await noReg.present(baseRow as never)
                    const emptyReg = createNotificationModel({ title: { type: 'string' } }, { emptyType: {} })
                    const emptyRegRes = await emptyReg.present({ ...baseRow, type: 'emptyType' } as never)
                    const rec = res as unknown as Record<string, unknown>
                    observe('present', {
                        schemaStatus: res.schemaStatus,
                        hasSecret: Object.hasOwn(rec, 'secret'),
                        title: rec.title,
                        id: res.id,
                        userId: res.userId,
                        type: res.type,
                        createdAtIso: res.createdAt.toISOString(),
                        hasReadAtDate: res.readAt instanceof Date,
                        archivedAt: res.archivedAt,
                        metaOk: (rec.meta as { k?: number } | undefined)?.k === 1,
                        noRegStatus: noRegRes.schemaStatus,
                        emptyRegStatus: emptyRegRes.schemaStatus,
                    })
                    return
                }
                if (h.mode === 'unregistered-type') {
                    const res = await m.present({ ...baseRow, type: 'old_kind' } as never)
                    const bad = await m.present({ ...baseRow, type: 123 } as never)
                    observe('present', {
                        schemaStatus: res.schemaStatus,
                        resType: res.type,
                        badTypeStatus: bad.schemaStatus,
                        badHasType: Object.hasOwn(bad, 'type'),
                        badType: bad.type,
                    })
                    return
                }
                if (h.mode === 'missing-required') {
                    const res = await m.present({ ...baseRow, title: null } as never)
                    observe('present', { schemaStatus: res.schemaStatus, badTypeStatus: res.schemaStatus })
                    return
                }
                if (h.mode === 'bad-types-and-date') {
                    const res = await m.present({ ...baseRow, due: new Date(Number.NaN) } as never)
                    const resStrDate = await m.present({ ...baseRow, due: 'not-a-date' } as never)
                    const resBadMeta = await m.present({ ...baseRow, meta: 'not-container' } as never)
                    const resWrongTitle = await m.present({ ...baseRow, title: 123 } as never)
                    const rec = res as unknown as Record<string, unknown>
                    const recStr = resStrDate as unknown as Record<string, unknown>
                    observe('present', {
                        schemaStatus: res.schemaStatus,
                        badDateCoercedNull: rec.due === null,
                        badStrDateLegacy: resStrDate.schemaStatus,
                        badStrDateNull: recStr.due === null,
                        badMetaLegacy: resBadMeta.schemaStatus,
                        wrongTitleLegacy: resWrongTitle.schemaStatus,
                        wrongTitlePreserved: Reflect.get(resWrongTitle, 'title') === 123,
                    })
                    return
                }
                if (h.mode === 'standalone-transform-out') {
                    const jsonOk = await m.present({ ...baseRow, standaloneTx: { ok: 1 } } as never)
                    const dateOk = await m.present({
                        ...baseRow,
                        standaloneTx: new Date('2026-01-01T00:00:00.000Z'),
                    } as never)
                    const badDate = await m.present({ ...baseRow, standaloneTx: new Date(Number.NaN) } as never)
                    const badProto = await m.present({
                        ...baseRow,
                        standaloneTx: Object.defineProperty({}, '__proto__', { value: 1, enumerable: true }),
                    } as never)
                    const overNodes = await m.present({ ...baseRow, standaloneTx: OVER_ARR } as never)
                    observe('present', {
                        jsonOkStatus: jsonOk.schemaStatus,
                        dateOkStatus: dateOk.schemaStatus,
                        badDateLegacy: badDate.schemaStatus,
                        badProtoLegacy: badProto.schemaStatus,
                        overNodesLegacy: overNodes.schemaStatus,
                    })
                    return
                }
                if (h.mode === 'output-validator-ok') {
                    const res = await m.present({ ...baseRow, checked: 'hi', optUndef: 'x' } as never)
                    const dRes = await m.present({
                        ...baseRow,
                        type: 'digest',
                        summary: 'sum',
                        optDateOut: new Date('2026-01-01T00:00:00.000Z'),
                    } as never)
                    const rec = res as unknown as Record<string, unknown>
                    observe('present', {
                        schemaStatus: res.schemaStatus,
                        label: rec.checked,
                        optUndefToNull: rec.optUndef,
                        digestDateStatus: dRes.schemaStatus,
                    })
                    return
                }
                if (h.mode === 'output-validator-bad') {
                    const throwing = createNotificationModel(undefined, {
                        alert: {
                            fields: {
                                reqNull: {
                                    type: 'string',
                                    required: true,
                                    validator: {
                                        output: {
                                            '~standard': {
                                                version: 1,
                                                vendor: 't',
                                                validate: (v: unknown) => ({
                                                    value: v === 'trigger-null' ? null : 'ok',
                                                }),
                                            },
                                        },
                                    },
                                },
                                optThrow: {
                                    type: 'string',
                                    required: false,
                                    validator: {
                                        output: {
                                            '~standard': {
                                                version: 1,
                                                vendor: 't',
                                                validate: () => {
                                                    throw new Error('fail')
                                                },
                                            },
                                        },
                                    },
                                },
                                badDate: {
                                    type: 'string',
                                    required: false,
                                    validator: {
                                        output: {
                                            '~standard': {
                                                version: 1,
                                                vendor: 't',
                                                validate: () => ({ value: new Date(Number.NaN) }),
                                            },
                                        },
                                    },
                                },
                                optBadJson: {
                                    type: 'string',
                                    required: false,
                                    validator: {
                                        output: {
                                            '~standard': {
                                                version: 1,
                                                vendor: 't',
                                                validate: () => ({ value: { n: Number.NaN } }),
                                            },
                                        },
                                    },
                                },
                            },
                        },
                    })
                    const rThrow = await throwing.present({
                        id: 'n1',
                        userId: 'u1',
                        type: 'alert',
                        reqNull: 'ok',
                        optThrow: 'x',
                        createdAt: new Date(),
                        readAt: null,
                        archivedAt: null,
                    } as never)
                    const rReqNull = await throwing.present({
                        id: 'n1',
                        userId: 'u1',
                        type: 'alert',
                        reqNull: 'trigger-null',
                        createdAt: new Date(),
                        readAt: null,
                        archivedAt: null,
                    } as never)
                    const rReqRowNull = await throwing.present({
                        id: 'n1',
                        userId: 'u1',
                        type: 'alert',
                        reqNull: null,
                        createdAt: new Date(),
                        readAt: null,
                        archivedAt: null,
                    } as never)
                    const rBadDate = await throwing.present({
                        id: 'n1',
                        userId: 'u1',
                        type: 'alert',
                        reqNull: 'ok',
                        badDate: 'y',
                        createdAt: new Date(),
                        readAt: null,
                        archivedAt: null,
                    } as never)
                    const rBadOutJson = await throwing.present({
                        id: 'n1',
                        userId: 'u1',
                        type: 'alert',
                        reqNull: 'ok',
                        optBadJson: 'y',
                        createdAt: new Date(),
                        readAt: null,
                        archivedAt: null,
                    } as never)
                    observe('present', {
                        throwLegacy: rThrow.schemaStatus,
                        throwNull: (rThrow as Record<string, unknown>).optThrow === null,
                        reqNullLegacy: rReqNull.schemaStatus,
                        reqRowNullLegacy: rReqRowNull.schemaStatus,
                        badDateLegacy: rBadDate.schemaStatus,
                        badDateNull: (rBadDate as Record<string, unknown>).badDate === null,
                        badArrOutLegacy: rBadOutJson.schemaStatus,
                        badArrOutNull: (rBadOutJson as Record<string, unknown>).optBadJson === null,
                    })
                    return
                }
                const changed = m.changes({
                    type: 'alert',
                    title: 'Keep',
                    due: new Date('2026-01-01T00:00:00.000Z'),
                    secret: 'hidden',
                    summary: 'from-other-type',
                    unknownExtra: 'kept',
                })
                const unregChanged = m.changes({
                    type: 'unregistered',
                    title: 'KeepUnreg',
                    summary: 'NotInShared',
                    secret: 'Hidden',
                })
                observe('present', {
                    hasTitle: changed.title === 'Keep',
                    hasOwnTypeField: Object.hasOwn(changed, 'due'),
                    hasHidden: Object.hasOwn(changed, 'secret'),
                    hasOtherTypeField: Object.hasOwn(changed, 'summary'),
                    hasType: changed.type === 'alert',
                    hasExtra: changed.unknownExtra === 'kept',
                    unregHasTitle: unregChanged.title === 'KeepUnreg',
                    unregHasSummary: Object.hasOwn(unregChanged, 'summary'),
                    unregHasSecret: Object.hasOwn(unregChanged, 'secret'),
                })
                return
            }

            const qModel = createNotificationModel(
                {
                    tag: { type: 'string', required: false },
                    dueAt: { type: 'date', required: false },
                    note: { type: 'string', required: false },
                    count: { type: 'number', required: false },
                    secret: { type: 'string', required: false, returned: false },
                    meta: { type: 'json', required: false },
                    level: { type: ['low', 'high'], required: false },
                    boolFlag: { type: 'boolean', required: false },
                    txField: { type: 'string', required: false, transform: { input: (v: string) => v } },
                    f6: { type: 'string', required: false },
                    f7: { type: 'string', required: false },
                    f8: { type: 'string', required: false },
                    f9: { type: 'string', required: false },
                    f10: { type: 'string', required: false },
                    f11: { type: 'string', required: false },
                    f12: { type: 'string', required: false },
                    f13: { type: 'string', required: false },
                    f14: { type: 'string', required: false },
                    f15: { type: 'string', required: false },
                    f16: { type: 'string', required: false },
                },
                undefined,
                undefined,
                [
                    'tag',
                    'dueAt',
                    'note',
                    'count',
                    'boolFlag',
                    'f6',
                    'f7',
                    'f8',
                    'f9',
                    'f10',
                    'f11',
                    'f12',
                    'f13',
                    'f14',
                    'f15',
                    'f16',
                ],
            )

            if (h.op === 'filter-where') {
                if (h.mode === 'empty') {
                    observe('filter', { len: qModel.filterWhere(undefined).length })
                    return
                }
                if (h.mode === 'json-str-valid') {
                    const res = qModel.filterWhere(
                        JSON.stringify({ tag: 'news', dueAt: '2026-01-01T00:00:00.000Z', note: null }),
                    )
                    observe('filter', {
                        fields: res.map((w) =>
                            w.value instanceof Date
                                ? { field: w.field ?? null, isDate: true }
                                : { field: w.field ?? null, value: w.value },
                        ),
                    })
                    return
                }
                if (h.mode === 'valid-bounds') {
                    const rawJson = JSON.stringify({
                        tag: 'x'.repeat(2048),
                        dueAt: '2026-01-01T00:00:00.000Z',
                        note: 'ok',
                        count: 7,
                        boolFlag: true,
                        f6: 'a',
                        f7: 'a',
                        f8: 'a',
                        f9: 'a',
                        f10: 'a',
                        f11: 'a',
                        f12: 'a',
                        f13: 'a',
                        f14: 'a',
                        f15: 'a',
                        f16: 'a',
                    })
                    const exact16k = `${' '.repeat(16_384 - rawJson.length)}${rawJson}`
                    const res = qModel.filterWhere(exact16k)
                    const tagTerm = res.find((w) => w.field === 'tag')
                    observe('filter', {
                        count: res.length,
                        tagLen: typeof tagTerm?.value === 'string' ? tagTerm.value.length : 0,
                        hasNum: res.some((w) => w.field === 'count' && w.value === 7),
                        hasBool: res.some((w) => w.field === 'boolFlag' && w.value === true),
                        hasDate: res.some((w) => w.field === 'dueAt' && w.value instanceof Date),
                    })
                    return
                }
                const mode = h.mode
                const badInputs: Record<
                    Exclude<
                        Extract<FieldsOp, { op: 'filter-where' }>['mode'],
                        'empty' | 'json-str-valid' | 'valid-bounds' | 'all-bad'
                    >,
                    unknown
                > = {
                    'str-oversized': ' '.repeat(16_385),
                    'bad-json': '{bad',
                    'not-obj': ['a'],
                    'too-many': Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, 1])),
                    'not-filterable': { secret: 'x' },
                    'bad-val-type': { tag: { nested: 1 } },
                    'bad-undef-val': { tag: undefined },
                    'over-2048': { tag: 'x'.repeat(2049) },
                }
                if (mode === 'all-bad') {
                    const allBadInputs: Record<string, unknown> = {
                        ...badInputs,
                        'null-input': null,
                        'num-input': 123,
                        'unknown-field': { missing: 'x' },
                        'proto-field': Object.defineProperty({}, 'toString', { value: 'x', enumerable: true }),
                    }
                    observe(
                        'filter',
                        Object.fromEntries(
                            Object.entries(allBadInputs).map(([k, v]) => [k, outcome(() => qModel.filterWhere(v))]),
                        ),
                    )
                    return
                }
                observe(
                    'filter',
                    outcome(() => qModel.filterWhere(badInputs[mode])),
                )
                return
            }

            if (h.mode === 'valid-all') {
                const extraTerms = [
                    { field: 'type', operator: 'eq', value: null },
                    ...Array.from({ length: 12 }, (_, i) => ({ field: 'id', value: `e${i}` })),
                ]
                const terms = qModel.scopeWhere({
                    where: [
                        { field: 'id', value: 'n1' },
                        { field: 'tag', operator: 'in', value: ['a', 'b'] },
                        { field: 'createdAt', operator: 'gte', value: new Date('2026-01-01T00:00:00.000Z') },
                        { field: 'readAt', operator: 'eq', value: null },
                        { field: 'tag', operator: 'in', value: ['solo'] },
                        { field: 'tag', operator: 'in', value: Array.from({ length: 100 }, (_, i) => `v${i}`) },
                        { field: 'level', operator: 'in', value: ['low'] },
                        ...extraTerms,
                    ],
                })
                observe('scope', {
                    count: terms.length,
                    in1Len: Array.isArray(terms[4]?.value) ? terms[4].value.length : 0,
                    in100Len: Array.isArray(terms[5]?.value) ? terms[5].value.length : 0,
                    allAnd: terms.every((w) => w.connector === 'AND'),
                    terms: terms.slice(0, 4).map((w) =>
                        w.value instanceof Date
                            ? {
                                  field: w.field ?? null,
                                  operator: w.operator,
                                  isDate: true,
                                  connector: w.connector,
                              }
                            : { field: w.field ?? null, operator: w.operator, value: w.value, connector: w.connector },
                    ),
                })
                return
            }
            const scopeMode = h.mode
            const badScopes: Record<
                Exclude<Extract<FieldsOp, { op: 'scope-where' }>['mode'], 'valid-all' | 'all-bad'>,
                unknown
            > = {
                'bad-shape': { where: [], extra: 1 },
                'bad-shape-arr': Object.assign([], { where: [] }),
                'too-many-terms': { where: Array.from({ length: 21 }, () => ({ field: 'id', value: '1' })) },
                'bad-term': { where: [{ field: 'id', value: '1', bogus: true }] },
                'bad-term-arr': { where: [Object.assign([], { field: 'id', operator: 'eq', value: '1' })] },
                'bad-field-or-op': { where: [{ field: 'id', operator: 'contains', value: 'x' }] },
                'transformed-field': { where: [{ field: 'txField', operator: 'eq', value: 'x' }] },
                'in-invalid': { where: [{ field: 'boolFlag', operator: 'in', value: [true] }] },
                'in-empty': { where: [{ field: 'tag', operator: 'in', value: [] }] },
                'in-over': { where: [{ field: 'tag', operator: 'in', value: Array.from({ length: 101 }, () => 'x') }] },
                'in-nonarr': { where: [{ field: 'tag', operator: 'in', value: 'x' }] },
                'json-field': { where: [{ field: 'meta', operator: 'eq', value: 'x' }] },
                'missing-value': { where: [{ field: 'id', operator: 'eq' }] },
                'undef-value': { where: [{ field: 'id', operator: 'eq', value: undefined }] },
                'null-order-op': { where: [{ field: 'createdAt', operator: 'lt', value: null }] },
            }
            if (scopeMode === 'all-bad') {
                const allBadScopes: Record<string, unknown> = {
                    ...badScopes,
                    'null-scope': null,
                    'num-scope': 123,
                    'nope-where': { nope: [] },
                    'term-null': { where: [null] },
                    'term-num': { where: [123] },
                    'field-num': { where: [{ field: 123, operator: 'eq', value: 'x' }] },
                    'field-unknown': { where: [{ field: 'unknown', operator: 'eq', value: 'x' }] },
                    'field-proto': { where: [{ field: 'toString', operator: 'eq', value: 'x' }] },
                    'op-num': { where: [{ field: 'id', operator: 123, value: 'x' }] },
                    'in-null-elem': { where: [{ field: 'tag', operator: 'in', value: [null] }] },
                    'in-num-elem': { where: [{ field: 'tag', operator: 'in', value: [123] }] },
                }
                observe(
                    'scope',
                    Object.fromEntries(
                        Object.entries(allBadScopes).map(([k, v]) => [k, outcome(() => qModel.scopeWhere(v))]),
                    ),
                )
                return
            }
            observe(
                'scope',
                outcome(() => qModel.scopeWhere(badScopes[scopeMode])),
            )
        } catch (error) {
            observe('crash', toOutcome(error))
        }
    },
    check: (history, observations, expected) => {
        if (
            history.op === 'prepare' ||
            history.op === 'present' ||
            history.op === 'scope-where' ||
            history.op === 'filter-where'
        ) {
            return compareTrace('fields/model-prepare-present-and-filters', observations, expected)
        }
        return traceCheck('fields/model-prepare-present-and-filters')(history, observations, expected)
    },
    calibrations: [
        {
            name: 'allow-snake-column-collision',
            law: 'fields/model-prepare-present-and-filters',
            history: { constructed: 'config-matrix' },
            corrupt: (trace) =>
                replaceAt(trace, 'matrix', (v) =>
                    typeof v === 'object' && v !== null
                        ? { ...(v as Record<string, unknown>), snakeCollision: false }
                        : v,
                ),
        },
        {
            name: 'drop-output-json-decoding',
            law: 'fields/model-prepare-present-and-filters',
            history: { constructed: 'tx-json-string' },
            corrupt: (trace) => replaceAt(trace, 'tx', () => ({ returned: '{"decoded":"val","nested":[1]}' })),
        },
        {
            name: 'accept-null-in-lt-scope',
            law: 'fields/model-prepare-present-and-filters',
            history: { constructed: 'scope-bad' },
            corrupt: (trace) => replaceAt(trace, 'scope', () => ({ returned: [] })),
        },
    ],
})

type HrefVariant =
    | 'rel-ok'
    | 'exact-2048'
    | 'http-ok'
    | 'https-ok'
    | 'empty'
    | 'over-2048'
    | 'padded-ok'
    | 'padded-bad'
    | 'ctrl-zero'
    | 'ctrl-1f'
    | 'space-mid-ok'
    | 'tilde-ok'
    | 'ctrl-del'
    | 'ctrl-9f'
    | 'nbsp-mid-ok'
    | 'backslash'
    | 'lone-high-surr'
    | 'lone-low-surr'
    | 'surr-min-pair'
    | 'surr-max-pair'
    | 'surr-high-below-low'
    | 'surr-high-above-low'
    | 'surr-lone-low-max'
    | 'surr-trailing-high'
    | 'valid-surrogate-pair'
    | 'protocol-rel'
    | 'triple-slash-rel'
    | 'javascript-uri'
    | 'ftp-uri'
    | 'bad-https-url'
    | 'userinfo-at'
    | 'userinfo-empty-at'
    | 'userinfo-triple-user'
    | 'userinfo-triple-pass'
    | 'non-string'

type PresetsHistory =
    | { readonly op: 'href'; readonly variant: HrefVariant }
    | { readonly op: 'inbox-fields'; readonly titleMax: number; readonly bodyMax: number }
    | {
          readonly op: 'inbox-actions'
          readonly maxItems: number
          readonly payloadKind:
              | 'valid'
              | 'dup-id'
              | 'dup-pair'
              | 'over-items'
              | 'bad-href'
              | 'strict-extra'
              | 'fresh-default'
      }

const presetsArb: Arbitrary<PresetsHistory> = weighted(
    [
        4,
        fc.record({
            op: fc.constant('href' as const),
            variant: fc.constantFrom<HrefVariant>(
                'rel-ok',
                'exact-2048',
                'http-ok',
                'https-ok',
                'empty',
                'over-2048',
                'padded-ok',
                'padded-bad',
                'ctrl-zero',
                'ctrl-1f',
                'space-mid-ok',
                'tilde-ok',
                'ctrl-del',
                'ctrl-9f',
                'nbsp-mid-ok',
                'backslash',
                'lone-high-surr',
                'lone-low-surr',
                'surr-min-pair',
                'surr-max-pair',
                'surr-high-below-low',
                'surr-high-above-low',
                'surr-lone-low-max',
                'surr-trailing-high',
                'valid-surrogate-pair',
                'protocol-rel',
                'triple-slash-rel',
                'javascript-uri',
                'ftp-uri',
                'bad-https-url',
                'userinfo-at',
                'userinfo-empty-at',
                'userinfo-triple-user',
                'userinfo-triple-pass',
                'non-string',
            ),
        }),
    ],
    [
        2,
        fc.record({
            op: fc.constant('inbox-fields' as const),
            titleMax: fc.constantFrom(-1, 0, 1, 1.5, 5, 200),
            bodyMax: fc.constantFrom(0, 1, 1.5, 6, 2000),
        }),
    ],
    [
        3,
        fc.record({
            op: fc.constant('inbox-actions' as const),
            maxItems: fc.constantFrom(0, -1, 1, 1.5, 2, 5),
            payloadKind: fc.constantFrom<
                'valid' | 'dup-id' | 'dup-pair' | 'over-items' | 'bad-href' | 'strict-extra' | 'fresh-default'
            >('valid', 'dup-id', 'dup-pair', 'over-items', 'bad-href', 'strict-extra', 'fresh-default'),
        }),
    ],
)

const PRESETS_STATES = [
    'href-safe',
    'href-rejected',
    'preset-built',
    'preset-range-error',
    'actions-validated',
    'actions-rejected',
] as const
type PresetsState = (typeof PRESETS_STATES)[number]

function reachPresets(h: PresetsHistory): readonly PresetsState[] {
    if (h.op === 'href') {
        const safeDirect =
            h.variant === 'rel-ok' ||
            h.variant === 'exact-2048' ||
            h.variant === 'http-ok' ||
            h.variant === 'https-ok' ||
            h.variant === 'space-mid-ok' ||
            h.variant === 'tilde-ok' ||
            h.variant === 'nbsp-mid-ok' ||
            h.variant === 'surr-min-pair' ||
            h.variant === 'surr-max-pair' ||
            h.variant === 'valid-surrogate-pair'
        return [safeDirect ? 'href-safe' : 'href-rejected']
    }
    if (h.op === 'inbox-fields') {
        const validBounds =
            Number.isInteger(h.titleMax) && h.titleMax >= 1 && Number.isInteger(h.bodyMax) && h.bodyMax >= 1
        return [validBounds ? 'preset-built' : 'preset-range-error']
    }
    if (!Number.isInteger(h.maxItems) || h.maxItems < 1) return ['preset-range-error']
    return [h.payloadKind === 'valid' || h.payloadKind === 'fresh-default' ? 'actions-validated' : 'actions-rejected']
}

function modelPresets(h: PresetsHistory): readonly Entry[] {
    if (h.op === 'href') {
        const safeDirect =
            h.variant === 'rel-ok' ||
            h.variant === 'exact-2048' ||
            h.variant === 'http-ok' ||
            h.variant === 'https-ok' ||
            h.variant === 'space-mid-ok' ||
            h.variant === 'tilde-ok' ||
            h.variant === 'nbsp-mid-ok' ||
            h.variant === 'surr-min-pair' ||
            h.variant === 'surr-max-pair' ||
            h.variant === 'valid-surrogate-pair'
        const schemaOk = safeDirect || h.variant === 'padded-ok'
        return [['href', { safeDirect, schemaOk }]]
    }
    if (h.op === 'inbox-fields') {
        const validBounds =
            Number.isInteger(h.titleMax) && h.titleMax >= 1 && Number.isInteger(h.bodyMax) && h.bodyMax >= 1
        if (!validBounds) return [['inbox', { threw: 'RangeError' }]]
        return [
            [
                'inbox',
                {
                    titleOk: true,
                    overTitleFail: true,
                    nullBodyOk: true,
                    badHrefFail: true,
                    fieldMeta: {
                        title: { type: 'string', required: true },
                        body: { type: 'string', required: false },
                        href: { type: 'string', required: false },
                    },
                },
            ],
        ]
    }
    if (!Number.isInteger(h.maxItems) || h.maxItems < 1) return [['actions', { threw: 'RangeError' }]]
    if (h.payloadKind === 'fresh-default') return [['actions', { fresh: true, empty: true, type: 'json' }]]
    const ok = h.payloadKind === 'valid'
    const customIssues =
        h.payloadKind === 'bad-href'
            ? [{ path: [0, 'href'], message: 'Invalid notification href' }]
            : h.maxItems >= 2
              ? h.payloadKind === 'dup-id'
                  ? [{ path: [1, 'id'], message: 'Duplicate notification action id' }]
                  : h.payloadKind === 'dup-pair'
                    ? [{ path: [1], message: 'Duplicate notification action' }]
                    : []
              : []
    const validatedValue = !ok
        ? null
        : h.maxItems === 1
          ? [{ label: 'Docs', href: '/docs' }]
          : h.maxItems === 2
            ? [
                  { label: 'Docs', href: 'https://app.test/docs' },
                  { label: 'Help', href: '/help' },
              ]
            : [
                  { id: 'act-1', label: 'Open', href: '/open' },
                  { label: 'Docs', href: 'https://app.test/docs' },
                  { label: 'Help', href: '/help' },
              ]
    return [
        [
            'actions',
            { ok, type: 'json', standardVersion: 1, standardVendor: 'better-notif', customIssues, validatedValue },
        ],
    ]
}

oracleProperty<PresetsHistory, readonly Entry[]>({
    id: 'presets/href-and-inbox-fields',
    owns: ['packages/better-notif/src/presets.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'For every href string, inboxFields length options, and inboxActionField batch, isSafeNotificationHref rejects empty/over-2048/whitespace-padded/control-chars/backslash/lone-surrogates/protocol-relative/non-http/userinfo URLs, safeHrefSchema trims then enforces isSafeNotificationHref, inboxFields and inboxActionField validate positive integer options via RangeError, and inboxActionField rejects duplicate ids/pairs and returns fresh empty defaults.',
        authority: 'packages/better-notif/src/presets.ts and test/integration/presets.test.ts.',
        limits: 'Tests preset field definitions and Standard Schema validators synchronously.',
    },
    histories: {
        arbitrary: presetsArb,
        runs: 120,
        fixedSeeds: SEEDS,
        states: PRESETS_STATES,
        constructed: [
            {
                name: 'href-surrogate',
                enters: ['href-safe'],
                build: () => ({ op: 'href', variant: 'valid-surrogate-pair' }),
            },
            {
                name: 'href-lone-surrogate',
                enters: ['href-rejected'],
                build: () => ({ op: 'href', variant: 'lone-high-surr' }),
            },
            { name: 'href-userinfo', enters: ['href-rejected'], build: () => ({ op: 'href', variant: 'userinfo-at' }) },
            {
                name: 'inbox-built',
                enters: ['preset-built'],
                build: () => ({ op: 'inbox-fields', titleMax: 200, bodyMax: 2000 }),
            },
            {
                name: 'inbox-bad',
                enters: ['preset-range-error'],
                build: () => ({ op: 'inbox-fields', titleMax: 0, bodyMax: 2000 }),
            },
            {
                name: 'actions-dup-pair',
                enters: ['actions-rejected'],
                build: () => ({ op: 'inbox-actions', maxItems: 5, payloadKind: 'dup-pair' }),
            },
            {
                name: 'actions-valid',
                enters: ['actions-validated'],
                build: () => ({ op: 'inbox-actions', maxItems: 2, payloadKind: 'valid' }),
            },
        ],
    },
    reached: reachPresets,
    model: modelPresets,
    driver: (h, observe) => {
        try {
            if (h.op === 'href') {
                const values: Record<HrefVariant, unknown> = {
                    'rel-ok': '/inbox/item?x=1#top',
                    'exact-2048': `/${'a'.repeat(2047)}`,
                    'http-ok': 'http://app.test/a',
                    'https-ok': 'HTTPS://app.test/b',
                    empty: '',
                    'over-2048': `/${'a'.repeat(2048)}`,
                    'padded-ok': '  /ok  ',
                    'padded-bad': '  //evil.test  ',
                    'ctrl-zero': '/a\u0000b',
                    'ctrl-1f': '/a\u001fb',
                    'space-mid-ok': '/a b',
                    'tilde-ok': '/a~b',
                    'ctrl-del': '/a\u007fb',
                    'ctrl-9f': '/a\u009fb',
                    'nbsp-mid-ok': '/a\u00a0b',
                    backslash: '/a\\b',
                    'lone-high-surr': '/a\ud800b',
                    'lone-low-surr': '/a\udc00b',
                    'surr-min-pair': '/a\ud800\udc00b',
                    'surr-max-pair': '/a\udbff\udfffb',
                    'surr-high-below-low': '/a\ud800\udbff',
                    'surr-high-above-low': '/a\ud800\ue000',
                    'surr-lone-low-max': '/a\udfffb',
                    'surr-trailing-high': '/a\ud800',
                    'valid-surrogate-pair': '/a/\ud83d\ude00',
                    'protocol-rel': '//evil.test/x',
                    'triple-slash-rel': '///evil',
                    'javascript-uri': 'javascript:alert(1)',
                    'ftp-uri': 'ftp://files.test/x',
                    'bad-https-url': 'https://[invalid',
                    'userinfo-at': 'https://user@app.test/',
                    'userinfo-empty-at': 'https://@app.test/x',
                    'userinfo-triple-user': 'https:///user@app.test/x',
                    'userinfo-triple-pass': 'https:///:pass@app.test/x',
                    'non-string': 123,
                }
                const raw = values[h.variant]
                const safeDirect = isSafeNotificationHref(raw as string)
                const res = safeHrefSchema['~standard'].validate(raw) as { issues?: unknown }
                observe('href', { safeDirect, schemaOk: !res.issues })
                return
            }

            if (h.op === 'inbox-fields') {
                let fields: ReturnType<typeof inboxFields>
                try {
                    fields =
                        h.titleMax === 200 && h.bodyMax === 2000
                            ? inboxFields()
                            : inboxFields({ titleMaxLength: h.titleMax, bodyMaxLength: h.bodyMax })
                } catch (error) {
                    const res = toOutcome(error)
                    observe('inbox', { threw: 'threw' in res ? res.threw : 'Error' })
                    return
                }
                const tOk = fields.title.validate['~standard'].validate('  h  ') as { issues?: unknown }
                const tMax = fields.title.validate['~standard'].validate('x'.repeat(h.titleMax)) as { issues?: unknown }
                const tOver = fields.title.validate['~standard'].validate('x'.repeat(h.titleMax + 1)) as {
                    issues?: unknown
                }
                const bMax = fields.body.validate['~standard'].validate('y'.repeat(h.bodyMax)) as { issues?: unknown }
                const bOver = fields.body.validate['~standard'].validate('y'.repeat(h.bodyMax + 1)) as {
                    issues?: unknown
                }
                const bNull = fields.body.validate['~standard'].validate(null) as { issues?: unknown }
                const hBad = fields.href.validate['~standard'].validate('javascript:alert(1)') as { issues?: unknown }
                observe('inbox', {
                    titleOk: !tOk.issues && !tMax.issues,
                    overTitleFail: Boolean(tOver.issues) && !bMax.issues && Boolean(bOver.issues),
                    nullBodyOk: !bNull.issues,
                    badHrefFail: Boolean(hBad.issues),
                    fieldMeta: {
                        title: { type: fields.title.type, required: fields.title.required },
                        body: { type: fields.body.type, required: fields.body.required },
                        href: { type: fields.href.type, required: fields.href.required },
                    },
                })
                return
            }

            let actionFields: ReturnType<typeof inboxActionField>
            try {
                actionFields = h.maxItems === 5 ? inboxActionField() : inboxActionField(h.maxItems)
            } catch (error) {
                const res = toOutcome(error)
                observe('actions', { threw: 'threw' in res ? res.threw : 'Error' })
                return
            }
            const field = actionFields.actions
            if (h.payloadKind === 'fresh-default') {
                const a = field.defaultValue()
                const b = field.defaultValue()
                observe('actions', { fresh: a !== b, empty: a.length === 0 && b.length === 0, type: field.type })
                return
            }
            const validPayload =
                h.maxItems === 1
                    ? [{ label: 'Docs', href: '/docs' }]
                    : h.maxItems === 2
                      ? [
                            { label: 'Docs', href: 'https://app.test/docs' },
                            { label: 'Help', href: '/help' },
                        ]
                      : [
                            { id: 'act-1', label: ' Open ', href: ' /open ' },
                            { label: 'Docs', href: 'https://app.test/docs' },
                            { label: 'Help', href: '/help' },
                        ]
            const payloads: Record<
                Exclude<Extract<PresetsHistory, { op: 'inbox-actions' }>['payloadKind'], 'fresh-default'>,
                unknown
            > = {
                valid: validPayload,
                'dup-id': [
                    { id: 'same', label: 'A', href: '/a' },
                    { id: 'same', label: 'B', href: '/b' },
                ],
                'dup-pair': [
                    { label: 'Same', href: '/same' },
                    { label: 'Same', href: '/same' },
                ],
                'over-items': Array.from({ length: h.maxItems + 1 }, (_, i) => ({ label: `L${i}`, href: `/${i}` })),
                'bad-href': [{ label: 'Bad', href: '//evil.test' }],
                'strict-extra': [{ label: 'X', href: '/x', extra: 1 }],
            }
            const r = field.validate['~standard'].validate(payloads[h.payloadKind]) as {
                issues?: readonly { path?: readonly unknown[]; message?: unknown }[]
                value?: unknown
            }
            const customIssues = (r.issues ?? [])
                .filter(
                    (i) =>
                        typeof i.message === 'string' &&
                        (i.message.startsWith('Duplicate') || i.message === 'Invalid notification href'),
                )
                .map((i) => ({ path: [...(i.path ?? [])], message: i.message }))
            observe('actions', {
                ok: !r.issues,
                type: field.type,
                standardVersion: field.validate['~standard'].version,
                standardVendor: field.validate['~standard'].vendor,
                customIssues,
                validatedValue: 'value' in r ? (r.value ?? null) : null,
            })
        } catch (error) {
            observe('crash', toOutcome(error))
        }
    },
    check: traceCheck('presets/href-and-inbox-fields'),
    calibrations: [
        {
            name: 'allow-lone-surrogate-href',
            law: 'presets/href-and-inbox-fields',
            history: { constructed: 'href-lone-surrogate' },
            corrupt: (trace) => replaceAt(trace, 'href', () => ({ safeDirect: true, schemaOk: true })),
        },
        {
            name: 'allow-dup-label-href-pair',
            law: 'presets/href-and-inbox-fields',
            history: { constructed: 'actions-dup-pair' },
            corrupt: (trace) =>
                replaceAt(trace, 'actions', () => ({
                    ok: true,
                    type: 'json',
                    standardVersion: 1,
                    standardVendor: 'better-notif',
                    customIssues: [],
                    validatedValue: null,
                })),
        },
    ],
})
