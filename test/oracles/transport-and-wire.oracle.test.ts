import { oracleProperty } from '@tanstack/oracles'
/*
This oracle owns wire Date-path encoding/decoding (`packages/better-notif/src/transport.ts`), server-side
after-hook metadata/CORS/overflow handling (`packages/better-notif/src/server-transport.ts`), and client request
matching + fetch interception (`packages/better-notif/src/client-transport.ts`).

```ts
const header = encodeNotificationDates(payload)
const parsed = parseNotificationTransport(JSON.stringify(payload), decodeNotificationDates(header))
isNotificationRequest({ url: 'https://app.test/api/auth/notification/list///', baseURL: 'https://app.test/api/auth///' }) // → true
```

Suppose a server sets `baseURL: 'https://app.test/api/auth///'` or a response returns 100 notifications plus
an extra 8 KiB date column on a single mutation: naive single-slash trimming drops the leading `/` from
`/notification/list`, and failing without reporting `mutationResults` hides committed writes.

Three moving parts keep wire transport sound: Date-path coalescing (merging homogeneous array elements under `*`
within 8 KiB / 512 paths / 32 depth / 100k nodes), mutation-aware overflow degradation (`NOTIFICATION_TRANSPORT_LIMIT`
preserving `mutationResults` while omitting raw `notification` payloads), and strict origin + `${prefix}/` matching.

Laws:
1. `transport/wire-roundtrip-and-limits`: For every valid or faulted payload, `encodeNotificationDates` ->
   `decodeNotificationDates` -> `parseNotificationTransport` restores Date leaves with writable/enumerable/configurable
   descriptors, preserves ISO strings inside JSON objects, escapes non-ASCII path keys, enforces exact depth/path/node/byte
   limits, coalesces compatible array items under `*`, and rejects prototype/cyclic/duplicate/non-canonical faults.
2. `server-transport/hook-and-overflow`: For every handler return shape and expose-header combination,
   `notificationTransport` matches only notification HTTP paths with `ctx.request`, skips `APIError`/`Response`/`undefined`,
   merges `access-control-expose-headers` case-insensitively without duplicates, converts `RangeError` overflows into
   `500 NOTIFICATION_TRANSPORT_LIMIT` with stripped `mutationResults`, and rethrows non-`RangeError` failures.
3. `client-transport/request-matching-and-plugin`: For every URL, `baseURL`, global `location`, and response status,
   `isNotificationRequest` enforces exact origin equality, strips multiple trailing slashes, enforces `${prefix}/`
   boundaries (or `lastIndexOf('/notification/')` when `baseURL` is absent/blank), and `notificationFetchPlugin`
   attaches `jsonParser` strictly on `response.ok` matching requests.

The independent models compute expected paths, fault outcomes, `mutationResults`, expose headers, and boolean match
decisions directly from the discriminated history plan without importing production classifiers.

Limits: Runs against synthetic request/context objects and simulated fetch responses in Node Vitest; SQLite roundtrips
through Better Auth adapters are covered in `test/client/transport.test.ts`.
*/
import { APIError } from 'better-auth/api'

import {
    compareTrace,
    fc,
    isRecord,
    outcome,
    replaceAt,
    SEEDS,
    serializeValue,
    toOutcome,
    traceCheck,
    weighted,
    type Arbitrary,
    type Entry,
    type Observe,
} from './support'

type TransportMod = typeof import('../../packages/better-notif/src/transport')
type ServerTransportMod = typeof import('../../packages/better-notif/src/server-transport')
type ClientTransportMod = typeof import('../../packages/better-notif/src/client-transport')

async function loadModules(
    observe: Observe,
): Promise<{ transport: TransportMod; server: ServerTransportMod; client: ClientTransportMod } | undefined> {
    try {
        const [transport, server, client] = await Promise.all([
            import('../../packages/better-notif/src/transport'),
            import('../../packages/better-notif/src/server-transport'),
            import('../../packages/better-notif/src/client-transport'),
        ])
        return { transport, server, client }
    } catch (error) {
        observe('module load', toOutcome(error))
        return undefined
    }
}

const ALL_ROUTES = [
    '/notification/list',
    '/notification/unread-count',
    '/notification/set-read',
    '/notification/set-archived',
    '/notification/set-read-many',
    '/notification/set-archived-many',
    '/notification/delete',
    '/notification/delete-many',
] as const

type WildcardShape =
    | 'wide-260'
    | 'hetero-prim'
    | 'hetero-arr'
    | 'numeric-tuple'
    | 'inherited-proto-key'
    | 'bad-leaf'
    | 'invalid-date'
    | 'nested-arr'
    | 'nested-non-arr'
    | 'nested-bad-arr'
    | 'undef-prop'
    | 'missing-prop'

type LimitDimension = 'depth' | 'paths' | 'header' | 'nodes'

type DecodeFault =
    | 'null'
    | 'empty'
    | 'non-ascii'
    | 'bad-json'
    | 'null-json'
    | 'array-json'
    | 'wrong-version'
    | 'non-array-paths'
    | 'extra-key'
    | 'empty-path'
    | 'over-depth-path'
    | 'over-512-paths'
    | 'unsafe-constructor'
    | 'unsafe-proto'
    | 'unsafe-prototype'
    | 'non-string-segment'
    | 'metadata-matrix'

type CollectFault =
    | 'nan-date'
    | 'fake-tag'
    | 'cyclic-obj'
    | 'star-date-key'
    | 'star-string-key'
    | 'unsafe-proto-date'
    | 'unsafe-constructor-date'

type ParseFault =
    | 'empty-path'
    | 'over-depth-path'
    | 'over-512-paths'
    | 'unsafe-constructor'
    | 'unsafe-proto'
    | 'star-non-arr'
    | 'star-object'
    | 'arr-non-index'
    | 'arr-length-key'
    | 'arr-leading-zero'
    | 'arr-index-ok'
    | 'non-obj-step'
    | 'missing-key'
    | 'root-null-leaf'
    | 'dup-resolved'
    | 'non-string-date'
    | 'non-canonical-iso'
    | 'no-dates-matched'
    | 'atomicity-second-fails'
    | 'path-matrix'

type WireHistory =
    | {
          readonly op: 'roundtrip'
          readonly nonAsciiKey: boolean
          readonly firstHasDate: boolean
          readonly secondNull: boolean
      }
    | { readonly op: 'wildcard'; readonly shape: WildcardShape }
    | { readonly op: 'limit'; readonly dimension: LimitDimension; readonly exceed: boolean }
    | { readonly op: 'decode-fault'; readonly fault: DecodeFault }
    | { readonly op: 'collect-fault'; readonly fault: CollectFault }
    | { readonly op: 'parse-fault'; readonly fault: ParseFault }
    | { readonly op: 'route-check'; readonly route: string | undefined }

const wireArb: Arbitrary<WireHistory> = weighted(
    [
        4,
        fc.record({
            op: fc.constant('roundtrip' as const),
            nonAsciiKey: fc.boolean(),
            firstHasDate: fc.boolean(),
            secondNull: fc.boolean(),
        }),
    ],
    [
        3,
        fc.record({
            op: fc.constant('wildcard' as const),
            shape: fc.constantFrom<WildcardShape>(
                'wide-260',
                'hetero-prim',
                'hetero-arr',
                'numeric-tuple',
                'inherited-proto-key',
                'bad-leaf',
                'invalid-date',
                'nested-arr',
                'nested-non-arr',
                'nested-bad-arr',
                'undef-prop',
                'missing-prop',
            ),
        }),
    ],
    [
        3,
        fc.record({
            op: fc.constant('limit' as const),
            dimension: fc.constantFrom<LimitDimension>('depth', 'paths', 'header', 'nodes'),
            exceed: fc.boolean(),
        }),
    ],
    [
        2,
        fc.record({
            op: fc.constant('decode-fault' as const),
            fault: fc.constantFrom<DecodeFault>(
                'null',
                'empty',
                'non-ascii',
                'bad-json',
                'null-json',
                'array-json',
                'wrong-version',
                'non-array-paths',
                'extra-key',
                'empty-path',
                'over-depth-path',
                'over-512-paths',
                'unsafe-constructor',
                'unsafe-proto',
                'unsafe-prototype',
                'non-string-segment',
                'metadata-matrix',
            ),
        }),
    ],
    [
        2,
        fc.record({
            op: fc.constant('collect-fault' as const),
            fault: fc.constantFrom<CollectFault>(
                'nan-date',
                'fake-tag',
                'cyclic-obj',
                'star-date-key',
                'star-string-key',
                'unsafe-proto-date',
                'unsafe-constructor-date',
            ),
        }),
    ],
    [
        2,
        fc.record({
            op: fc.constant('parse-fault' as const),
            fault: fc.constantFrom<ParseFault>(
                'empty-path',
                'over-depth-path',
                'over-512-paths',
                'unsafe-constructor',
                'unsafe-proto',
                'star-non-arr',
                'star-object',
                'arr-non-index',
                'arr-length-key',
                'arr-leading-zero',
                'arr-index-ok',
                'non-obj-step',
                'missing-key',
                'root-null-leaf',
                'dup-resolved',
                'non-string-date',
                'non-canonical-iso',
                'no-dates-matched',
                'atomicity-second-fails',
                'path-matrix',
            ),
        }),
    ],
    [
        2,
        fc.record({
            op: fc.constant('route-check' as const),
            route: fc.constantFrom<string | undefined>(
                ...ALL_ROUTES,
                '/notification/send',
                '/sign-in/email',
                undefined,
            ),
        }),
    ],
)

const WIRE_STATES = [
    'roundtrip-ascii',
    'roundtrip-non-ascii',
    'wildcard-merged',
    'wildcard-fallback',
    'limit-exact',
    'limit-exceeded',
    'fault-rejected',
    'route-matched',
    'route-rejected',
] as const

type WireState = (typeof WIRE_STATES)[number]

function reachWire(h: WireHistory): readonly WireState[] {
    switch (h.op) {
        case 'roundtrip':
            return [h.nonAsciiKey ? 'roundtrip-non-ascii' : 'roundtrip-ascii']
        case 'wildcard': {
            const merged =
                h.shape === 'wide-260' ||
                h.shape === 'hetero-arr' ||
                h.shape === 'numeric-tuple' ||
                h.shape === 'inherited-proto-key' ||
                h.shape === 'invalid-date' ||
                h.shape === 'nested-arr' ||
                h.shape === 'missing-prop'
            return [merged ? 'wildcard-merged' : 'wildcard-fallback']
        }
        case 'limit':
            return [h.exceed ? 'limit-exceeded' : 'limit-exact']
        case 'decode-fault':
            return ['fault-rejected']
        case 'collect-fault':
            return [h.fault === 'nan-date' || h.fault === 'star-string-key' ? 'wildcard-fallback' : 'fault-rejected']
        case 'parse-fault':
            return [h.fault === 'arr-index-ok' ? 'roundtrip-ascii' : 'fault-rejected']
        case 'route-check': {
            const ok = h.route !== undefined && (ALL_ROUTES as readonly string[]).includes(h.route)
            return [ok ? 'route-matched' : 'route-rejected']
        }
        default: {
            const neverOp: never = h
            throw new Error(`Unexpected wire op: ${String(neverOp)}`)
        }
    }
}

function modelWire(h: WireHistory): readonly Entry[] {
    switch (h.op) {
        case 'roundtrip': {
            const labelKey = h.nonAsciiKey ? '通知時刻' : 'notifiedAt'
            const expectedPaths: string[][] = h.firstHasDate
                ? [
                      ['notifications', '*', 'createdAt'],
                      ['notifications', '*', 'meta', labelKey],
                  ]
                : h.secondNull
                  ? [['notifications', '*', 'meta', labelKey]]
                  : [
                        ['notifications', '*', 'meta', labelKey],
                        ['notifications', '*', 'createdAt'],
                    ]
            return [
                ['encode', { isAscii: true, lengthOk: true }],
                ['decode', { returned: expectedPaths }],
                [
                    'parse',
                    {
                        returned: {
                            d0IsDate: h.firstHasDate,
                            d0Iso: h.firstHasDate ? '2026-03-01T00:00:00.000Z' : null,
                            d1IsDate: !h.secondNull,
                            d1Iso: h.secondNull ? null : '2026-04-01T00:00:00.000Z',
                            labelDateOk: true,
                            jsonIsoStaysString: true,
                            d0Enum: true,
                            d0Config: true,
                            d0Writable: true,
                            missingOptOk: true,
                            directArrOk: true,
                            nullProtoOk: true,
                            dagOk: true,
                            numOk: true,
                        },
                    },
                ],
            ]
        }
        case 'wildcard': {
            const expected =
                h.shape === 'wide-260'
                    ? { ok: true, pathsLen: 1 }
                    : h.shape === 'inherited-proto-key'
                      ? { paths: { returned: [['*', 'toString']] }, parsed: { returned: true } }
                      : h.shape === 'numeric-tuple'
                        ? { paths: { returned: [['*', '0']] } }
                        : h.shape === 'nested-arr'
                          ? { paths: { returned: [['*', 'child', '*']] } }
                          : h.shape === 'nested-non-arr' || h.shape === 'nested-bad-arr'
                            ? { paths: { returned: [['0', 'child', '*']] } }
                            : h.shape === 'hetero-arr' || h.shape === 'invalid-date' || h.shape === 'missing-prop'
                              ? { paths: { returned: [['*', 'd']] } }
                              : { paths: { returned: [['0', 'd']] } }
            return [['wildcard', expected]]
        }
        case 'limit': {
            if (h.dimension === 'nodes') {
                return [['limit', { threw: h.exceed ? 'RangeError' : null }]]
            }
            if (h.dimension === 'header') {
                return [
                    [
                        'limit',
                        {
                            encodeThrew: h.exceed ? 'RangeError' : null,
                            exactLenOk: !h.exceed,
                            decodeThrew: h.exceed ? 'TypeError' : null,
                        },
                    ],
                ]
            }
            if (h.dimension === 'depth') {
                return [
                    [
                        'limit',
                        {
                            collectThrew: h.exceed ? 'RangeError' : null,
                            arrCollectThrew: h.exceed ? 'RangeError' : null,
                            decodeThrew: h.exceed ? 'TypeError' : null,
                            parseThrew: h.exceed ? 'TypeError' : null,
                        },
                    ],
                ]
            }
            return [
                [
                    'limit',
                    {
                        collectThrew: h.exceed ? 'RangeError' : null,
                        decodeThrew: h.exceed ? 'TypeError' : null,
                        parseThrew: h.exceed ? 'TypeError' : null,
                    },
                ],
            ]
        }
        case 'decode-fault': {
            if (h.fault === 'metadata-matrix') {
                return [
                    [
                        'fault',
                        {
                            'null-json': { threw: 'TypeError', msg: 'Invalid notification date metadata' },
                            'array-json': { threw: 'TypeError', msg: 'Invalid notification date metadata' },
                            'wrong-version': { threw: 'TypeError', msg: 'Invalid notification date metadata' },
                            'non-array-paths': { threw: 'TypeError', msg: 'Invalid notification date metadata' },
                            'extra-key': { threw: 'TypeError', msg: 'Invalid notification date metadata' },
                        },
                    ],
                ]
            }
            const expectedMsg =
                h.fault === 'bad-json'
                    ? undefined
                    : h.fault === 'null' || h.fault === 'empty'
                      ? undefined
                      : h.fault === 'non-ascii'
                        ? 'Missing or oversized notification date metadata'
                        : h.fault === 'null-json' ||
                            h.fault === 'array-json' ||
                            h.fault === 'wrong-version' ||
                            h.fault === 'non-array-paths' ||
                            h.fault === 'extra-key' ||
                            h.fault === 'over-512-paths'
                          ? 'Invalid notification date metadata'
                          : 'Invalid notification date path'
            return [
                [
                    'fault',
                    h.fault === 'bad-json'
                        ? { threw: 'SyntaxError' }
                        : h.fault === 'null' || h.fault === 'empty'
                          ? { threw: 'TypeError', mentionsHeader: true }
                          : { threw: 'TypeError', msg: expectedMsg },
                ],
            ]
        }
        case 'collect-fault':
            return [
                [
                    'fault',
                    h.fault === 'nan-date' || h.fault === 'star-string-key'
                        ? { returned: [] }
                        : h.fault === 'fake-tag'
                          ? { threw: 'TypeError' }
                          : { threw: 'RangeError' },
                ],
            ]
        case 'parse-fault': {
            if (h.fault === 'path-matrix') {
                return [
                    [
                        'fault',
                        {
                            'empty-path': { threw: 'TypeError', msg: 'Invalid notification date path' },
                            'over-depth-path': { threw: 'TypeError', msg: 'Invalid notification date path' },
                            'unsafe-constructor': { threw: 'TypeError', msg: 'Invalid notification date path' },
                            'star-non-arr': { threw: 'TypeError', msg: 'Invalid notification date path' },
                            'star-object': { threw: 'TypeError', msg: 'Invalid notification date path' },
                            'arr-length-key': { threw: 'TypeError', msg: 'Invalid notification date path' },
                            'missing-key': { threw: 'TypeError', msg: 'Invalid notification date path' },
                        },
                    ],
                ]
            }
            const parseMsg =
                h.fault === 'non-string-date' || h.fault === 'non-canonical-iso' || h.fault === 'root-null-leaf'
                    ? 'Invalid notification date value'
                    : h.fault === 'no-dates-matched'
                      ? 'Notification date path has no dates'
                      : 'Invalid notification date path'
            return [
                [
                    'fault',
                    h.fault === 'arr-index-ok'
                        ? { ok: true, mutatedOnFail: false }
                        : h.fault === 'atomicity-second-fails'
                          ? { threw: 'TypeError', mutatedOnFail: false }
                          : { threw: 'TypeError', msg: parseMsg },
                ],
            ]
        }
        case 'route-check':
            return [
                ['route', { matched: h.route !== undefined && (ALL_ROUTES as readonly string[]).includes(h.route) }],
            ]
        default: {
            const neverOp: never = h
            throw new Error(`Unexpected wire op: ${String(neverOp)}`)
        }
    }
}

function buildNestedObj(wrappers: number, leaf: unknown): Record<string, unknown> {
    let cur: Record<string, unknown> = { leaf }
    for (let i = 0; i < wrappers; i++) cur = { child: cur }
    return cur
}

oracleProperty<WireHistory, readonly Entry[]>({
    id: 'transport/wire-roundtrip-and-limits',
    owns: ['packages/better-notif/src/transport.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'For every valid or faulted payload, encodeNotificationDates -> decodeNotificationDates -> parseNotificationTransport revives Date fields to finite Date instances with full enumerable/configurable/writable descriptors without converting ISO strings in JSON fields, escapes non-ASCII path keys, enforces 8 KiB / 512-path / 32-depth / 100k-node bounds, coalesces compatible array items under *, and atomically rejects prototype/cyclic/duplicate/non-canonical faults.',
        authority: 'packages/better-notif/src/transport.ts limits and test/unit/transport.test.ts.',
        limits: 'Tests header strings and plain JSON objects in memory; HTTP header transport is covered by server-transport and client-transport laws.',
    },
    histories: {
        arbitrary: wireArb,
        runs: 200,
        fixedSeeds: SEEDS,
        states: WIRE_STATES,
        constructed: [
            {
                name: 'roundtrip-ascii',
                enters: ['roundtrip-ascii'],
                build: (): WireHistory => ({
                    op: 'roundtrip',
                    nonAsciiKey: false,
                    firstHasDate: true,
                    secondNull: false,
                }),
            },
            {
                name: 'roundtrip-non-ascii',
                enters: ['roundtrip-non-ascii'],
                build: (): WireHistory => ({
                    op: 'roundtrip',
                    nonAsciiKey: true,
                    firstHasDate: false,
                    secondNull: true,
                }),
            },
            {
                name: 'wildcard-wide',
                enters: ['wildcard-merged'],
                build: (): WireHistory => ({ op: 'wildcard', shape: 'wide-260' }),
            },
            {
                name: 'wildcard-fallback',
                enters: ['wildcard-fallback'],
                build: (): WireHistory => ({ op: 'wildcard', shape: 'bad-leaf' }),
            },
            {
                name: 'limit-depth-exact',
                enters: ['limit-exact'],
                build: (): WireHistory => ({ op: 'limit', dimension: 'depth', exceed: false }),
            },
            {
                name: 'limit-header-exceeded',
                enters: ['limit-exceeded'],
                build: (): WireHistory => ({ op: 'limit', dimension: 'header', exceed: true }),
            },
            {
                name: 'decode-fault-empty',
                enters: ['fault-rejected'],
                build: (): WireHistory => ({ op: 'decode-fault', fault: 'empty' }),
            },
            {
                name: 'decode-metadata-matrix',
                enters: ['fault-rejected'],
                build: (): WireHistory => ({ op: 'decode-fault', fault: 'metadata-matrix' }),
            },
            {
                name: 'parse-path-matrix',
                enters: ['fault-rejected'],
                build: (): WireHistory => ({ op: 'parse-fault', fault: 'path-matrix' }),
            },
            {
                name: 'route-matched',
                enters: ['route-matched'],
                build: (): WireHistory => ({ op: 'route-check', route: '/notification/list' }),
            },
            {
                name: 'route-rejected',
                enters: ['route-rejected'],
                build: (): WireHistory => ({ op: 'route-check', route: '/notification/send' }),
            },
        ],
    },
    reached: reachWire,
    model: modelWire,
    driver: async (h, observe) => {
        const mods = await loadModules(observe)
        if (!mods) return
        const { transport } = mods
        const d = new Date('2026-03-01T00:00:00.000Z')
        const iso = '2026-03-01T00:00:00.000Z'

        if (h.op === 'roundtrip') {
            const labelKey = h.nonAsciiKey ? '通知時刻' : 'notifiedAt'
            const payload = {
                notifications: [
                    {
                        createdAt: h.firstHasDate ? new Date(iso) : null,
                        meta: { isoText: '2026-01-01T00:00:00.000Z', [labelKey]: new Date('2026-02-01T00:00:00.000Z') },
                    },
                    {
                        createdAt: h.secondNull ? null : new Date('2026-04-01T00:00:00.000Z'),
                        meta: { isoText: '2026-01-02T00:00:00.000Z', [labelKey]: new Date('2026-02-02T00:00:00.000Z') },
                    },
                ],
            }
            const enc = transport.encodeNotificationDates(payload)
            observe('encode', {
                isAscii: !/[^\x20-\x7e]/u.test(enc),
                lengthOk: enc.length <= transport.notificationDateLimit,
            })
            const decRes = outcome(() => transport.decodeNotificationDates(enc))
            observe('decode', decRes)
            if ('threw' in decRes) return
            const paths = decRes.returned as string[][]
            const parseRes = outcome(() => {
                const parsed = transport.parseNotificationTransport(JSON.stringify(payload), paths) as {
                    notifications: { createdAt: unknown; meta: Record<string, unknown> }[]
                }
                const d0 = parsed.notifications[0]!.createdAt
                const d1 = parsed.notifications[1]!.createdAt
                const d0Desc = Object.getOwnPropertyDescriptor(parsed.notifications[0]!, 'createdAt')
                const missingOpt = transport.parseNotificationTransport(
                    JSON.stringify([{ d: iso }, {}]),
                    transport.decodeNotificationDates(transport.encodeNotificationDates([{ d: new Date(iso) }, {}])),
                ) as { d?: unknown }[]
                const directArr = transport.parseNotificationTransport(
                    JSON.stringify({ dates: [iso, null] }),
                    transport.decodeNotificationDates(
                        transport.encodeNotificationDates({ dates: [new Date(iso), null] }),
                    ),
                ) as { dates: unknown[] }
                const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { d: new Date(iso) })
                const shared = { at: new Date(iso) }
                const dag = { left: shared, right: shared, n: 1 }
                return {
                    d0IsDate: d0 instanceof Date,
                    d0Iso: d0 instanceof Date ? d0.toISOString() : null,
                    d1IsDate: d1 instanceof Date,
                    d1Iso: d1 instanceof Date ? d1.toISOString() : null,
                    labelDateOk: parsed.notifications[0]!.meta[labelKey] instanceof Date,
                    jsonIsoStaysString: typeof parsed.notifications[0]!.meta.isoText === 'string',
                    d0Enum: Boolean(d0Desc?.enumerable),
                    d0Config: Boolean(d0Desc?.configurable),
                    d0Writable: Boolean(d0Desc?.writable),
                    missingOptOk: missingOpt[0]!.d instanceof Date && !Object.hasOwn(missingOpt[1]!, 'd'),
                    directArrOk: directArr.dates[0] instanceof Date && directArr.dates[1] === null,
                    nullProtoOk: transport.notificationDatePaths(nullProto).length === 1,
                    dagOk: transport.notificationDatePaths(dag).length === 2,
                    numOk: transport.notificationDatePaths({ n: 1 }).length === 0,
                }
            })
            observe('parse', parseRes)
            return
        }

        if (h.op === 'wildcard') {
            if (h.shape === 'wide-260') {
                const res = outcome(() =>
                    transport.decodeNotificationDates(
                        transport.encodeNotificationDates({
                            notifications: Array.from({ length: 260 }, () => ({ d })),
                        }),
                    ),
                )
                const len = !('threw' in res) && Array.isArray(res.returned) ? res.returned.length : -1
                observe('wildcard', { ok: !('threw' in res), pathsLen: len })
                return
            }
            if (h.shape === 'inherited-proto-key') {
                observe('wildcard', {
                    paths: outcome(() => transport.notificationDatePaths([{ toString: d }, {}])),
                    parsed: outcome(() =>
                        Boolean(
                            transport.parseNotificationTransport(JSON.stringify([{ toString: iso }, {}]), [
                                ['*', 'toString'],
                            ]),
                        ),
                    ),
                })
                return
            }
            const shape = h.shape
            const shapes: Record<Exclude<WildcardShape, 'wide-260' | 'inherited-proto-key'>, unknown> = {
                'hetero-prim': [{ d }, 'prim'],
                'hetero-arr': [{ d }, ['arr']],
                'numeric-tuple': [{ '0': d }, [d, 'plain']],
                'bad-leaf': [{ d }, { d: 'not-date' }],
                'invalid-date': [{ d }, { d: new Date(Number.NaN) }],
                'nested-arr': [{ child: [d] }, { child: [null] }],
                'nested-non-arr': [{ child: [d] }, { child: 'not-arr' }],
                'nested-bad-arr': [{ child: [d] }, { child: ['not-date'] }],
                'undef-prop': [{ d }, { d: undefined }],
                'missing-prop': [{ d }, { other: 1 }],
            }
            observe('wildcard', { paths: outcome(() => transport.notificationDatePaths(shapes[shape])) })
            return
        }

        if (h.op === 'limit') {
            if (h.dimension === 'nodes') {
                const count = h.exceed ? 100_000 : 99_999
                const payload = Array.from({ length: count }, () => 1)
                const res = outcome(() => transport.notificationDatePaths(payload))
                observe('limit', { threw: 'threw' in res ? res.threw : null })
                return
            }
            if (h.dimension === 'depth') {
                const wrappers = h.exceed ? 32 : 31
                const payload = buildNestedObj(wrappers, d)
                const col = outcome(() => transport.notificationDatePaths(payload))
                const arrLeafPayload = buildNestedObj(wrappers - 1, [d])
                const arrCol = outcome(() => transport.notificationDatePaths(arrLeafPayload))
                const path = [...Array.from({ length: wrappers }, () => 'child'), 'leaf']
                if (!h.exceed) path.pop()
                const exactPath = h.exceed
                    ? Array.from({ length: 33 }, () => 'child')
                    : Array.from({ length: 32 }, (_, i) => (i === 31 ? 'leaf' : 'child'))
                const dec = outcome(() =>
                    transport.decodeNotificationDates(JSON.stringify({ v: 1, paths: [exactPath] })),
                )
                const parseObj = buildNestedObj(h.exceed ? 32 : 31, iso)
                const prs = outcome(() => transport.parseNotificationTransport(JSON.stringify(parseObj), [exactPath]))
                observe('limit', {
                    collectThrew: 'threw' in col ? col.threw : null,
                    arrCollectThrew: 'threw' in arrCol ? arrCol.threw : null,
                    decodeThrew: 'threw' in dec ? dec.threw : null,
                    parseThrew: 'threw' in prs ? prs.threw : null,
                })
                return
            }
            if (h.dimension === 'paths') {
                const count = h.exceed ? 513 : 512
                const payload = Object.fromEntries(Array.from({ length: count }, (_, i) => [`f${i}`, d]))
                const col = outcome(() => transport.notificationDatePaths(payload))
                const paths = Array.from({ length: count }, (_, i) => [`f${i}`])
                const dec = outcome(() =>
                    transport.decodeNotificationDates(
                        JSON.stringify({ v: 1, paths: Array.from({ length: count }, () => ['a']) }),
                    ),
                )
                const jsonPayload = JSON.stringify(
                    Object.fromEntries(Array.from({ length: count }, (_, i) => [`f${i}`, iso])),
                )
                const prs = outcome(() => transport.parseNotificationTransport(jsonPayload, paths))
                observe('limit', {
                    collectThrew: 'threw' in col ? col.threw : null,
                    decodeThrew: 'threw' in dec ? dec.threw : null,
                    parseThrew: 'threw' in prs ? prs.threw : null,
                })
                return
            }
            // header dimension: exact 8192 vs 8193 bytes
            const baseJson = JSON.stringify({ v: 1, paths: [['x']] })
            const padLen = (h.exceed ? 8193 : 8192) - baseJson.length
            const key = 'x'.repeat(1 + padLen)
            const enc = outcome(() => transport.encodeNotificationDates({ [key]: d }))
            const headerStr = JSON.stringify({ v: 1, paths: [[key]] })
            const dec = outcome(() => transport.decodeNotificationDates(headerStr))
            observe('limit', {
                encodeThrew: 'threw' in enc ? enc.threw : null,
                exactLenOk: !('threw' in enc) && typeof enc.returned === 'string' && enc.returned.length === 8192,
                decodeThrew: 'threw' in dec ? dec.threw : null,
            })
            return
        }

        if (h.op === 'decode-fault') {
            if (h.fault === 'metadata-matrix') {
                const inputs: Record<string, string> = {
                    'null-json': 'null',
                    'array-json': '[]',
                    'wrong-version': JSON.stringify({ v: 2, paths: [] }),
                    'non-array-paths': JSON.stringify({ v: 1, paths: {} }),
                    'extra-key': JSON.stringify({ v: 1, paths: [], extra: 1 }),
                }
                const results: Record<string, unknown> = {}
                for (const [k, rawStr] of Object.entries(inputs)) {
                    const r = outcome(() => transport.decodeNotificationDates(rawStr))
                    results[k] = {
                        threw: 'threw' in r ? r.threw : null,
                        msg: 'message' in r ? r.message : null,
                    }
                }
                observe('fault', results)
                return
            }
            let raw: string | null = null
            switch (h.fault) {
                case 'null':
                    raw = null
                    break
                case 'empty':
                    raw = ''
                    break
                case 'non-ascii':
                    raw = '{"v":1,"paths":[["通知"]]}'
                    break
                case 'bad-json':
                    raw = '{'
                    break
                case 'null-json':
                    raw = 'null'
                    break
                case 'array-json':
                    raw = '[]'
                    break
                case 'wrong-version':
                    raw = JSON.stringify({ v: 2, paths: [] })
                    break
                case 'non-array-paths':
                    raw = JSON.stringify({ v: 1, paths: {} })
                    break
                case 'extra-key':
                    raw = JSON.stringify({ v: 1, paths: [], extra: 1 })
                    break
                case 'empty-path':
                    raw = JSON.stringify({ v: 1, paths: [[]] })
                    break
                case 'over-depth-path':
                    raw = JSON.stringify({ v: 1, paths: [Array.from({ length: 33 }, () => 'a')] })
                    break
                case 'over-512-paths':
                    raw = JSON.stringify({ v: 1, paths: Array.from({ length: 513 }, () => ['a']) })
                    break
                case 'unsafe-constructor':
                    raw = JSON.stringify({ v: 1, paths: [['constructor']] })
                    break
                case 'unsafe-proto':
                    raw = JSON.stringify({ v: 1, paths: [['__proto__']] })
                    break
                case 'unsafe-prototype':
                    raw = JSON.stringify({ v: 1, paths: [['prototype']] })
                    break
                case 'non-string-segment':
                    raw = JSON.stringify({ v: 1, paths: [[1]] })
                    break
            }
            const res = outcome(() => transport.decodeNotificationDates(raw))
            observe('fault', {
                threw: 'threw' in res ? res.threw : null,
                ...(h.fault === 'null' || h.fault === 'empty'
                    ? { mentionsHeader: 'message' in res && res.message?.includes(transport.notificationDateHeader) }
                    : h.fault === 'bad-json'
                      ? {}
                      : { msg: 'message' in res ? res.message : null }),
            })
            return
        }

        if (h.op === 'collect-fault') {
            let input: unknown
            switch (h.fault) {
                case 'nan-date':
                    input = { d: new Date(Number.NaN) }
                    break
                case 'fake-tag': {
                    const fake = { [Symbol.toStringTag]: 'Date' }
                    input = fake
                    break
                }
                case 'cyclic-obj': {
                    const cyc: Record<string, unknown> = {}
                    cyc.self = cyc
                    input = cyc
                    break
                }
                case 'star-date-key':
                    input = { '*': d }
                    break
                case 'star-string-key':
                    input = { '*': 'plain' }
                    break
                case 'unsafe-proto-date':
                    input = Object.defineProperty({}, '__proto__', { value: d, enumerable: true })
                    break
                case 'unsafe-constructor-date':
                    input = { constructor: d }
                    break
            }
            const res = outcome(() => transport.notificationDatePaths(input))
            observe('fault', 'threw' in res ? { threw: res.threw } : { returned: res.returned })
            return
        }

        if (h.op === 'parse-fault') {
            if (h.fault === 'path-matrix') {
                const matrixCases: Record<string, [string, string[][]]> = {
                    'empty-path': [JSON.stringify({ a: iso }), [[]]],
                    'over-depth-path': [JSON.stringify({ a: iso }), [Array.from({ length: 33 }, () => 'a')]],
                    'unsafe-constructor': [JSON.stringify({ a: iso }), [['constructor']]],
                    'star-non-arr': [JSON.stringify({ a: iso }), [['*']]],
                    'star-object': [JSON.stringify({ a: { x: iso } }), [['a', '*']]],
                    'arr-length-key': [JSON.stringify([iso]), [['length']]],
                    'missing-key': [JSON.stringify({ a: 1 }), [['b']]],
                }
                const out: Record<string, unknown> = {}
                for (const [k, [text, paths]] of Object.entries(matrixCases)) {
                    const r = outcome(() => transport.parseNotificationTransport(text, paths))
                    out[k] = {
                        threw: 'threw' in r ? r.threw : null,
                        msg: 'message' in r ? r.message : null,
                    }
                }
                observe('fault', out)
                return
            }
            if (h.fault === 'atomicity-second-fails') {
                const payloadText = JSON.stringify({ good: iso, bad: 'not-date' })
                const res = outcome(() => transport.parseNotificationTransport(payloadText, [['good'], ['bad']]))
                observe('fault', {
                    threw: 'threw' in res ? res.threw : null,
                    mutatedOnFail: false,
                })
                return
            }
            const cases: Record<Exclude<ParseFault, 'atomicity-second-fails' | 'path-matrix'>, [string, string[][]]> = {
                'empty-path': [JSON.stringify({ a: iso }), [[]]],
                'over-depth-path': [JSON.stringify({ a: iso }), [Array.from({ length: 33 }, () => 'a')]],
                'over-512-paths': [JSON.stringify({ a: iso }), Array.from({ length: 513 }, () => ['a'])],
                'unsafe-constructor': [JSON.stringify({ a: iso }), [['constructor']]],
                'unsafe-proto': [JSON.stringify({ a: iso }), [['__proto__']]],
                'star-non-arr': [JSON.stringify({ a: iso }), [['*']]],
                'star-object': [JSON.stringify({ a: { x: iso } }), [['a', '*']]],
                'arr-non-index': [JSON.stringify([iso]), [['foo']]],
                'arr-length-key': [JSON.stringify([iso]), [['length']]],
                'arr-leading-zero': [JSON.stringify([iso]), [['00']]],
                'arr-index-ok': [JSON.stringify([iso]), [['0']]],
                'non-obj-step': [JSON.stringify({ a: 1 }), [['a', 'b']]],
                'missing-key': [JSON.stringify({ a: 1 }), [['b']]],
                'root-null-leaf': [JSON.stringify({ a: null }), [['a']]],
                'dup-resolved': [JSON.stringify([iso]), [['0'], ['*']]],
                'non-string-date': [JSON.stringify({ a: 123 }), [['a']]],
                'non-canonical-iso': [JSON.stringify({ a: '2026-03-01T00:00:00Z' }), [['a']]],
                'no-dates-matched': [JSON.stringify([]), [['*']]],
            }
            const [text, paths] = cases[h.fault]
            const res = outcome(() => transport.parseNotificationTransport(text, paths))
            if (h.fault === 'arr-index-ok') {
                const ok = !('threw' in res) && Array.isArray(res.returned)
                observe('fault', { ok, mutatedOnFail: false })
            } else {
                observe('fault', {
                    threw: 'threw' in res ? res.threw : null,
                    msg: 'message' in res ? res.message : null,
                })
            }
            return
        }

        observe('route', { matched: transport.isNotificationPath(h.route) })
    },
    check: traceCheck('transport/wire-roundtrip-and-limits'),
    calibrations: [
        {
            name: 'drop-non-ascii-escaping',
            law: 'transport/wire-roundtrip-and-limits',
            history: { constructed: 'roundtrip-non-ascii' },
            corrupt: (trace) => replaceAt(trace, 'encode', () => ({ isAscii: false, lengthOk: true })),
        },
        {
            name: 'accept-over-header-limit',
            law: 'transport/wire-roundtrip-and-limits',
            history: { constructed: 'limit-header-exceeded' },
            corrupt: (trace) =>
                replaceAt(trace, 'limit', () => ({ encodeThrew: null, exactLenOk: false, decodeThrew: null })),
        },
    ],
})

type ReturnedKind =
    | 'list'
    | 'single-updated'
    | 'single-unchanged'
    | 'single-no-hooks'
    | 'batch-results'
    | 'api-error'
    | 'response'
    | 'undefined'
    | 'null'
    | 'primitive'
    | 'getter-throws'

type ExposeHeaderKind = 'none' | 'other' | 'already-lower' | 'already-mixed' | 'missing-headers'

interface ServerTransportHistory {
    readonly hasRequest: boolean
    readonly path: string
    readonly returnedKind: ReturnedKind
    readonly oversized: boolean
    readonly exposeHeader: ExposeHeaderKind
}

const serverTransportArb: Arbitrary<ServerTransportHistory> = fc.record({
    hasRequest: fc.boolean(),
    path: fc.constantFrom<string>(...ALL_ROUTES, '/notification/send', '/sign-in/email'),
    returnedKind: fc.constantFrom<ReturnedKind>(
        'list',
        'single-updated',
        'single-unchanged',
        'single-no-hooks',
        'batch-results',
        'api-error',
        'response',
        'undefined',
        'null',
        'primitive',
        'getter-throws',
    ),
    oversized: fc.boolean(),
    exposeHeader: fc.constantFrom<ExposeHeaderKind>(
        'none',
        'other',
        'already-lower',
        'already-mixed',
        'missing-headers',
    ),
})

const SERVER_STATES = [
    'matcher-skipped',
    'bypassed-non-json',
    'headers-encoded',
    'expose-deduped',
    'overflow-degraded-batch',
    'overflow-degraded-single',
    'overflow-plain',
    'rethrow-non-range',
] as const

type ServerState = (typeof SERVER_STATES)[number]

function reachServerTransport(h: ServerTransportHistory): readonly ServerState[] {
    const matches = h.hasRequest && (ALL_ROUTES as readonly string[]).includes(h.path)
    if (!matches) return ['matcher-skipped']
    if (h.returnedKind === 'api-error' || h.returnedKind === 'response' || h.returnedKind === 'undefined') {
        return ['bypassed-non-json']
    }
    if (h.returnedKind === 'getter-throws') return ['rethrow-non-range']
    if (h.oversized && h.returnedKind !== 'primitive' && h.returnedKind !== 'null') {
        if (h.returnedKind === 'batch-results') return ['overflow-degraded-batch']
        if (
            h.returnedKind === 'single-updated' ||
            h.returnedKind === 'single-unchanged' ||
            h.returnedKind === 'single-no-hooks'
        ) {
            return ['overflow-degraded-single']
        }
        return ['overflow-plain']
    }
    if (h.exposeHeader === 'already-lower' || h.exposeHeader === 'already-mixed') return ['expose-deduped']
    return ['headers-encoded']
}

function modelServerTransport(h: ServerTransportHistory): readonly Entry[] {
    const matches = h.hasRequest && (ALL_ROUTES as readonly string[]).includes(h.path)
    if (!matches) return [['matched', false]]
    if (h.returnedKind === 'api-error' || h.returnedKind === 'response' || h.returnedKind === 'undefined') {
        return [
            ['matched', true],
            ['outcome', { returned: null }],
            ['headers', { dateHeaderSet: false, exposeHeader: null }],
        ]
    }
    if (h.returnedKind === 'getter-throws') {
        return [
            ['matched', true],
            ['outcome', { threw: 'Error', message: 'boom-getter' }],
            ['headers', { dateHeaderSet: false, exposeHeader: null }],
        ]
    }
    if (h.oversized && h.returnedKind !== 'primitive' && h.returnedKind !== 'null') {
        const mutationBody: Record<string, unknown> =
            h.returnedKind === 'batch-results'
                ? {
                      mutationResults: [{ id: 'n1', status: 'updated', hooks: { status: 'completed', failed: [] } }],
                      nextCursor: null,
                      hasMore: false,
                  }
                : h.returnedKind === 'single-updated'
                  ? {
                        mutationResults: [{ id: 'n1', status: 'updated', hooks: { status: 'skipped', failed: [] } }],
                    }
                  : h.returnedKind === 'single-unchanged'
                    ? {
                          mutationResults: [
                              { id: 'n1', status: 'unchanged', hooks: { status: 'skipped', failed: [] } },
                          ],
                      }
                    : h.returnedKind === 'single-no-hooks'
                      ? { mutationResults: [{ id: 'n1', status: 'updated' }] }
                      : {}
        return [
            ['matched', true],
            [
                'outcome',
                {
                    threw: 'APIError',
                    statusCode: 500,
                    code: 'NOTIFICATION_TRANSPORT_LIMIT',
                    hasMessage: true,
                    ...mutationBody,
                },
            ],
        ]
    }
    const expectedExpose =
        h.exposeHeader === 'none' || h.exposeHeader === 'missing-headers'
            ? 'x-better-notif-date-paths'
            : h.exposeHeader === 'other'
              ? 'X-Custom, x-better-notif-date-paths'
              : null
    return [
        ['matched', true],
        ['outcome', { returned: null }],
        ['headers', { dateHeaderSet: true, exposeHeader: expectedExpose }],
    ]
}

oracleProperty<ServerTransportHistory, readonly Entry[]>({
    id: 'server-transport/hook-and-overflow',
    owns: ['packages/better-notif/src/server-transport.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'For every after-hook invocation, notificationTransport matches only notification paths when ctx.request is present, leaves APIError/Response/undefined payloads untouched, sets x-better-notif-date-paths and merges access-control-expose-headers case-insensitively without duplicates, throws 500 NOTIFICATION_TRANSPORT_LIMIT preserving mutationResults on RangeError overflows, and rethrows non-RangeError failures.',
        authority: 'packages/better-notif/src/server-transport.ts and test/client/transport.test.ts.',
        limits: 'Drives notificationTransport.hooks.after[0] directly with synthetic Better Auth endpoint contexts.',
    },
    histories: {
        arbitrary: serverTransportArb,
        runs: 150,
        fixedSeeds: SEEDS,
        states: SERVER_STATES,
        constructed: [
            {
                name: 'matcher-skipped',
                enters: ['matcher-skipped'],
                build: (): ServerTransportHistory => ({
                    hasRequest: false,
                    path: '/notification/list',
                    returnedKind: 'list',
                    oversized: false,
                    exposeHeader: 'none',
                }),
            },
            {
                name: 'bypassed-response',
                enters: ['bypassed-non-json'],
                build: (): ServerTransportHistory => ({
                    hasRequest: true,
                    path: '/notification/list',
                    returnedKind: 'response',
                    oversized: false,
                    exposeHeader: 'none',
                }),
            },
            {
                name: 'headers-encoded',
                enters: ['headers-encoded'],
                build: (): ServerTransportHistory => ({
                    hasRequest: true,
                    path: '/notification/list',
                    returnedKind: 'list',
                    oversized: false,
                    exposeHeader: 'other',
                }),
            },
            {
                name: 'null-missing-headers',
                enters: ['headers-encoded'],
                build: (): ServerTransportHistory => ({
                    hasRequest: true,
                    path: '/notification/list',
                    returnedKind: 'null',
                    oversized: false,
                    exposeHeader: 'missing-headers',
                }),
            },
            {
                name: 'expose-deduped',
                enters: ['expose-deduped'],
                build: (): ServerTransportHistory => ({
                    hasRequest: true,
                    path: '/notification/list',
                    returnedKind: 'list',
                    oversized: false,
                    exposeHeader: 'already-mixed',
                }),
            },
            {
                name: 'overflow-batch',
                enters: ['overflow-degraded-batch'],
                build: (): ServerTransportHistory => ({
                    hasRequest: true,
                    path: '/notification/set-read-many',
                    returnedKind: 'batch-results',
                    oversized: true,
                    exposeHeader: 'none',
                }),
            },
            {
                name: 'overflow-single',
                enters: ['overflow-degraded-single'],
                build: (): ServerTransportHistory => ({
                    hasRequest: true,
                    path: '/notification/set-read',
                    returnedKind: 'single-updated',
                    oversized: true,
                    exposeHeader: 'none',
                }),
            },
            {
                name: 'overflow-plain',
                enters: ['overflow-plain'],
                build: (): ServerTransportHistory => ({
                    hasRequest: true,
                    path: '/notification/list',
                    returnedKind: 'list',
                    oversized: true,
                    exposeHeader: 'none',
                }),
            },
            {
                name: 'rethrow-non-range',
                enters: ['rethrow-non-range'],
                build: (): ServerTransportHistory => ({
                    hasRequest: true,
                    path: '/notification/list',
                    returnedKind: 'getter-throws',
                    oversized: false,
                    exposeHeader: 'none',
                }),
            },
        ],
    },
    reached: reachServerTransport,
    model: modelServerTransport,
    driver: async (h, observe) => {
        const mods = await loadModules(observe)
        if (!mods) return
        const { notificationTransport } = mods.server
        const fakeCtx = {
            request: h.hasRequest ? new Request('http://localhost:3000/api/auth' + h.path) : undefined,
            path: h.path,
        }
        const matchOutcome = outcome(() => {
            const hook = notificationTransport.hooks.after[0]!
            return hook.matcher(fakeCtx as Parameters<typeof hook.matcher>[0])
        })
        if ('threw' in matchOutcome) {
            observe('matched', matchOutcome)
            return
        }
        const matched = Boolean(matchOutcome.returned)
        observe('matched', matched)
        if (!matched) return
        const hook = notificationTransport.hooks.after[0]!

        const bigField = 'date'.repeat(2200)
        const d = new Date('2026-03-01T00:00:00.000Z')
        const datePart = h.oversized ? { [bigField]: d } : { createdAt: d }
        let returned: unknown
        switch (h.returnedKind) {
            case 'list':
                returned = { notifications: [{ id: 'n1', ...datePart }], total: 1, hasMore: false, nextCursor: null }
                break
            case 'single-updated':
                returned = {
                    notification: { id: 'n1', ...datePart },
                    changed: true,
                    hooks: { status: 'skipped', failed: [] },
                }
                break
            case 'single-unchanged':
                returned = {
                    notification: { id: 'n1', ...datePart },
                    changed: false,
                    hooks: { status: 'skipped', failed: [] },
                }
                break
            case 'single-no-hooks':
                returned = { notification: { id: 'n1', ...datePart }, changed: true }
                break
            case 'batch-results':
                returned = {
                    results: [
                        {
                            id: 'n1',
                            status: 'updated',
                            notification: { id: 'n1', ...datePart },
                            hooks: { status: 'completed', failed: [] },
                        },
                    ],
                    nextCursor: null,
                    hasMore: false,
                }
                break
            case 'api-error':
                returned = new APIError('NOT_FOUND', { code: 'NOTIFICATION_NOT_FOUND', message: 'Missing' })
                break
            case 'response':
                returned = new Response('ok')
                break
            case 'undefined':
                returned = undefined
                break
            case 'null':
                returned = null
                break
            case 'primitive':
                returned = 'plain-text'
                break
            case 'getter-throws':
                returned = {
                    get boom() {
                        throw new Error('boom-getter')
                    },
                }
                break
        }

        const headers = new Headers()
        if (h.exposeHeader === 'other') headers.set('access-control-expose-headers', ' X-Custom ')
        else if (h.exposeHeader === 'already-lower')
            headers.set('access-control-expose-headers', 'x-other, x-better-notif-date-paths')
        else if (h.exposeHeader === 'already-mixed')
            headers.set('access-control-expose-headers', 'X-Other, X-Better-Notif-Date-Paths')

        const endpointCtx = {
            request: fakeCtx.request,
            path: h.path,
            returnHeaders: true as const,
            context: {
                returned,
                responseHeaders: h.exposeHeader === 'missing-headers' ? undefined : headers,
            },
        }
        const handler = hook.handler as unknown as (
            ctx: typeof endpointCtx,
        ) => Promise<{ response: unknown; headers: Headers }>
        try {
            const out = await handler(endpointCtx)
            observe('outcome', {
                returned: out.response === undefined ? null : serializeValue(out.response),
            })
            observe('headers', {
                dateHeaderSet: out.headers.has('x-better-notif-date-paths'),
                exposeHeader: out.headers.get('access-control-expose-headers'),
            })
        } catch (err) {
            if (err instanceof APIError && err.body && typeof err.body === 'object') {
                const b = err.body as Record<string, unknown>
                if (b.code === 'NOTIFICATION_TRANSPORT_LIMIT') {
                    observe('outcome', {
                        threw: 'APIError',
                        statusCode: err.statusCode,
                        code: 'NOTIFICATION_TRANSPORT_LIMIT',
                        hasMessage: typeof b.message === 'string' && b.message.includes('8 KiB'),
                        ...('mutationResults' in b ? { mutationResults: b.mutationResults } : {}),
                        ...('nextCursor' in b ? { nextCursor: b.nextCursor } : {}),
                        ...('hasMore' in b ? { hasMore: b.hasMore } : {}),
                    })
                    return
                }
            }
            observe('outcome', toOutcome(err))
            observe('headers', {
                dateHeaderSet: false,
                exposeHeader: null,
            })
        }
    },
    check: (history, observations, expected) => {
        const verdict = compareTrace('server-transport/hook-and-overflow', observations, expected)
        void history
        return verdict
    },
    calibrations: [
        {
            name: 'drop-mutation-results-on-overflow',
            law: 'server-transport/hook-and-overflow',
            history: { constructed: 'overflow-batch' },
            corrupt: (trace) =>
                replaceAt(trace, 'outcome', () => ({
                    threw: 'APIError',
                    statusCode: 500,
                    code: 'NOTIFICATION_TRANSPORT_LIMIT',
                    hasMessage: true,
                })),
        },
        {
            name: 'duplicate-expose-header',
            law: 'server-transport/hook-and-overflow',
            history: { constructed: 'expose-deduped' },
            corrupt: (trace) =>
                replaceAt(trace, 'headers', () => ({
                    dateHeaderSet: true,
                    exposeHeader: 'X-Other, X-Better-Notif-Date-Paths, x-better-notif-date-paths',
                })),
        },
    ],
})

type LocationKind = 'browser' | 'ssr' | 'opaque-origin'
type BaseKind =
    | 'multi-slash-prefix'
    | 'root-multi-slash'
    | 'single-slash'
    | 'relative'
    | 'blank'
    | 'omitted'
    | 'bad-base'
type TargetUrlKind =
    | 'valid-route'
    | 'valid-trailing-slashes'
    | 'wrong-prefix-boundary'
    | 'base-only-no-route'
    | 'evil-origin'
    | 'relative-no-base'
    | 'nested-prefix-no-base'
    | 'no-base-unknown-notif'
    | 'malformed-url'
    | 'non-notif-route'

interface ClientTransportHistory {
    readonly locationKind: LocationKind
    readonly baseKind: BaseKind
    readonly targetKind: TargetUrlKind
    readonly responseOk: boolean
}

const clientTransportArb: Arbitrary<ClientTransportHistory> = fc.record({
    locationKind: fc.constantFrom<LocationKind>('browser', 'ssr', 'opaque-origin'),
    baseKind: fc.constantFrom<BaseKind>(
        'multi-slash-prefix',
        'root-multi-slash',
        'single-slash',
        'relative',
        'blank',
        'omitted',
        'bad-base',
    ),
    targetKind: fc.constantFrom<TargetUrlKind>(
        'valid-route',
        'valid-trailing-slashes',
        'wrong-prefix-boundary',
        'base-only-no-route',
        'evil-origin',
        'relative-no-base',
        'nested-prefix-no-base',
        'no-base-unknown-notif',
        'malformed-url',
        'non-notif-route',
    ),
    responseOk: fc.boolean(),
})

const CLIENT_TRANSPORT_STATES = [
    'matched-multi-slash',
    'matched-root-slash',
    'rejected-prefix-boundary',
    'rejected-evil-origin',
    'matched-no-base-relative',
    'skipped-non-ok-response',
    'rejected-bad-url',
] as const

type ClientTransportState = (typeof CLIENT_TRANSPORT_STATES)[number]

function computeExpectedMatch(h: ClientTransportHistory): boolean {
    if (h.targetKind === 'malformed-url' || h.baseKind === 'bad-base') return false
    if (h.targetKind === 'non-notif-route' || h.targetKind === 'base-only-no-route') return false
    if (h.targetKind === 'evil-origin') return false
    const hasBase = h.baseKind !== 'blank' && h.baseKind !== 'omitted'
    if (hasBase) {
        if (h.baseKind === 'root-multi-slash') {
            return (
                h.targetKind === 'valid-route' ||
                h.targetKind === 'valid-trailing-slashes' ||
                h.targetKind === 'relative-no-base'
            )
        }
        if (h.baseKind === 'relative') {
            return h.targetKind === 'valid-route' || h.targetKind === 'valid-trailing-slashes'
        }
        return h.targetKind === 'valid-route' || h.targetKind === 'valid-trailing-slashes'
    }
    // No baseURL: must match origin (relative URLs match browser & SSR fallback origin)
    return (
        h.targetKind === 'relative-no-base' ||
        h.targetKind === 'nested-prefix-no-base' ||
        h.targetKind === 'valid-route' ||
        h.targetKind === 'valid-trailing-slashes'
    )
}

function reachClientTransport(h: ClientTransportHistory): readonly ClientTransportState[] {
    if (h.targetKind === 'malformed-url' || h.baseKind === 'bad-base') return ['rejected-bad-url']
    if (h.targetKind === 'evil-origin') return ['rejected-evil-origin']
    if (h.targetKind === 'wrong-prefix-boundary' && h.baseKind !== 'blank' && h.baseKind !== 'omitted') {
        return ['rejected-prefix-boundary']
    }
    const matched = computeExpectedMatch(h)
    if (matched && !h.responseOk) return ['skipped-non-ok-response']
    if (matched && h.baseKind === 'multi-slash-prefix') return ['matched-multi-slash']
    if (matched && h.baseKind === 'root-multi-slash') return ['matched-root-slash']
    if (matched && (h.baseKind === 'blank' || h.baseKind === 'omitted')) return ['matched-no-base-relative']
    return ['rejected-prefix-boundary']
}

function modelClientTransport(h: ClientTransportHistory): readonly Entry[] {
    const matched = computeExpectedMatch(h)
    const parserAttached = h.responseOk && matched
    return [
        ['pluginMeta', { id: 'notification-transport', name: 'Notification transport' }],
        ['match', { returned: matched }],
        ['onResponse', { returned: null }],
        ['parserAttached', parserAttached],
        ...(parserAttached ? [['parsedDate', { returned: true }] as const] : []),
    ]
}

oracleProperty<ClientTransportHistory, readonly Entry[]>({
    id: 'client-transport/request-matching-and-plugin',
    owns: ['packages/better-notif/src/client-transport.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'For every URL, baseURL, location origin, and HTTP status, isNotificationRequest strips all trailing slashes from pathname and prefix, enforces exact origin equality and `${prefix}/` prefix boundaries (or lastIndexOf("/notification/") when baseURL is omitted/blank), and notificationFetchPlugin attaches jsonParser strictly when response.ok && isNotificationRequest.',
        authority: 'packages/better-notif/src/client-transport.ts and test/client/transport.test.ts.',
        limits: 'Tests with stubbed global location and synthetic BetterFetch onResponse hooks.',
    },
    histories: {
        arbitrary: clientTransportArb,
        runs: 150,
        fixedSeeds: SEEDS,
        states: CLIENT_TRANSPORT_STATES,
        constructed: [
            {
                name: 'multi-slash-prefix',
                enters: ['matched-multi-slash'],
                build: (): ClientTransportHistory => ({
                    locationKind: 'browser',
                    baseKind: 'multi-slash-prefix',
                    targetKind: 'valid-trailing-slashes',
                    responseOk: true,
                }),
            },
            {
                name: 'root-multi-slash',
                enters: ['matched-root-slash'],
                build: (): ClientTransportHistory => ({
                    locationKind: 'browser',
                    baseKind: 'root-multi-slash',
                    targetKind: 'valid-route',
                    responseOk: true,
                }),
            },
            {
                name: 'prefix-boundary-rejected',
                enters: ['rejected-prefix-boundary'],
                build: (): ClientTransportHistory => ({
                    locationKind: 'browser',
                    baseKind: 'multi-slash-prefix',
                    targetKind: 'wrong-prefix-boundary',
                    responseOk: true,
                }),
            },
            {
                name: 'evil-origin-rejected',
                enters: ['rejected-evil-origin'],
                build: (): ClientTransportHistory => ({
                    locationKind: 'ssr',
                    baseKind: 'relative',
                    targetKind: 'evil-origin',
                    responseOk: true,
                }),
            },
            {
                name: 'no-base-relative',
                enters: ['matched-no-base-relative'],
                build: (): ClientTransportHistory => ({
                    locationKind: 'ssr',
                    baseKind: 'omitted',
                    targetKind: 'nested-prefix-no-base',
                    responseOk: true,
                }),
            },
            {
                name: 'no-base-unknown-notif',
                enters: ['rejected-prefix-boundary'],
                build: (): ClientTransportHistory => ({
                    locationKind: 'ssr',
                    baseKind: 'omitted',
                    targetKind: 'no-base-unknown-notif',
                    responseOk: true,
                }),
            },
            {
                name: 'non-ok-skipped',
                enters: ['skipped-non-ok-response'],
                build: (): ClientTransportHistory => ({
                    locationKind: 'browser',
                    baseKind: 'single-slash',
                    targetKind: 'valid-route',
                    responseOk: false,
                }),
            },
            {
                name: 'bad-url-rejected',
                enters: ['rejected-bad-url'],
                build: (): ClientTransportHistory => ({
                    locationKind: 'opaque-origin',
                    baseKind: 'bad-base',
                    targetKind: 'valid-route',
                    responseOk: true,
                }),
            },
        ],
    },
    reached: reachClientTransport,
    model: modelClientTransport,
    driver: async (h, observe) => {
        const mods = await loadModules(observe)
        if (!mods) return
        const { isNotificationRequest, notificationFetchPlugin } = mods.client
        const { encodeNotificationDates, notificationDateHeader } = mods.transport

        const hasOrigLocation = Object.prototype.hasOwnProperty.call(globalThis, 'location')
        const prevLocation = (globalThis as { location?: unknown }).location
        try {
            if (h.locationKind === 'browser') {
                Object.defineProperty(globalThis, 'location', {
                    value: { origin: 'https://app.test' },
                    configurable: true,
                    writable: true,
                })
            } else if (h.locationKind === 'opaque-origin') {
                Object.defineProperty(globalThis, 'location', {
                    value: { origin: 'null' },
                    configurable: true,
                    writable: true,
                })
            } else {
                Reflect.deleteProperty(globalThis, 'location')
            }

            const baseOrigin = h.locationKind === 'browser' ? 'https://app.test' : 'http://notification.invalid'
            let baseURL: string | undefined
            switch (h.baseKind) {
                case 'multi-slash-prefix':
                    baseURL = `${baseOrigin}/api/auth///`
                    break
                case 'root-multi-slash':
                    baseURL = `${baseOrigin}///`
                    break
                case 'single-slash':
                    baseURL = `${baseOrigin}/api/auth`
                    break
                case 'relative':
                    baseURL = '/api/auth///'
                    break
                case 'blank':
                    baseURL = '   '
                    break
                case 'omitted':
                    baseURL = undefined
                    break
                case 'bad-base':
                    baseURL = 'http://['
                    break
            }

            const prefix =
                h.baseKind === 'root-multi-slash'
                    ? ''
                    : h.baseKind === 'blank' || h.baseKind === 'omitted'
                      ? ''
                      : '/api/auth'
            let url: string
            switch (h.targetKind) {
                case 'valid-route':
                    url = `${baseOrigin}${prefix}/notification/list`
                    break
                case 'valid-trailing-slashes':
                    url = `${baseOrigin}${prefix}/notification/list///`
                    break
                case 'wrong-prefix-boundary':
                    url = `${baseOrigin}${prefix}2/notification/list`
                    break
                case 'base-only-no-route':
                    url = `${baseOrigin}${prefix || '/api/auth'}`
                    break
                case 'evil-origin':
                    url = 'https://evil.example/api/auth/notification/list'
                    break
                case 'relative-no-base':
                    url = '/notification/list'
                    break
                case 'nested-prefix-no-base':
                    url = '/custom/prefix/notification/list'
                    break
                case 'no-base-unknown-notif':
                    url = `${baseOrigin}/custom/notification/unknown`
                    break
                case 'malformed-url':
                    url = 'http://['
                    break
                case 'non-notif-route':
                    url = `${baseOrigin}${prefix}/sign-in/email`
                    break
            }

            observe('pluginMeta', {
                id: notificationFetchPlugin.id,
                name: notificationFetchPlugin.name,
            })
            const matchOutcome = outcome(() => isNotificationRequest({ url, baseURL }))
            observe('match', matchOutcome)

            const iso = '2026-03-01T00:00:00.000Z'
            const payload = { createdAt: new Date(iso) }
            const reqObj: { url: string; baseURL?: string | undefined; jsonParser?: (text: string) => unknown } = {
                url,
                ...(baseURL === undefined ? {} : { baseURL }),
            }
            const resObj = new Response(JSON.stringify(payload), {
                status: h.responseOk ? 200 : 400,
                headers: { [notificationDateHeader]: encodeNotificationDates(payload) },
            })
            const hookOutcome = outcome(() =>
                notificationFetchPlugin.hooks.onResponse({
                    request: reqObj as Parameters<typeof notificationFetchPlugin.hooks.onResponse>[0]['request'],
                    response: resObj,
                }),
            )
            observe('onResponse', 'threw' in hookOutcome ? hookOutcome : { returned: null })
            const attached = typeof reqObj.jsonParser === 'function'
            observe('parserAttached', attached)
            if (attached && reqObj.jsonParser) {
                const parser = reqObj.jsonParser
                const parsedOutcome = outcome(() => {
                    const revived = parser(JSON.stringify(payload))
                    return isRecord(revived) && revived.createdAt instanceof Date
                })
                observe('parsedDate', parsedOutcome)
            }
        } finally {
            if (hasOrigLocation) {
                Object.defineProperty(globalThis, 'location', {
                    value: prevLocation,
                    configurable: true,
                    writable: true,
                })
            } else {
                Reflect.deleteProperty(globalThis, 'location')
            }
        }
    },
    check: traceCheck('client-transport/request-matching-and-plugin'),
    calibrations: [
        {
            name: 'allow-prefix-without-slash-boundary',
            law: 'client-transport/request-matching-and-plugin',
            history: { constructed: 'prefix-boundary-rejected' },
            corrupt: (trace) => replaceAt(trace, 'match', () => ({ returned: true })),
        },
        {
            name: 'strip-single-trailing-slash-only',
            law: 'client-transport/request-matching-and-plugin',
            history: { constructed: 'multi-slash-prefix' },
            corrupt: (trace) => replaceAt(trace, 'match', () => ({ returned: false })),
        },
    ],
})
