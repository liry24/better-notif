/*
This oracle owns cursor/UTF-8 ordering, filter compilation, and recipient list paging (`packages/better-notif/src/query.ts`)
as well as administrative query/count/batch schemas and orchestration (`packages/better-notif/src/management.ts`).

```ts
const list = await listNotifications(ctx, model, 'u1', { limit: 20, read: 'unread' }, accessWhere)
const unread = await unreadCount(ctx, model, { userIds: ['u1'], filter: { read: 'read', archived: 'all' } })
const batch = await mutateNotifications(ctx, options, model, target, { field: 'readAt', value: true })
```

Suppose a paginated list splits a shared `createdAt` timestamp across a page boundary while mixing serial and string IDs,
or a base64url cursor exercises `+`/`/`/`=` padding or malformed payloads, or a batch mutation concurrently loses rows to
deletion, hits `NOTIFICATION_*` denials vs unexpected storage errors, or suppresses no-op hooks: `query.ts` and
`management.ts` must preserve total monotonic ordering, strict cursor/schema validation, forced `unreadCount` invariants,
and exact per-item outcome isolation.

Two independent laws guard these contracts:
1. `query/ordering-filters-and-paging`: For every UTF-8 / astral / surrogate / serial comparison, `pageIds` slice,
   `filterConditions` / `notificationWhere` combination, cursor encode/decode edge, and tie-broken `listNotifications`
   request, ordering matches exact UTF-8 byte / serial unsigned-integer rules, cursors validate strictly, and multi-page
   iteration reproduces complete DB ordering without skipping or duplicating boundary tie groups.
2. `management/schemas-list-count-and-batch`: For every schema validation probe, `listUserNotifications`, `unreadCount`,
   and `mutateNotifications` execution across `ids` and query-scan modes, schemas enforce strict bounds and defaults,
   `unreadCount` always forces `read: 'unread'` while letting `filter.archived` override `'unarchived'`, empty `pageIds`
   avoids extra adapter reads, managed default actor bypasses policies only when omitted, and concurrent deletion or
   adapter failures map deterministically to `not_found`, `NOTIFICATION_*`, or logged `NOTIFICATION_MUTATION_FAILED`.

All models derive expected outcomes independently from history parameters without calling production helpers under test.

Limits: Drives `query.ts` and `management.ts` against `createMemoryDb` with simulated concurrent hooks and real `createNotificationModel`.
*/
import type { Where } from '@better-auth/core/db/adapter'
import { oracleProperty } from '@tanstack/oracles'
import { APIError } from 'better-auth/api'

import { createNotificationModel } from '../../packages/better-notif/src/fields'
import {
    listUserNotifications,
    mutateNotifications,
    notificationFilterSchema,
    ownBatchSchema,
    unreadCount,
    userTargetSchema,
    type NotificationBatchResult,
    type NotificationMutation,
} from '../../packages/better-notif/src/management'
import {
    compareId,
    compareUtf8,
    filterConditions,
    listNotifications,
    notificationWhere,
    pageIds,
} from '../../packages/better-notif/src/query'
import type {
    NotificationActor,
    NotificationContext,
    NotificationOptions,
    StoredNotification,
} from '../../packages/better-notif/src/types'
import {
    compareTrace,
    createMemoryDb,
    createTestLogger,
    fc,
    replaceAt,
    SEEDS,
    toOutcome,
    type Arbitrary,
    type Entry,
} from './support'

const utf8Encoder = new TextEncoder()
const unsignedInt = /^(?:0|[1-9]\d*)$/u

function specEncodeBase64Url(text: string): string {
    let bin = ''
    for (const byte of utf8Encoder.encode(text)) bin += String.fromCharCode(byte)
    return btoa(bin).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '')
}

function specCompareUtf8(a: string, b: string): number {
    const ab = utf8Encoder.encode(a)
    const bb = utf8Encoder.encode(b)
    const len = Math.min(ab.length, bb.length)
    for (let i = 0; i < len; i++) {
        if (ab[i] !== bb[i]) return ab[i]! - bb[i]!
    }
    return ab.length - bb.length
}

function specCompareId(a: string, b: string, serial: boolean): number {
    if (!serial) return specCompareUtf8(a, b)
    const aNum = unsignedInt.test(a)
    const bNum = unsignedInt.test(b)
    if (aNum && bNum) return a.length !== b.length ? a.length - b.length : specCompareUtf8(a, b)
    if (aNum !== bNum) return aNum ? -1 : 1
    return specCompareUtf8(a, b)
}

const serializeWhere = (where: readonly Where[]) =>
    where.map((w) => ({
        ...w,
        value: w.value instanceof Date ? w.value.toISOString() : w.value,
    }))

function specFilterConditions(
    filter:
        | {
              type?: string | undefined
              read?: 'all' | 'read' | 'unread' | undefined
              archived?: 'all' | 'archived' | 'unarchived' | undefined
              createdBefore?: Date | undefined
              fields?: Record<string, unknown> | undefined
          }
        | undefined,
): Where[] {
    if (!filter) return []
    const where: Where[] = []
    if (filter.fields && typeof filter.fields.topic === 'string') {
        where.push({ field: 'topic', operator: 'eq', value: filter.fields.topic })
    }
    if (filter.type !== undefined) where.push({ field: 'type', value: filter.type })
    if (filter.createdBefore) where.push({ field: 'createdAt', operator: 'lt', value: filter.createdBefore })
    if (filter.read && filter.read !== 'all') {
        where.push({ field: 'readAt', operator: filter.read === 'unread' ? 'eq' : 'ne', value: null })
    }
    if (filter.archived && filter.archived !== 'all') {
        where.push({ field: 'archivedAt', operator: filter.archived === 'unarchived' ? 'eq' : 'ne', value: null })
    }
    return where
}

type QueryHistory =
    | {
          readonly op: 'compare'
          readonly mode: 'utf8' | 'id-string' | 'id-serial'
          readonly left: string
          readonly right: string
      }
    | {
          readonly op: 'page-ids'
          readonly serial: boolean
          readonly cursor: string | undefined
          readonly limit: number
      }
    | {
          readonly op: 'filters'
          readonly includeUser: boolean
          readonly omitFilter: boolean
          readonly typeVal: undefined | '' | 'alert'
          readonly readVal: undefined | 'all' | 'read' | 'unread'
          readonly archivedVal: undefined | 'all' | 'archived' | 'unarchived'
          readonly hasBefore: boolean
          readonly topicVal: string | undefined
      }
    | {
          readonly op: 'list'
          readonly serial: boolean
          readonly omitLimit: boolean
          readonly omitAccessWhere: boolean
          readonly accessScope: 'none' | 'unread-only' | 'topic-beta'
          readonly cursorKind:
              | 'none'
              | 'empty-str'
              | 'bad-chars'
              | 'bad-json'
              | 'bad-tuple'
              | 'first-page'
              | 'multi-page'
          readonly tieLayout: 'tied-overflow' | 'single-group' | 'multi-tier' | 'special-ids'
          readonly readFilter: undefined | 'all' | 'unread' | 'read'
          readonly archivedFilter: undefined | 'all' | 'unarchived' | 'archived'
          readonly limit: 1 | 2 | 3
      }

const sampleStrings = [
    '',
    'a',
    'ab',
    'b',
    '\uD7FF',
    '\uD800',
    '\uFFFD',
    '\uFFFDx',
    '\uE000',
    '\uE001',
    '\uF000',
    '\u{10000}',
    '\u{10001}',
    'x\uE000',
    'x\u{10000}',
    '0',
    '01',
    '2',
    '10',
    '9007199254740992',
    '9007199254740993',
    '-1',
    'alpha',
] as const

const queryArb: Arbitrary<QueryHistory> = fc.oneof(
    {
        weight: 2,
        arbitrary: fc.record({
            op: fc.constant('compare' as const),
            mode: fc.constantFrom<'utf8' | 'id-string' | 'id-serial'>('utf8', 'id-string', 'id-serial'),
            left: fc.constantFrom(...sampleStrings),
            right: fc.constantFrom(...sampleStrings),
        }),
    },
    {
        weight: 2,
        arbitrary: fc.record({
            op: fc.constant('page-ids' as const),
            serial: fc.boolean(),
            cursor: fc.constantFrom<string | undefined>(undefined, '0', '2', '10', '9007199254740993', 'alpha'),
            limit: fc.constantFrom(0, 1, 2, 4, 10),
        }),
    },
    {
        weight: 2,
        arbitrary: fc.record({
            op: fc.constant('filters' as const),
            includeUser: fc.boolean(),
            omitFilter: fc.boolean(),
            typeVal: fc.constantFrom<undefined | '' | 'alert'>(undefined, '', 'alert'),
            readVal: fc.constantFrom<undefined | 'all' | 'read' | 'unread'>(undefined, 'all', 'read', 'unread'),
            archivedVal: fc.constantFrom<undefined | 'all' | 'archived' | 'unarchived'>(
                undefined,
                'all',
                'archived',
                'unarchived',
            ),
            hasBefore: fc.boolean(),
            topicVal: fc.constantFrom<string | undefined>(undefined, 'news'),
        }),
    },
    {
        weight: 5,
        arbitrary: fc.record({
            op: fc.constant('list' as const),
            serial: fc.boolean(),
            omitLimit: fc.boolean(),
            omitAccessWhere: fc.boolean(),
            accessScope: fc.constantFrom<'none' | 'unread-only' | 'topic-beta'>('none', 'unread-only', 'topic-beta'),
            cursorKind: fc.constantFrom<
                'none' | 'empty-str' | 'bad-chars' | 'bad-json' | 'bad-tuple' | 'first-page' | 'multi-page'
            >('none', 'empty-str', 'bad-chars', 'bad-json', 'bad-tuple', 'first-page', 'multi-page'),
            tieLayout: fc.constantFrom<'tied-overflow' | 'single-group' | 'multi-tier' | 'special-ids'>(
                'tied-overflow',
                'single-group',
                'multi-tier',
                'special-ids',
            ),
            readFilter: fc.constantFrom<undefined | 'all' | 'unread' | 'read'>(undefined, 'all', 'unread', 'read'),
            archivedFilter: fc.constantFrom<undefined | 'all' | 'unarchived' | 'archived'>(
                undefined,
                'all',
                'unarchived',
                'archived',
            ),
            limit: fc.constantFrom<1 | 2 | 3>(1, 2, 3),
        }),
    },
)

const QUERY_STATES = [
    'utf8-compared',
    'serial-compared',
    'ids-paged',
    'filters-compiled',
    'list-invalid-cursor',
    'list-multi-page',
    'list-tied-boundary',
    'list-default-limit',
] as const
type QueryState = (typeof QUERY_STATES)[number]

interface SeedListRow {
    readonly id: string
    readonly userId: string
    readonly type: string
    readonly createdAt: Date
    readonly readAt: Date | null
    readonly archivedAt: Date | null
    readonly topic: string | null
    readonly idempotencyKey: string
    readonly contentHash: string
}

function buildListDataset(h: Extract<QueryHistory, { op: 'list' }>): {
    readonly rows: readonly SeedListRow[]
    readonly cursorAnchorId?: string
    readonly cursorAnchorDate?: Date
} {
    const t3 = new Date('2026-03-01T00:00:00.000Z')
    const t2 = new Date('2026-02-01T00:00:00.000Z')
    const t1 = new Date('2026-01-01T00:00:00.000Z')
    const mk = (
        id: string,
        createdAt: Date,
        opts?: { userId?: string; read?: boolean; archived?: boolean; topic?: string },
    ): SeedListRow => ({
        id,
        userId: opts?.userId ?? 'u-owner',
        type: 'alert',
        createdAt,
        readAt: opts?.read ? t1 : null,
        archivedAt: opts?.archived ? t1 : null,
        topic: opts?.topic ?? 'alpha',
        idempotencyKey: `ik-${id}`,
        contentHash: `ch-${id}`,
    })

    if (h.tieLayout === 'tied-overflow') {
        // Every owner row shares exact t2 so pageRows returns immediately on tied.length === limit + 1.
        const ids = h.serial ? ['1', '2', '3', '10', '20'] : ['n-01', 'n-02', 'n-03', 'n-04', 'n-05']
        return {
            rows: [
                ...ids.map((id, i) => mk(id, t2, { topic: i === 4 ? 'beta' : 'alpha' })),
                mk('99', t2, { userId: 'u-other' }),
            ],
            cursorAnchorId: ids[3]!,
            cursorAnchorDate: t2,
        }
    }
    if (h.tieLayout === 'single-group') {
        // Two older tied rows only (fewer than limit + 1) plus one partial anchor group.
        const ids = h.serial ? ['2', '10', '20'] : ['n-01', 'n-02', 'n-03']
        return {
            rows: [mk(ids[0]!, t1), mk(ids[1]!, t1), mk(ids[2]!, t2, { read: true })],
            cursorAnchorId: ids[2]!,
            cursorAnchorDate: t2,
        }
    }
    if (h.tieLayout === 'special-ids') {
        // IDs containing UTF-8 multi-byte chars and byte sequences exercising base64url + / = normalization.
        const ids = h.serial ? ['2', '10', '20', '30'] : ['u~>>??a', 'u~>>??b', 'αβγ~?>/', 'δ~??//c']
        return {
            rows: [
                mk(ids[0]!, t1),
                mk(ids[1]!, t1, { read: true }),
                mk(ids[2]!, t2, { archived: true }),
                mk(ids[3]!, t3, { topic: 'beta' }),
            ],
            cursorAnchorId: ids[3]!,
            cursorAnchorDate: t3,
        }
    }
    // multi-tier: 25 owner rows when omitLimit applies (tests default limit 20) plus serial tie pair ['2','10'].
    if (h.omitLimit) {
        const listRows: SeedListRow[] = []
        for (let i = 1; i <= 25; i++) {
            const id = h.serial ? String(i) : `id-${String(i).padStart(2, '0')}`
            const dt = new Date(Date.UTC(2026, 0, i <= 2 ? 10 : i))
            listRows.push(
                mk(id, dt, { read: i % 4 === 0, archived: i % 5 === 0, topic: i % 2 === 0 ? 'beta' : 'alpha' }),
            )
        }
        return {
            rows: [...listRows, mk(h.serial ? '99' : 'id-foreign', t3, { userId: 'u-other' })],
        }
    }
    // Explicit limit (1..3): top tier t3 has ['2', '10'] (reordered under serial!), mid tier t2 has ['5'], low tier t1 has ['1', '3'].
    const tierIds = h.serial ? ['1', '2', '3', '5', '10'] : ['id-01', 'id-02', 'id-03', 'id-05', 'id-10']
    return {
        rows: [
            mk(tierIds[1]!, t3),
            mk(tierIds[4]!, t3),
            mk(tierIds[3]!, t2, { read: true, topic: 'beta' }),
            mk(tierIds[0]!, t1),
            mk(tierIds[2]!, t1, { archived: true }),
        ],
        cursorAnchorId: tierIds[4]!,
        cursorAnchorDate: t3,
    }
}

function buildCursorInput(
    kind: Extract<QueryHistory, { op: 'list' }>['cursorKind'],
    anchorDate: Date | undefined,
    anchorId: string | undefined,
): string | undefined {
    switch (kind) {
        case 'none':
        case 'first-page':
        case 'multi-page':
            return undefined
        case 'empty-str':
            return ''
        case 'bad-chars':
            return btoa(JSON.stringify(['2026-01-01T00:00:00.000Z', 'u~?>a']))
        case 'bad-json':
            return specEncodeBase64Url('{not-json')
        case 'bad-tuple': {
            if (anchorDate && anchorId) {
                // Build valid base64url array missing id/valid date.
                return specEncodeBase64Url('["not-a-date","ok"]')
            }
            return specEncodeBase64Url('[123]')
        }
        default: {
            const neverKind: never = kind
            throw new Error(`Unexpected cursor kind: ${String(neverKind)}`)
        }
    }
}

function filterRowBySpec(
    row: SeedListRow,
    userId: string,
    read: undefined | 'all' | 'unread' | 'read',
    archived: undefined | 'all' | 'unarchived' | 'archived',
    accessScope: 'none' | 'unread-only' | 'topic-beta',
    omitAccessWhere: boolean,
): boolean {
    if (row.userId !== userId) return false
    if (read === 'unread' && row.readAt !== null) return false
    if (read === 'read' && row.readAt === null) return false
    if (archived === 'unarchived' && row.archivedAt !== null) return false
    if (archived === 'archived' && row.archivedAt === null) return false
    if (!omitAccessWhere) {
        if (accessScope === 'unread-only' && row.readAt !== null) return false
        if (accessScope === 'topic-beta' && row.topic !== 'beta') return false
    }
    return true
}

function reachQuery(h: QueryHistory): readonly QueryState[] {
    switch (h.op) {
        case 'compare':
            return [h.mode === 'utf8' ? 'utf8-compared' : 'serial-compared']
        case 'page-ids':
            return ['ids-paged']
        case 'filters':
            return ['filters-compiled']
        case 'list': {
            if (h.cursorKind === 'bad-chars' || h.cursorKind === 'bad-json' || h.cursorKind === 'bad-tuple') {
                return ['list-invalid-cursor']
            }
            const states: QueryState[] = []
            if (h.omitLimit) states.push('list-default-limit')
            if (h.cursorKind === 'multi-page') states.push('list-multi-page')
            if (h.tieLayout === 'tied-overflow' || h.tieLayout === 'multi-tier') states.push('list-tied-boundary')
            if (states.length === 0) states.push('list-tied-boundary')
            return states
        }
        default: {
            const neverOp: never = h
            throw new Error(`Unexpected query op: ${String(neverOp)}`)
        }
    }
}

function modelQuery(h: QueryHistory): readonly Entry[] {
    if (h.op === 'compare') {
        if (h.mode === 'utf8') {
            return [['cmp', { sign: Math.sign(specCompareUtf8(h.left, h.right)) }]]
        }
        return [['cmp', { sign: Math.sign(specCompareId(h.left, h.right, h.mode === 'id-serial')) }]]
    }
    if (h.op === 'page-ids') {
        const raw = ['10', '2', 'alpha', '2', '01', '-1', '9007199254740993', '9007199254740992']
        const expected = [...new Set(raw)]
            .toSorted((a, b) => specCompareId(a, b, h.serial))
            .filter((id) => h.cursor === undefined || specCompareId(id, h.cursor, h.serial) > 0)
            .slice(0, h.limit + 1)
        return [['pageIds', { ids: expected }]]
    }
    if (h.op === 'filters') {
        const before = h.hasBefore ? new Date(0) : undefined
        const filterObj = h.omitFilter
            ? undefined
            : {
                  ...(h.typeVal !== undefined ? { type: h.typeVal } : {}),
                  ...(h.readVal !== undefined ? { read: h.readVal } : {}),
                  ...(h.archivedVal !== undefined ? { archived: h.archivedVal } : {}),
                  ...(before ? { createdBefore: before } : {}),
                  ...(h.topicVal !== undefined ? { fields: { topic: h.topicVal } } : {}),
              }
        const conds = specFilterConditions(filterObj)
        const where = h.includeUser ? [{ field: 'userId', value: 'u-1' }, ...conds] : conds
        return [['filters', { where: serializeWhere(where) }]]
    }

    if (h.cursorKind === 'bad-chars' || h.cursorKind === 'bad-json' || h.cursorKind === 'bad-tuple') {
        return [
            [
                'list',
                {
                    threw: 'APIError',
                    statusCode: 400,
                    code: 'NOTIFICATION_INVALID_CURSOR',
                    message: 'Invalid notification cursor',
                },
            ],
        ]
    }
    const dataset = buildListDataset(h)
    const filtered = dataset.rows
        .filter((row) =>
            filterRowBySpec(row, 'u-owner', h.readFilter, h.archivedFilter, h.accessScope, h.omitAccessWhere),
        )
        .toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || specCompareId(b.id, a.id, h.serial))
    const limit = h.omitLimit ? 20 : h.limit
    const pages: { readonly ids: readonly string[]; readonly total: number; readonly hasMore: boolean }[] = []
    if (h.cursorKind === 'multi-page') {
        for (let offset = 0; offset === 0 || offset < filtered.length; offset += limit) {
            const slice = filtered.slice(offset, offset + limit)
            const hasMore = offset + slice.length < filtered.length
            pages.push({ ids: slice.map((r) => r.id), total: filtered.length, hasMore })
            if (!hasMore) break
        }
    } else {
        const slice = filtered.slice(0, limit)
        pages.push({
            ids: slice.map((r) => r.id),
            total: filtered.length,
            hasMore: slice.length < filtered.length,
        })
    }
    return [['list', { total: filtered.length, pages, zeroLimitQueries: 0 }]]
}

oracleProperty<QueryHistory, readonly Entry[]>({
    id: 'query/ordering-filters-and-paging',
    owns: ['packages/better-notif/src/query.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'For every UTF-8/serial ID comparison, deduplicated pageIds slice, filter/notificationWhere clause compilation, cursor decode check, and listNotifications pagination sequence, ordering obeys exact UTF-8 bytes and unsigned-integer semantics, malformed cursors throw 400 NOTIFICATION_INVALID_CURSOR, and two-stage tie-group paging reproduces total descending order without duplicates or gaps.',
        authority: 'packages/better-notif/src/query.ts and test/unit/query.test.ts + test/integration/queries.test.ts.',
        limits: 'Drives query helpers against createMemoryDb and a mock model with a topic field.',
    },
    histories: {
        arbitrary: queryArb,
        runs: 150,
        fixedSeeds: SEEDS,
        states: QUERY_STATES,
        constructed: [
            {
                name: 'utf8-astral-and-unpaired-length',
                enters: ['utf8-compared'],
                build: () => ({ op: 'compare', mode: 'utf8', left: '\uE000', right: '\u{10000}' }),
            },
            {
                name: 'utf8-replacement-length-diff',
                enters: ['utf8-compared'],
                build: () => ({ op: 'compare', mode: 'utf8', left: '\uD800', right: '\uFFFDx' }),
            },
            {
                name: 'utf8-prefix-length-diff',
                enters: ['utf8-compared'],
                build: () => ({ op: 'compare', mode: 'utf8', left: 'a', right: 'ab' }),
            },
            {
                name: 'utf8-same-byte-len-non-bmp',
                enters: ['utf8-compared'],
                build: () => ({ op: 'compare', mode: 'utf8', left: '\uE000', right: '\uF000' }),
            },
            {
                name: 'serial-bigint-ordering',
                enters: ['serial-compared'],
                build: () => ({
                    op: 'compare',
                    mode: 'id-serial',
                    left: '9007199254740993',
                    right: '01',
                }),
            },
            {
                name: 'page-ids-exact-limit-plus-one',
                enters: ['ids-paged'],
                build: () => ({ op: 'page-ids', serial: true, cursor: undefined, limit: 4 }),
            },
            {
                name: 'filter-where-omitted',
                enters: ['filters-compiled'],
                build: () => ({
                    op: 'filters',
                    includeUser: true,
                    omitFilter: true,
                    typeVal: undefined,
                    readVal: undefined,
                    archivedVal: undefined,
                    hasBefore: false,
                    topicVal: undefined,
                }),
            },
            {
                name: 'filter-all-clauses',
                enters: ['filters-compiled'],
                build: () => ({
                    op: 'filters',
                    includeUser: true,
                    omitFilter: false,
                    typeVal: '',
                    readVal: 'unread',
                    archivedVal: 'archived',
                    hasBefore: true,
                    topicVal: 'news',
                }),
            },
            {
                name: 'list-invalid-std-base64-cursor',
                enters: ['list-invalid-cursor'],
                build: () => ({
                    op: 'list',
                    serial: false,
                    omitLimit: false,
                    omitAccessWhere: true,
                    accessScope: 'none',
                    cursorKind: 'bad-chars',
                    tieLayout: 'single-group',
                    readFilter: undefined,
                    archivedFilter: undefined,
                    limit: 2,
                }),
            },
            {
                name: 'list-invalid-tuple-cursor',
                enters: ['list-invalid-cursor'],
                build: () => ({
                    op: 'list',
                    serial: false,
                    omitLimit: false,
                    omitAccessWhere: true,
                    accessScope: 'none',
                    cursorKind: 'bad-tuple',
                    tieLayout: 'single-group',
                    readFilter: undefined,
                    archivedFilter: undefined,
                    limit: 2,
                }),
            },
            {
                name: 'list-multi-page-special-base64url-ids',
                enters: ['list-multi-page'],
                build: () => ({
                    op: 'list',
                    serial: false,
                    omitLimit: false,
                    omitAccessWhere: false,
                    accessScope: 'none',
                    cursorKind: 'multi-page',
                    tieLayout: 'special-ids',
                    readFilter: undefined,
                    archivedFilter: undefined,
                    limit: 1,
                }),
            },
            {
                name: 'list-serial-tie-break-default-limit-20',
                enters: ['list-default-limit', 'list-multi-page'],
                build: () => ({
                    op: 'list',
                    serial: true,
                    omitLimit: true,
                    omitAccessWhere: true,
                    accessScope: 'none',
                    cursorKind: 'multi-page',
                    tieLayout: 'multi-tier',
                    readFilter: 'all',
                    archivedFilter: 'all',
                    limit: 2,
                }),
            },
            {
                name: 'list-tied-overflow-short-circuit',
                enters: ['list-tied-boundary', 'list-multi-page'],
                build: () => ({
                    op: 'list',
                    serial: false,
                    omitLimit: false,
                    omitAccessWhere: false,
                    accessScope: 'none',
                    cursorKind: 'multi-page',
                    tieLayout: 'tied-overflow',
                    readFilter: undefined,
                    archivedFilter: undefined,
                    limit: 2,
                }),
            },
        ],
    },
    reached: reachQuery,
    model: modelQuery,
    driver: async (h, observe) => {
        try {
            if (h.op === 'compare') {
                const raw =
                    h.mode === 'utf8'
                        ? compareUtf8(h.left, h.right)
                        : compareId(h.left, h.right, h.mode === 'id-serial')
                observe('cmp', { sign: Math.sign(raw) })
                return
            }
            if (h.op === 'page-ids') {
                const raw = ['10', '2', 'alpha', '2', '01', '-1', '9007199254740993', '9007199254740992']
                observe('pageIds', { ids: pageIds(raw, h.cursor, h.limit, h.serial) })
                return
            }
            if (h.op === 'filters') {
                const model = {
                    filterWhere: (input: unknown): Where[] => {
                        if (input && typeof input === 'object' && 'topic' in input && typeof input.topic === 'string') {
                            return [{ field: 'topic', operator: 'eq', value: input.topic }]
                        }
                        return []
                    },
                }
                const before = h.hasBefore ? new Date(0) : undefined
                const filterObj = h.omitFilter
                    ? undefined
                    : {
                          ...(h.typeVal !== undefined ? { type: h.typeVal } : {}),
                          ...(h.readVal !== undefined ? { read: h.readVal } : {}),
                          ...(h.archivedVal !== undefined ? { archived: h.archivedVal } : {}),
                          ...(before ? { createdBefore: before } : {}),
                          ...(h.topicVal !== undefined ? { fields: { topic: h.topicVal } } : {}),
                      }
                const where = h.includeUser
                    ? notificationWhere('u-1', filterObj ?? {}, model)
                    : filterConditions(filterObj, model)
                observe('filters', { where: serializeWhere(where) })
                return
            }

            const model = createNotificationModel(
                { topic: { type: 'string', required: false } },
                undefined,
                undefined,
                ['topic'],
            )
            const db = createMemoryDb({ serialIds: h.serial })
            const dataset = buildListDataset(h)
            for (const row of dataset.rows) {
                db.seedRow('notification', { ...row })
            }
            const ctx = {
                adapter: db.adapter,
                logger: createTestLogger().logger,
                options: h.serial
                    ? { advanced: { database: { generateId: 'serial' as const } } }
                    : h.limit === 1
                      ? { advanced: {} }
                      : {},
                internalAdapter: { listSessions: async () => [] },
            } as unknown as NotificationContext

            const accessWhere: Where[] =
                h.accessScope === 'unread-only'
                    ? [{ field: 'readAt', operator: 'eq', value: null }]
                    : h.accessScope === 'topic-beta'
                      ? [{ field: 'topic', operator: 'eq', value: 'beta' }]
                      : []

            const badCursor = buildCursorInput(h.cursorKind, dataset.cursorAnchorDate, dataset.cursorAnchorId)
            const runPage = async (cursor?: string) => {
                const query = {
                    ...(h.omitLimit ? {} : { limit: h.limit }),
                    ...(h.readFilter !== undefined ? { read: h.readFilter } : {}),
                    ...(h.archivedFilter !== undefined ? { archived: h.archivedFilter } : {}),
                    ...(cursor !== undefined ? { cursor } : {}),
                }
                if (h.omitAccessWhere) return listNotifications(ctx, model, 'u-owner', query)
                return listNotifications(ctx, model, 'u-owner', query, accessWhere)
            }

            try {
                if (h.cursorKind === 'multi-page') {
                    const pages: {
                        readonly ids: readonly string[]
                        readonly total: number
                        readonly hasMore: boolean
                    }[] = []
                    let cur: string | undefined
                    let total = 0
                    for (let step = 0; step < 30; step++) {
                        // oxlint-disable-next-line no-await-in-loop -- Cursor pagination is inherently sequential across pages.
                        const page = await runPage(cur)
                        total = page.total
                        pages.push({
                            ids: page.notifications.map((n) => n.id),
                            total: page.total,
                            hasMore: page.hasMore,
                        })
                        if (!page.hasMore || !page.nextCursor) break
                        cur = page.nextCursor
                    }
                    observe('list', {
                        total,
                        pages,
                        zeroLimitQueries: db.calls().filter((c) => c.op === 'findMany' && (c.limit ?? 1) <= 0).length,
                    })
                } else {
                    const page = await runPage(badCursor)
                    observe('list', {
                        total: page.total,
                        pages: [
                            {
                                ids: page.notifications.map((n) => n.id),
                                total: page.total,
                                hasMore: page.hasMore,
                            },
                        ],
                        zeroLimitQueries: db.calls().filter((c) => c.op === 'findMany' && (c.limit ?? 1) <= 0).length,
                    })
                }
            } catch (error) {
                observe('list', toOutcome(error))
            }
        } catch (error) {
            observe('crash', toOutcome(error))
        }
    },
    check: (_history, observations, expected) =>
        compareTrace('query/ordering-filters-and-paging', observations, expected),
    calibrations: [
        {
            name: 'utf8-uses-utf16-order',
            law: 'query/ordering-filters-and-paging',
            history: { constructed: 'utf8-astral-and-unpaired-length' },
            corrupt: (trace) => replaceAt(trace, 'cmp', () => ({ sign: 1 })),
        },
        {
            name: 'ignore-bad-cursor-validation',
            law: 'query/ordering-filters-and-paging',
            history: { constructed: 'list-invalid-tuple-cursor' },
            corrupt: (trace) => replaceAt(trace, 'list', () => ({ total: 0, pages: [] })),
        },
        {
            name: 'wrong-serial-tie-order',
            law: 'query/ordering-filters-and-paging',
            history: { constructed: 'list-serial-tie-break-default-limit-20' },
            corrupt: (trace) =>
                replaceAt(trace, 'list', (v) =>
                    typeof v === 'object' && v !== null ? { ...(v as Record<string, unknown>), total: 0 } : v,
                ),
        },
    ],
})

type ManagementHistory =
    | {
          readonly op: 'schema'
          readonly target: 'filter' | 'userTarget' | 'ownBatch'
          readonly valid: boolean
          readonly withExtras: boolean
      }
    | {
          readonly op: 'list-user'
          readonly userIds: 'all' | 'pair-with-dup'
          readonly withIds: boolean
          readonly withCursor: boolean
          readonly limit: 1 | 2
          readonly filterTopic: string | undefined
      }
    | {
          readonly op: 'unread-count'
          readonly userIds: 'all' | 'owner'
          readonly filterMode: 'none' | 'read-override' | 'archived-all-read-read' | 'topic'
      }
    | {
          readonly op: 'mutate'
          readonly mode: 'ids' | 'scan'
          readonly targetUsers: 'all' | 'owner'
          readonly action: 'read' | 'unread' | 'archive' | 'unarchive' | 'delete'
          readonly omitActor: boolean
          readonly actorManaged: boolean
          readonly accessPolicy: 'allow' | 'deny-non-managed'
          readonly hookBehavior: 'none' | 'ok' | 'fail-after' | 'before-throw-notif' | 'before-throw-raw'
          readonly faultMode:
              | 'none'
              | 'concurrent-delete'
              | 'adapter-throw-raw'
              | 'adapter-throw-api-other'
              | 'adapter-throw-api-empty'
              | 'adapter-throw-api-nocode'
          readonly serial: boolean
          readonly numericIds: boolean
          readonly limit: 1 | 2 | 4
          readonly cursor: undefined | 'n-2' | 'z-after-all'
      }

const managementArb: Arbitrary<ManagementHistory> = fc.oneof(
    {
        weight: 2,
        arbitrary: fc.record({
            op: fc.constant('schema' as const),
            target: fc.constantFrom<'filter' | 'userTarget' | 'ownBatch'>('filter', 'userTarget', 'ownBatch'),
            valid: fc.boolean(),
            withExtras: fc.boolean(),
        }),
    },
    {
        weight: 2,
        arbitrary: fc.record({
            op: fc.constant('list-user' as const),
            userIds: fc.constantFrom<'all' | 'pair-with-dup'>('all', 'pair-with-dup'),
            withIds: fc.boolean(),
            withCursor: fc.boolean(),
            limit: fc.constantFrom<1 | 2>(1, 2),
            filterTopic: fc.constantFrom<string | undefined>(undefined, 'news'),
        }),
    },
    {
        weight: 2,
        arbitrary: fc.record({
            op: fc.constant('unread-count' as const),
            userIds: fc.constantFrom<'all' | 'owner'>('all', 'owner'),
            filterMode: fc.constantFrom<'none' | 'read-override' | 'archived-all-read-read' | 'topic'>(
                'none',
                'read-override',
                'archived-all-read-read',
                'topic',
            ),
        }),
    },
    {
        weight: 6,
        arbitrary: fc.record({
            op: fc.constant('mutate' as const),
            mode: fc.constantFrom<'ids' | 'scan'>('ids', 'scan'),
            targetUsers: fc.constantFrom<'all' | 'owner'>('all', 'owner'),
            action: fc.constantFrom<'read' | 'unread' | 'archive' | 'unarchive' | 'delete'>(
                'read',
                'unread',
                'archive',
                'unarchive',
                'delete',
            ),
            omitActor: fc.boolean(),
            actorManaged: fc.boolean(),
            accessPolicy: fc.constantFrom<'allow' | 'deny-non-managed'>('allow', 'deny-non-managed'),
            hookBehavior: fc.constantFrom<'none' | 'ok' | 'fail-after' | 'before-throw-notif' | 'before-throw-raw'>(
                'none',
                'ok',
                'fail-after',
                'before-throw-notif',
                'before-throw-raw',
            ),
            faultMode: fc.constantFrom<
                | 'none'
                | 'concurrent-delete'
                | 'adapter-throw-raw'
                | 'adapter-throw-api-other'
                | 'adapter-throw-api-empty'
                | 'adapter-throw-api-nocode'
            >(
                'none',
                'concurrent-delete',
                'adapter-throw-raw',
                'adapter-throw-api-other',
                'adapter-throw-api-empty',
                'adapter-throw-api-nocode',
            ),
            serial: fc.boolean(),
            numericIds: fc.boolean(),
            limit: fc.constantFrom<1 | 2 | 4>(1, 2, 4),
            cursor: fc.constantFrom<undefined | 'n-2' | 'z-after-all'>(undefined, 'n-2', 'z-after-all'),
        }),
    },
)

const MANAGEMENT_STATES = [
    'schema-accepted',
    'schema-rejected',
    'listed-user-page',
    'counted-unread',
    'mutated-updated-and-unchanged',
    'mutated-deleted',
    'mutated-not-found',
    'mutated-empty-page-skip',
    'mutated-item-failed',
] as const
type ManagementState = (typeof MANAGEMENT_STATES)[number]

interface MgmtRow {
    readonly id: string
    readonly userId: string
    readonly read: boolean
    readonly archived: boolean
    readonly topic: string
}

const MGMT_BASE_ROWS: readonly MgmtRow[] = [
    { id: 'n-1', userId: 'u-1', read: false, archived: false, topic: 'news' },
    { id: 'n-2', userId: 'u-1', read: true, archived: false, topic: 'news' },
    { id: 'n-3', userId: 'u-2', read: false, archived: true, topic: 'alerts' },
    { id: 'n-4', userId: 'u-2', read: true, archived: false, topic: 'news' },
]

function removeMatchingRow(where: Where[], rows: Record<string, unknown>[]) {
    const idClause = where.find((c) => c.field === 'id')
    if (!idClause) return
    for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i]!.id === idClause.value) rows.splice(i, 1)
    }
}

function summarizeMutation(item: NotificationMutation) {
    if (item.status === 'not_found') return { id: item.id, status: item.status }
    if (item.status === 'failed') {
        return { id: item.id, status: item.status, code: item.error.code, message: item.error.message }
    }
    if (item.status === 'deleted') return { id: item.id, status: item.status, hooksStatus: item.hooks.status }
    return {
        id: item.id,
        status: item.status,
        hasNotif: Boolean(item.notification),
        read: item.notification.readAt !== null,
        archived: item.notification.archivedAt !== null,
        hooksStatus: item.hooks.status,
    }
}

function isMgmtFault(faultMode: Extract<ManagementHistory, { op: 'mutate' }>['faultMode']): boolean {
    return (
        faultMode === 'adapter-throw-raw' ||
        faultMode === 'adapter-throw-api-other' ||
        faultMode === 'adapter-throw-api-empty' ||
        faultMode === 'adapter-throw-api-nocode'
    )
}

function reachManagement(h: ManagementHistory): readonly ManagementState[] {
    if (h.op === 'schema') {
        return [h.valid && !h.withExtras ? 'schema-accepted' : 'schema-rejected']
    }
    if (h.op === 'list-user') return ['listed-user-page']
    if (h.op === 'unread-count') return ['counted-unread']

    const states = new Set<ManagementState>()
    const willFail =
        isMgmtFault(h.faultMode) || (!h.omitActor && !h.actorManaged && h.accessPolicy === 'deny-non-managed')
    const explicitIds = h.numericIds ? ['10', '2', 'n-1', 'n-missing'] : ['n-1', 'n-2', 'n-3', 'n-missing']
    const scopedRows = MGMT_BASE_ROWS.filter((r) => h.targetUsers === 'all' || r.userId === 'u-1')
    const candidates =
        h.mode === 'ids'
            ? [...new Set(explicitIds)]
                  .toSorted((a, b) => specCompareId(a, b, h.serial))
                  .filter((id) => h.cursor === undefined || specCompareId(id, h.cursor, h.serial) > 0)
            : scopedRows
                  .map((r) => r.id)
                  .filter((id) => h.cursor === undefined || id > h.cursor)
                  .toSorted()
    const targetIds = candidates.slice(0, h.limit)
    if (h.mode === 'ids' && targetIds.length === 0) {
        states.add('mutated-empty-page-skip')
        return [...states]
    }
    for (const id of targetIds) {
        const row = scopedRows.find((r) => r.id === id)
        if (!row) {
            states.add('mutated-not-found')
            continue
        }
        if (willFail) {
            states.add('mutated-item-failed')
            continue
        }
        if (h.faultMode === 'concurrent-delete') {
            if (h.action === 'delete') {
                states.add('mutated-not-found')
                continue
            }
            const currently = h.action === 'read' || h.action === 'unread' ? row.read : row.archived
            const want = h.action === 'read' || h.action === 'archive'
            if (currently === want) states.add('mutated-updated-and-unchanged')
            else states.add('mutated-not-found')
            continue
        }
        if (h.hookBehavior === 'before-throw-notif' || h.hookBehavior === 'before-throw-raw') {
            if (h.action === 'delete') {
                states.add('mutated-item-failed')
                continue
            }
            const currently = h.action === 'read' || h.action === 'unread' ? row.read : row.archived
            const want = h.action === 'read' || h.action === 'archive'
            if (currently === want) states.add('mutated-updated-and-unchanged')
            else states.add('mutated-item-failed')
            continue
        }
        states.add(h.action === 'delete' ? 'mutated-deleted' : 'mutated-updated-and-unchanged')
    }
    if (states.size === 0) states.add('mutated-not-found')
    return [...states]
}

function modelManagement(h: ManagementHistory): readonly Entry[] {
    if (h.op === 'schema') {
        const ok = h.valid && !h.withExtras
        if (h.target === 'filter') {
            return [['schema', { ok, typeOk: ok, readOk: ok, archivedOk: ok }]]
        }
        return [['schema', ok ? { ok: true, limit: 100 } : { ok: false }]]
    }
    if (h.op === 'list-user') {
        const allowedUsers = h.userIds === 'all' ? null : new Set(['u-1', 'u-2'])
        const allowedIds = h.withIds ? new Set(['n-1', 'n-2', 'n-4']) : null
        const matching = MGMT_BASE_ROWS.filter(
            (r) =>
                (!allowedUsers || allowedUsers.has(r.userId)) &&
                (!allowedIds || allowedIds.has(r.id)) &&
                (!h.withCursor || r.id > 'n-1') &&
                (!h.filterTopic || r.topic === h.filterTopic),
        ).toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        const slice = matching.slice(0, h.limit)
        const hasMore = matching.length > h.limit
        return [
            [
                'listUser',
                {
                    ids: slice.map((r) => r.id),
                    hasMore,
                    nextCursor: hasMore ? slice.at(-1)!.id : null,
                    findManyLimit: h.limit + 1,
                },
            ],
        ]
    }
    if (h.op === 'unread-count') {
        const matching = MGMT_BASE_ROWS.filter((r) => {
            if (h.userIds === 'owner' && r.userId !== 'u-1') return false
            // unreadCount always enforces read === false (unread).
            if (r.read) return false
            // default archived === 'unarchived', unless caller explicitly overrides filter.archived ('all').
            if (h.filterMode !== 'archived-all-read-read' && r.archived) return false
            if (h.filterMode === 'topic' && r.topic !== 'news') return false
            return true
        })
        return [['unreadCount', { count: matching.length }]]
    }

    const explicitIds = h.numericIds ? ['10', '2', 'n-1', 'n-missing'] : ['n-1', 'n-2', 'n-3', 'n-missing']
    const scopedRows = MGMT_BASE_ROWS.filter((r) => h.targetUsers === 'all' || r.userId === 'u-1')
    const candidates =
        h.mode === 'ids'
            ? [...new Set(explicitIds)]
                  .toSorted((a, b) => specCompareId(a, b, h.serial))
                  .filter((id) => h.cursor === undefined || specCompareId(id, h.cursor, h.serial) > 0)
            : scopedRows
                  .map((r) => r.id)
                  .toSorted()
                  .filter((id) => h.cursor === undefined || id > h.cursor)
    const targetIds = candidates.slice(0, h.limit)
    const managed = h.omitActor || h.actorManaged
    const denied = !managed && h.accessPolicy === 'deny-non-managed'
    const results: ReturnType<typeof summarizeMutation>[] = []
    const loggedIds: string[] = []
    const skippedFindMany = h.mode === 'ids' && targetIds.length === 0
    let hookSeenSessionNull = false

    for (const id of targetIds) {
        const row = scopedRows.find((r) => r.id === id)
        if (!row) {
            results.push({ id, status: 'not_found' })
            continue
        }
        if (denied) {
            results.push({
                id,
                status: 'failed',
                code: 'NOTIFICATION_ACCESS_DENIED',
                message: 'Notification operation denied',
            })
            continue
        }
        if (h.action !== 'delete') {
            const currently = h.action === 'read' || h.action === 'unread' ? row.read : row.archived
            const want = h.action === 'read' || h.action === 'archive'
            if (currently === want) {
                results.push({
                    id,
                    status: 'unchanged',
                    hasNotif: true,
                    read: row.read,
                    archived: row.archived,
                    hooksStatus: 'skipped',
                })
                continue
            }
        }
        if (h.hookBehavior === 'ok' || h.hookBehavior === 'fail-after') {
            hookSeenSessionNull = true
        }
        if (h.hookBehavior === 'before-throw-notif') {
            results.push({ id, status: 'failed', code: 'NOTIFICATION_CUSTOM_BEFORE', message: 'Before blocked' })
            continue
        }
        if (h.hookBehavior === 'before-throw-raw') {
            // lifecycle.before normalizes raw throws into NOTIFICATION_HOOK_FAILED.
            results.push({
                id,
                status: 'failed',
                code: 'NOTIFICATION_HOOK_FAILED',
                message: 'Notification before hook failed',
            })
            continue
        }
        if (isMgmtFault(h.faultMode)) {
            loggedIds.push(id)
            results.push({
                id,
                status: 'failed',
                code: 'NOTIFICATION_MUTATION_FAILED',
                message: 'Notification operation failed; retry this ID',
            })
            continue
        }
        if (h.faultMode === 'concurrent-delete') {
            results.push({ id, status: 'not_found' })
            continue
        }
        const hooksStatus =
            h.hookBehavior === 'none' ? 'skipped' : h.hookBehavior === 'fail-after' ? 'failed' : 'completed'
        if (h.action === 'delete') {
            results.push({ id, status: 'deleted', hooksStatus })
            continue
        }
        results.push({
            id,
            status: 'updated',
            hasNotif: true,
            read: h.action === 'read' ? true : h.action === 'unread' ? false : row.read,
            archived: h.action === 'archive' ? true : h.action === 'unarchive' ? false : row.archived,
            hooksStatus,
        })
    }
    const hasMore = candidates.length > h.limit
    return [
        [
            'mutate',
            {
                skippedFindMany,
                findManyLimit: h.mode === 'scan' ? h.limit + 1 : null,
                hookSeenSessionNull,
                results,
                hasMore,
                nextCursor: hasMore ? candidates[h.limit - 1]! : null,
                loggedIds,
            },
        ],
    ]
}

oracleProperty<ManagementHistory, readonly Entry[]>({
    id: 'management/schemas-list-count-and-batch',
    owns: ['packages/better-notif/src/management.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'For every management Zod schema probe, listUserNotifications call, unreadCount query, and mutateNotifications batch operation, strict schemas validate bounds/defaults, listUserNotifications deduplicates userIds and pages monotonically, unreadCount overrides filter.read with unread while preserving filter.archived overrides, empty id pages skip findMany, omitted actors bypass access checks via managed default, no-op mutations skip hooks, concurrent deletions normalize to not_found, NOTIFICATION_* APIErrors surface without logging, and unexpected item errors log and normalize to NOTIFICATION_MUTATION_FAILED.',
        authority: 'packages/better-notif/src/management.ts and test/integration/management.test.ts.',
        limits: 'Drives management helpers against createMemoryDb with optional concurrent-delete and fault injection hooks.',
    },
    histories: {
        arbitrary: managementArb,
        runs: 150,
        fixedSeeds: SEEDS,
        states: MANAGEMENT_STATES,
        constructed: [
            {
                name: 'schema-strict-and-defaults',
                enters: ['schema-accepted'],
                build: () => ({ op: 'schema', target: 'filter', valid: true, withExtras: false }),
            },
            {
                name: 'schema-filter-invalid-fields',
                enters: ['schema-rejected'],
                build: () => ({ op: 'schema', target: 'filter', valid: false, withExtras: false }),
            },
            {
                name: 'schema-extra-key-rejected',
                enters: ['schema-rejected'],
                build: () => ({ op: 'schema', target: 'ownBatch', valid: true, withExtras: true }),
            },
            {
                name: 'list-user-dedup-and-cursor',
                enters: ['listed-user-page'],
                build: () => ({
                    op: 'list-user',
                    userIds: 'pair-with-dup',
                    withIds: true,
                    withCursor: true,
                    limit: 1,
                    filterTopic: 'news',
                }),
            },
            {
                name: 'unread-count-read-overridden-archived-overridable',
                enters: ['counted-unread'],
                build: () => ({
                    op: 'unread-count',
                    userIds: 'all',
                    filterMode: 'archived-all-read-read',
                }),
            },
            {
                name: 'mutate-empty-page-skips-db',
                enters: ['mutated-empty-page-skip'],
                build: () => ({
                    op: 'mutate',
                    mode: 'ids',
                    targetUsers: 'all',
                    action: 'read',
                    omitActor: true,
                    actorManaged: true,
                    accessPolicy: 'allow',
                    hookBehavior: 'ok',
                    faultMode: 'none',
                    serial: false,
                    numericIds: false,
                    limit: 2,
                    cursor: 'z-after-all',
                }),
            },
            {
                name: 'mutate-ids-scoped-to-owner-preserves-foreign',
                enters: ['mutated-updated-and-unchanged', 'mutated-not-found'],
                build: () => ({
                    op: 'mutate',
                    mode: 'ids',
                    targetUsers: 'owner',
                    action: 'read',
                    omitActor: true,
                    actorManaged: true,
                    accessPolicy: 'allow',
                    hookBehavior: 'ok',
                    faultMode: 'none',
                    serial: false,
                    numericIds: false,
                    limit: 4,
                    cursor: undefined,
                }),
            },
            {
                name: 'mutate-concurrent-delete-read-and-delete',
                enters: ['mutated-updated-and-unchanged', 'mutated-not-found'],
                build: () => ({
                    op: 'mutate',
                    mode: 'ids',
                    targetUsers: 'all',
                    action: 'read',
                    omitActor: true,
                    actorManaged: true,
                    accessPolicy: 'allow',
                    hookBehavior: 'none',
                    faultMode: 'concurrent-delete',
                    serial: false,
                    numericIds: false,
                    limit: 4,
                    cursor: undefined,
                }),
            },
            {
                name: 'mutate-concurrent-delete-op',
                enters: ['mutated-not-found'],
                build: () => ({
                    op: 'mutate',
                    mode: 'ids',
                    targetUsers: 'all',
                    action: 'delete',
                    omitActor: true,
                    actorManaged: true,
                    accessPolicy: 'allow',
                    hookBehavior: 'none',
                    faultMode: 'concurrent-delete',
                    serial: false,
                    numericIds: false,
                    limit: 4,
                    cursor: undefined,
                }),
            },
            {
                name: 'mutate-adapter-non-notif-api-error-logs',
                enters: ['mutated-item-failed'],
                build: () => ({
                    op: 'mutate',
                    mode: 'scan',
                    targetUsers: 'all',
                    action: 'archive',
                    omitActor: true,
                    actorManaged: true,
                    accessPolicy: 'allow',
                    hookBehavior: 'none',
                    faultMode: 'adapter-throw-api-other',
                    serial: false,
                    numericIds: false,
                    limit: 2,
                    cursor: undefined,
                }),
            },
            {
                name: 'mutate-adapter-api-empty-body-logs',
                enters: ['mutated-item-failed'],
                build: () => ({
                    op: 'mutate',
                    mode: 'ids',
                    targetUsers: 'owner',
                    action: 'read',
                    omitActor: true,
                    actorManaged: true,
                    accessPolicy: 'allow',
                    hookBehavior: 'none',
                    faultMode: 'adapter-throw-api-empty',
                    serial: false,
                    numericIds: false,
                    limit: 1,
                    cursor: undefined,
                }),
            },
            {
                name: 'mutate-adapter-api-nocode-logs',
                enters: ['mutated-item-failed'],
                build: () => ({
                    op: 'mutate',
                    mode: 'ids',
                    targetUsers: 'owner',
                    action: 'read',
                    omitActor: true,
                    actorManaged: true,
                    accessPolicy: 'allow',
                    hookBehavior: 'none',
                    faultMode: 'adapter-throw-api-nocode',
                    serial: false,
                    numericIds: false,
                    limit: 1,
                    cursor: undefined,
                }),
            },
            {
                name: 'mutate-omitted-actor-managed-bypasses-access',
                enters: ['mutated-deleted'],
                build: () => ({
                    op: 'mutate',
                    mode: 'ids',
                    targetUsers: 'all',
                    action: 'delete',
                    omitActor: true,
                    actorManaged: false,
                    accessPolicy: 'deny-non-managed',
                    hookBehavior: 'ok',
                    faultMode: 'none',
                    serial: false,
                    numericIds: false,
                    limit: 1,
                    cursor: undefined,
                }),
            },
            {
                name: 'mutate-serial-numeric-ids',
                enters: ['mutated-not-found'],
                build: () => ({
                    op: 'mutate',
                    mode: 'ids',
                    targetUsers: 'all',
                    action: 'read',
                    omitActor: true,
                    actorManaged: true,
                    accessPolicy: 'allow',
                    hookBehavior: 'none',
                    faultMode: 'none',
                    serial: true,
                    numericIds: true,
                    limit: 2,
                    cursor: undefined,
                }),
            },
            {
                name: 'mutate-string-numeric-ids',
                enters: ['mutated-not-found'],
                build: () => ({
                    op: 'mutate',
                    mode: 'ids',
                    targetUsers: 'all',
                    action: 'read',
                    omitActor: true,
                    actorManaged: true,
                    accessPolicy: 'allow',
                    hookBehavior: 'none',
                    faultMode: 'none',
                    serial: false,
                    numericIds: true,
                    limit: 2,
                    cursor: undefined,
                }),
            },
        ],
    },
    reached: reachManagement,
    model: modelManagement,
    driver: async (h, observe) => {
        try {
            if (h.op === 'schema') {
                const extra = h.withExtras ? { unexpected: true } : {}
                if (h.target === 'filter') {
                    const typeRes = notificationFilterSchema.safeParse({
                        type: h.valid ? 'alert' : '',
                        createdBefore: '2026-01-01T00:00:00.000Z',
                        ...extra,
                    })
                    const readRes = notificationFilterSchema.safeParse({
                        read: h.valid ? 'unread' : 'invalid-read',
                        ...extra,
                    })
                    const archivedRes = notificationFilterSchema.safeParse({
                        archived: h.valid ? 'archived' : 'invalid-archived',
                        ...extra,
                    })
                    observe('schema', {
                        ok: typeRes.success && typeRes.data.createdBefore instanceof Date,
                        typeOk: typeRes.success,
                        readOk: readRes.success,
                        archivedOk: archivedRes.success,
                    })
                    return
                }
                if (h.target === 'userTarget') {
                    const res = userTargetSchema.safeParse({
                        userIds: h.valid ? ['u-1'] : [],
                        ...extra,
                    })
                    observe('schema', res.success ? { ok: true, limit: res.data.limit } : { ok: false })
                    return
                }
                const res = ownBatchSchema.safeParse({
                    ids: h.valid ? ['n-1'] : [],
                    ...extra,
                })
                observe('schema', res.success ? { ok: true, limit: res.data.limit } : { ok: false })
                return
            }

            const model = createNotificationModel(
                { topic: { type: 'string', required: false } },
                undefined,
                undefined,
                ['topic'],
            )
            const t1 = new Date('2026-01-01T00:00:00.000Z')
            const seedAll = (db: ReturnType<typeof createMemoryDb>) => {
                // Seed out-of-order IDs so omitting sortBy causes observable ordering differences.
                const seedOrder = [MGMT_BASE_ROWS[3]!, MGMT_BASE_ROWS[0]!, MGMT_BASE_ROWS[2]!, MGMT_BASE_ROWS[1]!]
                for (const r of seedOrder) {
                    db.seedRow('notification', {
                        id: r.id,
                        userId: r.userId,
                        type: 'alert',
                        createdAt: t1,
                        readAt: r.read ? t1 : null,
                        archivedAt: r.archived ? t1 : null,
                        topic: r.topic,
                        idempotencyKey: `ik-${r.id}`,
                        contentHash: `ch-${r.id}`,
                    } satisfies StoredNotification & { topic: string })
                }
            }

            if (h.op === 'list-user') {
                const db = createMemoryDb()
                seedAll(db)
                const ctx = {
                    adapter: db.adapter,
                    logger: createTestLogger().logger,
                    options: {},
                    internalAdapter: { listSessions: async () => [] },
                } as unknown as NotificationContext
                const parsed = userTargetSchema.parse({
                    userIds: h.userIds === 'all' ? 'all' : ['u-1', 'u-1', 'u-2'],
                    ...(h.withIds ? { ids: ['n-1', 'n-2', 'n-4'] } : {}),
                    ...(h.withCursor ? { cursor: 'n-1' } : {}),
                    limit: h.limit,
                    ...(h.filterTopic ? { filter: { fields: { topic: h.filterTopic } } } : {}),
                })
                const page = await listUserNotifications(ctx, model, parsed)
                const findManyCall = db.calls().find((c) => c.op === 'findMany')
                observe('listUser', {
                    ids: page.notifications.map((n) => n.id),
                    hasMore: page.hasMore,
                    nextCursor: page.nextCursor,
                    findManyLimit: findManyCall?.limit ?? null,
                })
                return
            }

            if (h.op === 'unread-count') {
                const db = createMemoryDb()
                seedAll(db)
                const ctx = {
                    adapter: db.adapter,
                    logger: createTestLogger().logger,
                    options: {},
                    internalAdapter: { listSessions: async () => [] },
                } as unknown as NotificationContext
                const filter =
                    h.filterMode === 'none'
                        ? undefined
                        : h.filterMode === 'read-override'
                          ? { read: 'read' as const }
                          : h.filterMode === 'archived-all-read-read'
                            ? { read: 'read' as const, archived: 'all' as const }
                            : { fields: { topic: 'news' } }
                const res = await unreadCount(ctx, model, {
                    userIds: h.userIds === 'all' ? 'all' : ['u-1'],
                    ...(filter ? { filter } : {}),
                })
                observe('unreadCount', { count: res.count })
                return
            }

            const { logger, errors } = createTestLogger()
            const failMutation =
                h.faultMode === 'adapter-throw-raw'
                    ? () => new Error('raw-update-fail')
                    : h.faultMode === 'adapter-throw-api-other'
                      ? () => new APIError('TOO_MANY_REQUESTS', { code: 'RATE_LIMITED', message: 'Slow' })
                      : h.faultMode === 'adapter-throw-api-empty'
                        ? () => new APIError('BAD_REQUEST')
                        : h.faultMode === 'adapter-throw-api-nocode'
                          ? () => new APIError('BAD_REQUEST', { message: 'missing code' })
                          : undefined
            const db = createMemoryDb({
                serialIds: h.serial,
                ...(h.faultMode === 'concurrent-delete'
                    ? {
                          onBeforeUpdateMany: (_m, where, rows) => removeMatchingRow(where, rows),
                          onBeforeDeleteMany: (_m, where, rows) => removeMatchingRow(where, rows),
                      }
                    : {}),
                ...(failMutation
                    ? {
                          failOnUpdateMany: failMutation,
                          failOnDeleteMany: failMutation,
                      }
                    : {}),
            })
            seedAll(db)
            const ctx = {
                adapter: db.adapter,
                logger,
                options: h.serial
                    ? { advanced: { database: { generateId: 'serial' as const } } }
                    : h.limit === 1
                      ? { advanced: {} }
                      : {},
                internalAdapter: { listSessions: async () => [] },
            } as unknown as NotificationContext

            let hookSeenSessionNull = false
            const beforeHook =
                h.hookBehavior === 'before-throw-notif'
                    ? () => {
                          throw new APIError('BAD_REQUEST', {
                              code: 'NOTIFICATION_CUSTOM_BEFORE',
                              message: 'Before blocked',
                          })
                      }
                    : h.hookBehavior === 'before-throw-raw'
                      ? () => {
                            throw new Error('raw-before-boom')
                        }
                      : h.hookBehavior === 'ok' || h.hookBehavior === 'fail-after'
                        ? (ev: { session: unknown; headers: Headers }) => {
                              if (ev.session === null && ev.headers instanceof Headers) hookSeenSessionNull = true
                          }
                        : undefined
            const afterHook =
                h.hookBehavior === 'fail-after'
                    ? () => {
                          throw new Error('after-fail')
                      }
                    : h.hookBehavior === 'ok'
                      ? () => {}
                      : undefined
            const policy = h.accessPolicy === 'deny-non-managed' ? () => false : undefined
            const hookPair =
                beforeHook || afterHook
                    ? {
                          ...(beforeHook ? { before: beforeHook } : {}),
                          ...(afterHook ? { after: afterHook } : {}),
                      }
                    : undefined
            const options: NotificationOptions = {
                ...(policy ? { access: { setRead: policy, setArchived: policy, delete: policy } } : {}),
                ...(hookPair
                    ? {
                          hooks: {
                              setRead: hookPair,
                              setArchived: hookPair,
                              delete: hookPair,
                          },
                      }
                    : {}),
            }

            const explicitIds = h.numericIds ? ['10', '2', 'n-1', 'n-missing'] : ['n-1', 'n-2', 'n-3', 'n-missing']
            const target = {
                userIds: h.targetUsers === 'all' ? ('all' as const) : ['u-1'],
                ...(h.mode === 'ids' ? { ids: explicitIds } : {}),
                ...(h.cursor ? { cursor: h.cursor } : {}),
                limit: h.limit,
            }
            const opSpec: { field: 'readAt' | 'archivedAt'; value: boolean } | { field: 'delete' } =
                h.action === 'delete'
                    ? { field: 'delete' }
                    : h.action === 'read'
                      ? { field: 'readAt', value: true }
                      : h.action === 'unread'
                        ? { field: 'readAt', value: false }
                        : h.action === 'archive'
                          ? { field: 'archivedAt', value: true }
                          : { field: 'archivedAt', value: false }

            db.clearCalls()
            let res: NotificationBatchResult
            if (h.omitActor) {
                res = await mutateNotifications(ctx, options, model, target, opSpec)
            } else {
                const actor: NotificationActor = {
                    session: null,
                    headers: new Headers(),
                    managed: h.actorManaged,
                }
                res = await mutateNotifications(ctx, options, model, target, opSpec, actor)
            }

            const findManyCalls = db.calls().filter((c) => c.op === 'findMany')
            observe('mutate', {
                skippedFindMany: h.mode === 'ids' && findManyCalls.length === 0,
                findManyLimit: h.mode === 'scan' ? (findManyCalls[0]?.limit ?? null) : null,
                hookSeenSessionNull,
                results: res.results.map(summarizeMutation),
                hasMore: res.hasMore,
                nextCursor: res.nextCursor,
                loggedIds: errors
                    .filter((e) => e.message === 'Notification batch item failed')
                    .map((e) => (e.args[0] as { id: string }).id),
            })
        } catch (error) {
            observe('crash', toOutcome(error))
        }
    },
    check: (_history, observations, expected) =>
        compareTrace('management/schemas-list-count-and-batch', observations, expected),
    calibrations: [
        {
            name: 'unread-count-respects-filter-read',
            law: 'management/schemas-list-count-and-batch',
            history: { constructed: 'unread-count-read-overridden-archived-overridable' },
            corrupt: (trace) => replaceAt(trace, 'unreadCount', () => ({ count: 99 })),
        },
        {
            name: 'concurrent-delete-reported-as-failed',
            law: 'management/schemas-list-count-and-batch',
            history: { constructed: 'mutate-concurrent-delete-op' },
            corrupt: (trace) =>
                replaceAt(trace, 'mutate', (v) =>
                    typeof v === 'object' && v !== null
                        ? { ...(v as Record<string, unknown>), results: [{ id: 'n-1', status: 'failed' }] }
                        : v,
                ),
        },
        {
            name: 'unexpected-error-swallowed-without-log',
            law: 'management/schemas-list-count-and-batch',
            history: { constructed: 'mutate-adapter-non-notif-api-error-logs' },
            corrupt: (trace) =>
                replaceAt(trace, 'mutate', (v) =>
                    typeof v === 'object' && v !== null ? { ...(v as Record<string, unknown>), loggedIds: [] } : v,
                ),
        },
    ],
})
