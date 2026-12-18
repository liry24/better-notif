/*
This oracle owns the Better Auth plugin entry, route wiring, Zod input/query schemas, session/server actor extraction,
`withList` access/lifecycle wrapper, `options.schema` table forwarding, and public runtime re-exports
(`packages/better-notif/src/index.ts`).

```ts
const plugin = notification(options)
await app.auth.api.sendNotification({ body, headers })
await app.request('/notification/list?archived=all', owner.headers)
```

Suppose a caller invokes `serverOnly` endpoints (`sendNotification`, `listUserNotifications`,
`getUserUnreadNotificationCount`, `setUserNotificationsRead/Archived`, `deleteUserNotifications`) or the 8 recipient
HTTP endpoints (`/notification/list`, `/notification/unread-count`, `/notification/set-read`, `/notification/set-archived`,
`/notification/delete`, `/notification/set-read-many`, `/notification/set-archived-many`, `/notification/delete-many`):
`index.ts` must keep all `serverOnly` endpoints unreachable over HTTP (404), enforce `sessionMiddleware` (401) and
`noStore: true` (`Cache-Control: no-store`) on every recipient route, reject unknown/invalid fields with strict schemas
(400), bind recipient reads/writes strictly to `session.user.id`, forward `sessionActor`/`serverActor` headers and
`options.schema`, apply declarative `withList` scopes/hooks on both list and unread-count while pinning
`unread-count` to `read: 'unread'`, and expose identical re-exports and default options.

Two independent laws guard these contracts:
1. `plugin/server-only-and-metadata`: For every `notification()` default check, public re-export check, HTTP probe of
   `serverOnly` routes, and `auth.api.*` invocation across `sendNotification`, `listUserNotifications`,
   `getUserUnreadNotificationCount`, `setUserNotificationsRead`, `setUserNotificationsArchived`, and
   `deleteUserNotifications`, `index.ts` enforces strict schemas, blocks HTTP access with 404, forwards `serverActor`
   headers with `session: null`, forwards `options.schema`/`fields`/`types`, and executes exact management operations.
2. `plugin/http-recipient-endpoints`: For every HTTP request across `minimal`, `hooks-empty`, and full `configured`
   plugins over all 8 recipient routes (`list`, `unread-count`, single/batch `set-read`, `set-archived`, `delete`),
   `index.ts` rejects unauthenticated callers (401), enforces strict query/body validation (400), scopes reads and writes
   to the authenticated user, applies `withList` access (`allow`/`scope`/`403`) and `list` hooks, forces `read: 'unread'`
   on `unread-count`, forwards `sessionActor`, sets `no-store`, and emits wire date headers when dates are present.

All models compute expected outcomes independently from history parameters without calling production logic under test.

Limits: Reuses lazy-initialized real Better Auth + SQLite apps (`:memory:`) reset between histories and closed in `afterAll`.
*/
import { oracleProperty } from '@tanstack/oracles'
import { APIError } from 'better-auth/api'
import { afterAll } from 'vitest'
import * as z from 'zod'

import {
    allowAllScope,
    drainSendNotification,
    isCurrentNotification,
    iterateSendNotification,
    matchNotification,
    notification,
    notificationDateHeader,
    scopeIn,
    type NotificationOptions,
} from '../../packages/better-notif/src/index'
import { setup } from '../utils'
import { compareTrace, fc, replaceAt, SEEDS, toOutcome, type Arbitrary, type Entry } from './support'

type ListScopeMode = 'all' | 'only-ops' | 'deny'
type HttpHookMode = 'none' | 'ok' | 'fail-before' | 'fail-after'

interface RecordedEvent {
    readonly op: string
    readonly operation: string
    readonly userId: string
    readonly hasSession: boolean
    readonly sessionUserId: string | null
    readonly headerVal: string | null
}

interface PluginCtrl {
    listScopeMode: ListScopeMode
    hookMode: HttpHookMode
    recorded: RecordedEvent[]
    hookErrors: { readonly operation: string; readonly hook: string; readonly userId: string }[]
}

const ctrl: PluginCtrl = {
    listScopeMode: 'all',
    hookMode: 'none',
    recorded: [],
    hookErrors: [],
}

function expectedOpFor(key: string): string {
    return key.startsWith('list.')
        ? 'list'
        : key.startsWith('setRead.')
          ? 'setRead'
          : key.startsWith('setArchived.')
            ? 'setArchived'
            : 'delete'
}

function hasEncodedDates(res: Response): boolean {
    const raw = res.headers.get(notificationDateHeader)
    if (!raw) return false
    try {
        const parsed = JSON.parse(raw) as { paths?: unknown[] }
        return Array.isArray(parsed.paths) && parsed.paths.length > 0
    } catch {
        return false
    }
}

function resetCtrl(listScopeMode: ListScopeMode = 'all', hookMode: HttpHookMode = 'none') {
    ctrl.listScopeMode = listScopeMode
    ctrl.hookMode = hookMode
    ctrl.recorded = []
    ctrl.hookErrors = []
}

function recordActor(
    op: string,
    ev: { operation?: string; userId: string; session: { user: { id: string } } | null; headers: Headers },
) {
    ctrl.recorded.push({
        op,
        operation: ev.operation ?? '',
        userId: ev.userId,
        hasSession: ev.session !== null,
        sessionUserId: ev.session?.user.id ?? null,
        headerVal: ev.headers instanceof Headers ? ev.headers.get('x-test-hdr') : null,
    })
}

async function createConfiguredFixture() {
    const app = await setup({
        fields: {
            topic: { type: 'string', required: false },
            slug: { type: 'string', required: false, validator: { input: z.string().trim().toLowerCase() } },
        },
        types: {
            event: { fields: {} },
            announcement: { fields: { level: { type: 'string' } } },
        },
        schema: { modelName: 'notif_msg' },
        list: { filters: ['topic'] },
        access: {
            list: (ev) => {
                recordActor('list.access', ev)
                if (ctrl.listScopeMode === 'deny') return false
                if (ctrl.listScopeMode === 'only-ops') return { where: [{ field: 'topic', value: 'ops' }] }
                return allowAllScope
            },
            setRead: (ev) => {
                recordActor('setRead.access', ev)
                return true
            },
            setArchived: (ev) => {
                recordActor('setArchived.access', ev)
                return true
            },
            delete: (ev) => {
                recordActor('delete.access', ev)
                return true
            },
        },
        hooks: {
            list: {
                before: (ev) => {
                    recordActor('list.before', ev)
                    if (ctrl.hookMode === 'fail-before') throw new Error('list-before-boom')
                },
                after: (ev) => {
                    recordActor('list.after', ev)
                    if (ctrl.hookMode === 'fail-after') throw new Error('list-after-boom')
                },
            },
            create: {
                after: (ev) => {
                    recordActor('create.after', ev)
                },
            },
        },
        onHookError: (errEv) => {
            ctrl.hookErrors.push({
                operation: errEv.operation,
                hook: errEv.hook,
                userId: errEv.userId,
            })
        },
    })
    const owner = await app.user('plugin-owner')
    const foreign = await app.user('plugin-foreign')
    return { app, owner, foreign }
}

async function createSimpleFixture(opts: NotificationOptions = {}) {
    const app = await setup(opts)
    const owner = await app.user('simple-owner')
    const foreign = await app.user('simple-foreign')
    return { app, owner, foreign }
}

type ConfiguredFixture = Awaited<ReturnType<typeof createConfiguredFixture>>
type SimpleFixture = Awaited<ReturnType<typeof createSimpleFixture>>

let configuredPromise: Promise<ConfiguredFixture> | undefined
let minimalPromise: Promise<SimpleFixture> | undefined
let hooksEmptyPromise: Promise<SimpleFixture> | undefined

function getConfigured(): Promise<ConfiguredFixture> {
    return (configuredPromise ??= createConfiguredFixture())
}
function getMinimal(): Promise<SimpleFixture> {
    return (minimalPromise ??= createSimpleFixture())
}
function getHooksEmpty(): Promise<SimpleFixture> {
    return (hooksEmptyPromise ??= createSimpleFixture({ hooks: {} }))
}

async function closeFixture<T extends { app: { close: () => void } }>(p: Promise<T> | undefined) {
    if (!p) return
    const fixture = await p
    fixture.app.close()
}

afterAll(async () => {
    await Promise.all([closeFixture(configuredPromise), closeFixture(minimalPromise), closeFixture(hooksEmptyPromise)])
})

const SERVER_ONLY_HTTP_PATHS = [
    '/notification/send',
    '/notification/send-notification',
    '/send-notification',
    '/notification/list-user-notifications',
    '/notification/get-user-unread-notification-count',
    '/notification/set-user-notifications-read',
    '/notification/set-user-notifications-archived',
    '/notification/delete-user-notifications',
] as const

interface ServerOnlyHistory {
    readonly audience: 'explicit' | 'all-paged' | 'all-cursor' | 'default-limit-101'
    readonly withHeader: boolean
    readonly withFilter: 'none' | 'allow' | 'skip'
    readonly notifKind: 'event' | 'announcement-ok' | 'announcement-missing-level'
    readonly mutateOp: 'read' | 'archived' | 'delete'
    readonly includeFilterFields: boolean
    readonly probeRejects: boolean
    readonly probeMaxRecipients: boolean
}

const serverOnlyArb: Arbitrary<ServerOnlyHistory> = fc.record({
    audience: fc.constantFrom<ServerOnlyHistory['audience']>(
        'explicit',
        'all-paged',
        'all-cursor',
        'default-limit-101',
    ),
    withHeader: fc.boolean(),
    withFilter: fc.constantFrom<'none' | 'allow' | 'skip'>('none', 'allow', 'skip'),
    notifKind: fc.constantFrom<ServerOnlyHistory['notifKind']>(
        'event',
        'announcement-ok',
        'announcement-missing-level',
    ),
    mutateOp: fc.constantFrom<'read' | 'archived' | 'delete'>('read', 'archived', 'delete'),
    includeFilterFields: fc.boolean(),
    probeRejects: fc.boolean(),
    probeMaxRecipients: fc.oneof(
        { weight: 9, arbitrary: fc.constant(false) },
        { weight: 1, arbitrary: fc.constant(true) },
    ),
})

const SERVER_ONLY_STATES = [
    'default-plugin-and-exports',
    'server-only-http-blocked',
    'send-default-limit-and-max-bounds',
    'server-only-all-cursor-and-ops',
] as const
type ServerOnlyState = (typeof SERVER_ONLY_STATES)[number]

function reachServerOnly(h: ServerOnlyHistory): readonly ServerOnlyState[] {
    const out: ServerOnlyState[] = ['default-plugin-and-exports']
    if (h.probeRejects) out.push('server-only-http-blocked')
    if (h.audience === 'default-limit-101' || h.probeMaxRecipients) out.push('send-default-limit-and-max-bounds')
    if (h.audience === 'all-paged' || h.audience === 'all-cursor') out.push('server-only-all-cursor-and-ops')
    return out
}

function modelServerOnly(h: ServerOnlyHistory): readonly Entry[] {
    const rejectsMissingLevel = h.notifKind === 'announcement-missing-level'
    const sendsAnyUser = !rejectsMissingLevel && h.withFilter !== 'skip' && h.audience !== 'default-limit-101'
    const createdOwnerCount = sendsAnyUser && h.audience !== 'all-cursor' ? 1 : 0
    const countForTarget = sendsAnyUser ? 1 : 0

    return [
        [
            'serverOnly',
            {
                pluginMetaOk: true,
                exportsOk: true,
                schemaTableMapped: true,
                serverOnlyPathsEmpty: true,
                http404Count: h.probeRejects ? SERVER_ONLY_HTTP_PATHS.length : 0,
                rejectsOk: true,
                maxRecipientsRejected: h.probeMaxRecipients ? true : 'skipped',
                sendStatus: rejectsMissingLevel
                    ? 'rejected-invalid-fields'
                    : h.audience === 'default-limit-101'
                      ? 'created-default-100'
                      : h.withFilter === 'skip'
                        ? 'skipped'
                        : 'ok',
                createdOwnerCount,
                listAndCountBeforeMutate: countForTarget,
                mutatedCount: countForTarget,
                countAfterMutate: 0,
                anomalies: [],
            },
        ],
    ]
}

oracleProperty<ServerOnlyHistory, readonly Entry[]>({
    id: 'plugin/server-only-and-metadata',
    owns: ['packages/better-notif/src/index.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'For every plugin creation and serverOnly endpoint invocation (sendNotification, listUserNotifications, getUserUnreadNotificationCount, setUserNotificationsRead/Archived, deleteUserNotifications), default options and re-exports stay intact, serverOnly routes stay absent from HTTP (404), strict input/query schemas reject invalid shapes/bounds, options.schema/fields/types propagate, and serverActor headers reach create hooks with session: null.',
        authority:
            'packages/better-notif/src/index.ts and test/integration/notification.test.ts + test/integration/schemas.test.ts.',
        limits: 'Drives notification() and real Better Auth APIs over :memory: SQLite cleared between histories.',
    },
    histories: {
        arbitrary: serverOnlyArb,
        runs: 40,
        fixedSeeds: SEEDS,
        states: SERVER_ONLY_STATES,
        constructed: [
            {
                name: 'default-plugin-exports-and-101-limit-max',
                enters: ['default-plugin-and-exports', 'server-only-http-blocked', 'send-default-limit-and-max-bounds'],
                build: () => ({
                    audience: 'default-limit-101',
                    withHeader: true,
                    withFilter: 'allow',
                    notifKind: 'event',
                    mutateOp: 'read',
                    includeFilterFields: true,
                    probeRejects: true,
                    probeMaxRecipients: true,
                }),
            },
            {
                name: 'all-cursor-announcement-with-server-headers',
                enters: ['default-plugin-and-exports', 'server-only-all-cursor-and-ops'],
                build: () => ({
                    audience: 'all-cursor',
                    withHeader: true,
                    withFilter: 'allow',
                    notifKind: 'announcement-ok',
                    mutateOp: 'delete',
                    includeFilterFields: false,
                    probeRejects: false,
                    probeMaxRecipients: false,
                }),
            },
            {
                name: 'explicit-slug-and-content-hash-check',
                enters: ['default-plugin-and-exports', 'server-only-http-blocked'],
                build: () => ({
                    audience: 'explicit',
                    withHeader: false,
                    withFilter: 'none',
                    notifKind: 'event',
                    mutateOp: 'read',
                    includeFilterFields: true,
                    probeRejects: true,
                    probeMaxRecipients: false,
                }),
            },
            {
                name: 'all-paged-archived-and-fields-filter',
                enters: ['default-plugin-and-exports', 'server-only-http-blocked', 'server-only-all-cursor-and-ops'],
                build: () => ({
                    audience: 'all-paged',
                    withHeader: false,
                    withFilter: 'none',
                    notifKind: 'event',
                    mutateOp: 'archived',
                    includeFilterFields: true,
                    probeRejects: true,
                    probeMaxRecipients: false,
                }),
            },
        ],
    },
    reached: reachServerOnly,
    model: modelServerOnly,
    driver: async (h, observe) => {
        try {
            const { app, owner, foreign } = await getConfigured()
            app.database.exec('DELETE FROM notif_msg')
            resetCtrl('all', 'none')
            const anomalies: string[] = []

            const def = notification()
            const endpointEntries = Object.values(def.endpoints)
            const serverOnlyNames = [
                'sendNotification',
                'listUserNotifications',
                'getUserUnreadNotificationCount',
                'setUserNotificationsRead',
                'setUserNotificationsArchived',
                'deleteUserNotifications',
            ] as const
            const endpointMetaOk = (
                [
                    ['sendNotification', 'POST', undefined],
                    ['listUserNotifications', 'GET', undefined],
                    ['getUserUnreadNotificationCount', 'GET', undefined],
                    ['setUserNotificationsRead', 'POST', undefined],
                    ['setUserNotificationsArchived', 'POST', undefined],
                    ['deleteUserNotifications', 'POST', undefined],
                    ['deleteNotification', 'POST', true],
                    ['deleteNotifications', 'POST', true],
                    ['setNotificationsRead', 'POST', true],
                    ['setNotificationsArchived', 'POST', true],
                    ['listNotifications', 'GET', true],
                    ['getUnreadNotificationCount', 'GET', true],
                    ['setNotificationRead', 'POST', true],
                    ['setNotificationArchived', 'POST', true],
                ] as const
            ).every(([key, method, noStore]) => {
                const ep = def.endpoints[key] as { options?: { method?: string; metadata?: { noStore?: boolean } } }
                return ep.options?.method === method && ep.options?.metadata?.noStore === noStore
            })
            const pluginMetaOk =
                def.id === 'notification' &&
                JSON.stringify(def.options) === '{}' &&
                Boolean(def.hooks?.after) &&
                Boolean(def.schema?.notification?.fields?.contentHash) &&
                endpointEntries.length === 14 &&
                endpointMetaOk
            const scopedTopic = scopeIn('topic', ['ops'])
            const exportsOk =
                notificationDateHeader === 'x-better-notif-date-paths' &&
                allowAllScope.where.length === 0 &&
                scopedTopic &&
                scopedTopic.where[0]?.operator === 'in' &&
                typeof iterateSendNotification === 'function' &&
                typeof drainSendNotification === 'function' &&
                typeof isCurrentNotification === 'function' &&
                typeof matchNotification === 'function'

            const mappedCols = app.database.prepare('PRAGMA table_info(notif_msg)').all() as { name: string }[]
            const schemaTableMapped =
                mappedCols.some((c) => c.name === 'topic') && mappedCols.some((c) => c.name === 'level')

            const serverOnlyPathsEmpty = serverOnlyNames.every((name) => {
                const ep = app.auth.api[name] as { path?: string }
                return !ep.path
            })

            let http404Count = 0
            if (h.probeRejects) {
                for (const path of SERVER_ONLY_HTTP_PATHS) {
                    const res = await app.request(
                        path,
                        owner.headers,
                        path.includes('list') || path.includes('count') ? undefined : {},
                    )
                    if (res.status === 404) http404Count++
                    else anomalies.push(`http-not-404:${path}:${res.status}`)
                }
            }

            let rejectsOk = true
            if (h.probeRejects) {
                const expectBad = async (fn: () => Promise<unknown>, tag: string) => {
                    try {
                        await fn()
                        rejectsOk = false
                        anomalies.push(`expected-reject:${tag}`)
                    } catch {
                        // Expected schema / validation rejection.
                    }
                }
                await expectBad(
                    () =>
                        app.auth.api.sendNotification({
                            body: {
                                recipients: 'none' as unknown as string[],
                                idempotencyKey: 'bad-recip',
                                notification: { type: 'event' },
                            },
                        }),
                    'bad-recipients-literal',
                )
                await expectBad(
                    () =>
                        app.auth.api.sendNotification({
                            body: {
                                recipients: [owner.id],
                                idempotencyKey: 'bad-limit-zero',
                                notification: { type: 'event' },
                                limit: 0,
                            },
                        }),
                    'limit-0',
                )
                await expectBad(
                    () =>
                        app.auth.api.sendNotification({
                            body: {
                                recipients: [owner.id],
                                idempotencyKey: 'bad-limit-over',
                                notification: { type: 'event' },
                                limit: 101,
                            },
                        }),
                    'limit-101',
                )
                await expectBad(
                    () =>
                        app.auth.api.sendNotification({
                            body: {
                                recipients: [owner.id],
                                idempotencyKey: 'bad-limit-float',
                                notification: { type: 'event' },
                                limit: 1.5,
                            },
                        }),
                    'limit-float',
                )
                await expectBad(
                    () =>
                        app.auth.api.sendNotification({
                            body: {
                                recipients: [owner.id],
                                idempotencyKey: 'bad-filter',
                                notification: { type: 'event' },
                                filter: 'not-a-fn' as unknown as () => boolean,
                            },
                        }),
                    'non-fn-filter',
                )
                await expectBad(
                    () =>
                        app.auth.api.getUserUnreadNotificationCount({
                            query: { userIds: [owner.id], ids: ['n-1'] } as unknown as { userIds: string[] },
                        }),
                    'count-extra-ids',
                )
            }

            let maxRecipientsRejected: boolean | 'skipped' = 'skipped'
            if (h.probeMaxRecipients) {
                try {
                    await app.auth.api.sendNotification({
                        body: {
                            recipients: Array.from({ length: 10_001 }, (_, i) => `u-${i}`),
                            idempotencyKey: 'too-many',
                            notification: { type: 'event' },
                        },
                    })
                    maxRecipientsRejected = false
                    anomalies.push('expected-max-10000-reject')
                } catch {
                    maxRecipientsRejected = true
                }
            }

            const notifPayload =
                h.notifKind === 'event'
                    ? { type: 'event' as const, topic: 'ops', slug: ' HELLO ' }
                    : h.notifKind === 'announcement-ok'
                      ? { type: 'announcement' as const, level: 'urgent', topic: 'ops', slug: ' HELLO ' }
                      : ({ type: 'announcement' as const, topic: 'ops', slug: ' HELLO ' } as {
                            type: 'announcement'
                            level: string
                            topic: string
                            slug: string
                        })

            const filterFn = h.withFilter === 'none' ? undefined : () => h.withFilter === 'allow'

            const orderedIds = [owner.id, foreign.id].toSorted()
            const targetRecipients =
                h.audience === 'default-limit-101'
                    ? Array.from({ length: 101 }, (_, i) => `missing-${String(i).padStart(3, '0')}`)
                    : h.audience === 'explicit'
                      ? [owner.id, foreign.id]
                      : ('all' as const)

            const cursorId = h.audience === 'all-cursor' ? orderedIds[0]! : undefined

            let sendStatus = 'ok'
            let createdOwnerCount = 0
            try {
                const sent = await app.auth.api.sendNotification({
                    ...(h.withHeader ? { headers: new Headers({ 'x-test-hdr': 'srv-hdr' }) } : {}),
                    body: {
                        recipients: targetRecipients,
                        idempotencyKey: 'srv-only-send',
                        notification: notifPayload,
                        ...(h.audience === 'default-limit-101' ? {} : { limit: 10 }),
                        ...(cursorId ? { cursor: cursorId } : {}),
                        ...(filterFn ? { filter: filterFn } : {}),
                    },
                })
                if (h.audience === 'default-limit-101') {
                    if (sent.results.length !== 100 || !sent.hasMore || !sent.nextCursor) {
                        anomalies.push(`default-limit-100-mismatch:${sent.results.length}:${sent.hasMore}`)
                    }
                    sendStatus = 'created-default-100'
                } else {
                    const created = sent.results.filter((r) => r.status === 'created')
                    createdOwnerCount = created.filter((r) => r.userId === orderedIds[0]!).length
                    for (const item of created) {
                        if (item.status === 'created' && item.notification.slug !== 'hello') {
                            anomalies.push(`prepared-content-not-used:${String(item.notification.slug)}`)
                        }
                    }
                    if (created.length > 0 && h.audience === 'explicit') {
                        const dupRes = await app.auth.api.sendNotification({
                            body: {
                                recipients: [created[0]!.userId],
                                idempotencyKey: 'srv-only-send',
                                notification: notifPayload,
                            },
                        })
                        if (dupRes.results[0]?.status !== 'duplicate') anomalies.push('idempotency:expected-duplicate')
                        const conflictRes = await app.auth.api.sendNotification({
                            body: {
                                recipients: [created[0]!.userId],
                                idempotencyKey: 'srv-only-send',
                                notification: { ...notifPayload, topic: 'other' },
                            },
                        })
                        if (
                            conflictRes.results[0]?.status !== 'failed' ||
                            conflictRes.results[0].error.code !== 'NOTIFICATION_IDEMPOTENCY_CONFLICT'
                        ) {
                            anomalies.push('idempotency:expected-conflict')
                        }
                    }
                    if (h.audience === 'all-cursor') {
                        if (created.some((r) => r.userId === orderedIds[0]!)) anomalies.push('cursor:included-first')
                        if (h.withFilter !== 'skip' && created.length !== 1) anomalies.push('cursor:expected-1-created')
                    }
                    if (created.length > 0) {
                        const hookEvents = ctrl.recorded.filter((e) => e.op === 'create.after')
                        if (hookEvents.length !== created.length) anomalies.push('create.after:count')
                        for (const ev of hookEvents) {
                            if (ev.hasSession) anomalies.push('serverActor:expected-null-session')
                            if (h.withHeader && ev.headerVal !== 'srv-hdr') anomalies.push('serverActor:missing-hdr')
                        }
                    }
                    sendStatus = h.withFilter === 'skip' ? 'skipped' : 'ok'
                }
            } catch (error) {
                if (error instanceof APIError && error.body?.code === 'NOTIFICATION_INVALID_FIELDS') {
                    sendStatus = 'rejected-invalid-fields'
                } else {
                    anomalies.push(`unexpected-send-error:${JSON.stringify(toOutcome(error))}`)
                }
            }

            const filterArg = h.includeFilterFields ? { fields: { topic: 'ops' } } : undefined
            const listTargetUser = h.audience === 'all-cursor' ? orderedIds[1]! : orderedIds[0]!
            const listed = await app.auth.api.listUserNotifications({
                query: {
                    userIds: [listTargetUser],
                    ...(filterArg ? { filter: filterArg } : {}),
                },
            })
            const countedBefore = await app.auth.api.getUserUnreadNotificationCount({
                query: {
                    userIds: [listTargetUser],
                    ...(filterArg ? { filter: filterArg } : {}),
                },
            })
            if (listed.notifications.length !== countedBefore.count) anomalies.push('list-vs-count-before-mismatch')

            let mutatedCount = 0
            if (h.mutateOp === 'read') {
                const res = await app.auth.api.setUserNotificationsRead({
                    body: {
                        userIds: [listTargetUser],
                        read: true,
                        ...(filterArg ? { filter: filterArg } : {}),
                    },
                })
                mutatedCount = res.results.filter((r) => r.status === 'updated').length
            } else if (h.mutateOp === 'archived') {
                const res = await app.auth.api.setUserNotificationsArchived({
                    body: {
                        userIds: [listTargetUser],
                        archived: true,
                        ...(filterArg ? { filter: filterArg } : {}),
                    },
                })
                mutatedCount = res.results.filter((r) => r.status === 'updated').length
            } else {
                const res = await app.auth.api.deleteUserNotifications({
                    body: {
                        userIds: [listTargetUser],
                        ...(filterArg ? { filter: filterArg } : {}),
                    },
                })
                mutatedCount = res.results.filter((r) => r.status === 'deleted').length
            }

            const countedAfter = await app.auth.api.getUserUnreadNotificationCount({
                query: {
                    userIds: [listTargetUser],
                    ...(filterArg ? { filter: filterArg } : {}),
                },
            })

            observe('serverOnly', {
                pluginMetaOk,
                exportsOk,
                schemaTableMapped,
                serverOnlyPathsEmpty,
                http404Count,
                rejectsOk,
                maxRecipientsRejected,
                sendStatus,
                createdOwnerCount,
                listAndCountBeforeMutate: countedBefore.count,
                mutatedCount,
                countAfterMutate: countedAfter.count,
                anomalies,
            })
        } catch (error) {
            observe('crash', toOutcome(error))
        }
    },
    check: (_history, observations, expected) =>
        compareTrace('plugin/server-only-and-metadata', observations, expected),
    calibrations: [
        {
            name: 'expose-server-only-route-over-http',
            law: 'plugin/server-only-and-metadata',
            history: { constructed: 'default-plugin-exports-and-101-limit-max' },
            corrupt: (trace) =>
                replaceAt(trace, 'serverOnly', (v) => ({ ...(v as Record<string, unknown>), http404Count: 0 })),
        },
        {
            name: 'drop-default-limit-100',
            law: 'plugin/server-only-and-metadata',
            history: { constructed: 'default-plugin-exports-and-101-limit-max' },
            corrupt: (trace) =>
                replaceAt(trace, 'serverOnly', (v) => ({ ...(v as Record<string, unknown>), sendStatus: 'ok' })),
        },
    ],
})

interface HttpEndpointHistory {
    readonly fixture: 'minimal' | 'hooks-empty' | 'configured'
    readonly operation:
        | 'unauth-all'
        | 'list'
        | 'unread-count'
        | 'set-read'
        | 'set-archived'
        | 'delete'
        | 'set-read-many'
        | 'set-archived-many'
        | 'delete-many'
    readonly listScopeMode: ListScopeMode
    readonly hookMode: HttpHookMode
    readonly countArchived: 'omitted' | 'unarchived' | 'archived' | 'all'
    readonly filterTopic: 'none' | 'ops'
    readonly mutateValue: boolean
    readonly targetForeign: boolean
    readonly sendBadInput: boolean
}

const httpEndpointArb: Arbitrary<HttpEndpointHistory> = fc.record({
    fixture: fc.constantFrom<HttpEndpointHistory['fixture']>('minimal', 'hooks-empty', 'configured'),
    operation: fc.constantFrom<HttpEndpointHistory['operation']>(
        'unauth-all',
        'list',
        'unread-count',
        'set-read',
        'set-archived',
        'delete',
        'set-read-many',
        'set-archived-many',
        'delete-many',
    ),
    listScopeMode: fc.constantFrom<ListScopeMode>('all', 'only-ops', 'deny'),
    hookMode: fc.constantFrom<HttpHookMode>('none', 'ok', 'fail-before', 'fail-after'),
    countArchived: fc.constantFrom<HttpEndpointHistory['countArchived']>('omitted', 'unarchived', 'archived', 'all'),
    filterTopic: fc.constantFrom<'none' | 'ops'>('none', 'ops'),
    mutateValue: fc.boolean(),
    targetForeign: fc.boolean(),
    sendBadInput: fc.boolean(),
})

const HTTP_STATES = [
    'unauth-401',
    'strict-400',
    'list-and-count-scoped',
    'single-mutations',
    'batch-mutations',
] as const
type HttpState = (typeof HTTP_STATES)[number]

function reachHttpEndpoint(h: HttpEndpointHistory): readonly HttpState[] {
    if (h.operation === 'unauth-all') return ['unauth-401']
    if (h.sendBadInput) return ['strict-400']
    if (h.operation === 'list' || h.operation === 'unread-count') return ['list-and-count-scoped']
    if (h.operation === 'set-read' || h.operation === 'set-archived' || h.operation === 'delete') {
        return ['single-mutations']
    }
    return ['batch-mutations']
}

function modelHttpEndpoint(h: HttpEndpointHistory): readonly Entry[] {
    if (h.operation === 'unauth-all') {
        return [
            [
                'http',
                {
                    status: 401,
                    all401: true,
                    anomalies: [],
                },
            ],
        ]
    }
    if (h.sendBadInput) {
        return [
            [
                'http',
                {
                    status: 400,
                    anomalies: [],
                },
            ],
        ]
    }

    const effectiveScope = h.fixture === 'configured' ? h.listScopeMode : 'all'
    const effectiveHook = h.fixture === 'configured' ? h.hookMode : 'none'
    const effectiveTopic = h.fixture === 'configured' ? h.filterTopic : 'none'
    const expectedHooks =
        h.fixture !== 'configured'
            ? { status: 'skipped', failed: [] }
            : effectiveHook === 'fail-after'
              ? { status: 'failed', failed: ['list.after'] }
              : { status: 'completed', failed: [] }

    if (h.operation === 'list' || h.operation === 'unread-count') {
        if (effectiveScope === 'deny') {
            return [
                [
                    'http',
                    {
                        status: 403,
                        code: 'NOTIFICATION_ACCESS_DENIED',
                        allNoStore: true,
                        anomalies: [],
                    },
                ],
            ]
        }
        if (effectiveHook === 'fail-before') {
            return [
                [
                    'http',
                    {
                        status: 500,
                        code: 'NOTIFICATION_HOOK_FAILED',
                        allNoStore: true,
                        anomalies: [],
                    },
                ],
            ]
        }
        const onlyOps = effectiveScope === 'only-ops' || effectiveTopic === 'ops'
        if (h.operation === 'unread-count') {
            const count =
                h.countArchived === 'all' ? (onlyOps ? 2 : 3) : h.countArchived === 'archived' ? 1 : onlyOps ? 1 : 2
            return [
                [
                    'http',
                    {
                        status: 200,
                        count,
                        hooks: expectedHooks,
                        hasDateHeader: false,
                        allNoStore: true,
                        anomalies: [],
                    },
                ],
            ]
        }
        const archivedCount =
            h.countArchived === 'archived' ? 1 : h.countArchived === 'all' ? (onlyOps ? 3 : 4) : onlyOps ? 2 : 3
        return [
            [
                'http',
                {
                    status: 200,
                    total: archivedCount,
                    returned: archivedCount,
                    hooks: expectedHooks,
                    hasDateHeader: archivedCount > 0,
                    allNoStore: true,
                    anomalies: [],
                },
            ],
        ]
    }

    if (h.operation === 'set-read' || h.operation === 'set-archived') {
        if (h.targetForeign) {
            return [
                [
                    'http',
                    {
                        status: 404,
                        code: 'NOTIFICATION_NOT_FOUND',
                        allNoStore: true,
                        anomalies: [],
                    },
                ],
            ]
        }
        return [
            [
                'http',
                {
                    status: 200,
                    changed: h.mutateValue,
                    hasDateHeader: true,
                    allNoStore: true,
                    anomalies: [],
                },
            ],
        ]
    }

    if (h.operation === 'delete') {
        return [
            [
                'http',
                {
                    status: 200,
                    deleted: !h.targetForeign,
                    hasDateHeader: false,
                    allNoStore: true,
                    anomalies: [],
                },
            ],
        ]
    }

    const batchStatus = h.targetForeign
        ? 'not_found'
        : h.operation === 'delete-many'
          ? 'deleted'
          : h.mutateValue
            ? 'updated'
            : 'unchanged'
    return [
        [
            'http',
            {
                status: 200,
                batchStatus,
                hasDateHeader: batchStatus === 'updated' || batchStatus === 'unchanged',
                allNoStore: true,
                anomalies: [],
            },
        ],
    ]
}

oracleProperty<HttpEndpointHistory, readonly Entry[]>({
    id: 'plugin/http-recipient-endpoints',
    owns: ['packages/better-notif/src/index.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'For every recipient HTTP endpoint (/notification/list, /notification/unread-count, /notification/set-read, /notification/set-archived, /notification/delete, /notification/set-read-many, /notification/set-archived-many, /notification/delete-many) across minimal, hooks-empty, and configured fixtures, sessionMiddleware enforces 401 on unauthenticated callers, strict Zod schemas reject invalid queries/bodies (400), operations stay scoped to session.user.id, withList applies access scopes/403 and list hooks while pinning unread-count to read: unread, sessionActor forwards session and headers, Cache-Control sets no-store, and date headers accompany date fields.',
        authority:
            'packages/better-notif/src/index.ts and test/integration/notification.test.ts + test/integration/queries.test.ts.',
        limits: 'Drives Better Auth HTTP handlers via setup().request over :memory: SQLite cleared between histories.',
    },
    histories: {
        arbitrary: httpEndpointArb,
        runs: 70,
        fixedSeeds: SEEDS,
        states: HTTP_STATES,
        constructed: [
            {
                name: 'unauthenticated-blocked-on-all-8-routes',
                enters: ['unauth-401'],
                build: () => ({
                    fixture: 'configured',
                    operation: 'unauth-all',
                    listScopeMode: 'all',
                    hookMode: 'none',
                    countArchived: 'omitted',
                    filterTopic: 'none',
                    mutateValue: true,
                    targetForeign: false,
                    sendBadInput: false,
                }),
            },
            {
                name: 'unread-count-rejects-omitted-read-param',
                enters: ['strict-400'],
                build: () => ({
                    fixture: 'configured',
                    operation: 'unread-count',
                    listScopeMode: 'all',
                    hookMode: 'none',
                    countArchived: 'omitted',
                    filterTopic: 'none',
                    mutateValue: true,
                    targetForeign: false,
                    sendBadInput: true,
                }),
            },
            {
                name: 'single-set-read-rejects-extra-key',
                enters: ['strict-400'],
                build: () => ({
                    fixture: 'minimal',
                    operation: 'set-read',
                    listScopeMode: 'all',
                    hookMode: 'none',
                    countArchived: 'omitted',
                    filterTopic: 'none',
                    mutateValue: true,
                    targetForeign: false,
                    sendBadInput: true,
                }),
            },
            {
                name: 'unread-count-omitted-query-minimal-fixture',
                enters: ['list-and-count-scoped'],
                build: () => ({
                    fixture: 'minimal',
                    operation: 'unread-count',
                    listScopeMode: 'all',
                    hookMode: 'none',
                    countArchived: 'omitted',
                    filterTopic: 'none',
                    mutateValue: true,
                    targetForeign: false,
                    sendBadInput: false,
                }),
            },
            {
                name: 'list-hooks-empty-fixture',
                enters: ['list-and-count-scoped'],
                build: () => ({
                    fixture: 'hooks-empty',
                    operation: 'list',
                    listScopeMode: 'all',
                    hookMode: 'none',
                    countArchived: 'all',
                    filterTopic: 'none',
                    mutateValue: true,
                    targetForeign: false,
                    sendBadInput: false,
                }),
            },
            {
                name: 'unread-count-scoped-with-after-fail-and-fields',
                enters: ['list-and-count-scoped'],
                build: () => ({
                    fixture: 'configured',
                    operation: 'unread-count',
                    listScopeMode: 'only-ops',
                    hookMode: 'fail-after',
                    countArchived: 'all',
                    filterTopic: 'ops',
                    mutateValue: true,
                    targetForeign: false,
                    sendBadInput: false,
                }),
            },
            {
                name: 'single-delete-own-and-session-actor',
                enters: ['single-mutations'],
                build: () => ({
                    fixture: 'configured',
                    operation: 'delete',
                    listScopeMode: 'all',
                    hookMode: 'ok',
                    countArchived: 'omitted',
                    filterTopic: 'none',
                    mutateValue: true,
                    targetForeign: false,
                    sendBadInput: false,
                }),
            },
            {
                name: 'batch-set-archived-many-foreign-blocked',
                enters: ['batch-mutations'],
                build: () => ({
                    fixture: 'configured',
                    operation: 'set-archived-many',
                    listScopeMode: 'all',
                    hookMode: 'ok',
                    countArchived: 'omitted',
                    filterTopic: 'none',
                    mutateValue: true,
                    targetForeign: true,
                    sendBadInput: false,
                }),
            },
            {
                name: 'batch-delete-many-own',
                enters: ['batch-mutations'],
                build: () => ({
                    fixture: 'configured',
                    operation: 'delete-many',
                    listScopeMode: 'all',
                    hookMode: 'none',
                    countArchived: 'omitted',
                    filterTopic: 'none',
                    mutateValue: true,
                    targetForeign: false,
                    sendBadInput: false,
                }),
            },
            {
                name: 'single-set-read-own',
                enters: ['single-mutations'],
                build: () => ({
                    fixture: 'configured',
                    operation: 'set-read',
                    listScopeMode: 'all',
                    hookMode: 'ok',
                    countArchived: 'omitted',
                    filterTopic: 'none',
                    mutateValue: true,
                    targetForeign: false,
                    sendBadInput: false,
                }),
            },
            {
                name: 'single-set-archived-own',
                enters: ['single-mutations'],
                build: () => ({
                    fixture: 'configured',
                    operation: 'set-archived',
                    listScopeMode: 'all',
                    hookMode: 'ok',
                    countArchived: 'omitted',
                    filterTopic: 'none',
                    mutateValue: true,
                    targetForeign: false,
                    sendBadInput: false,
                }),
            },
            {
                name: 'batch-set-read-many-own',
                enters: ['batch-mutations'],
                build: () => ({
                    fixture: 'configured',
                    operation: 'set-read-many',
                    listScopeMode: 'all',
                    hookMode: 'ok',
                    countArchived: 'omitted',
                    filterTopic: 'none',
                    mutateValue: true,
                    targetForeign: false,
                    sendBadInput: false,
                }),
            },
            {
                name: 'batch-set-archived-many-own',
                enters: ['batch-mutations'],
                build: () => ({
                    fixture: 'configured',
                    operation: 'set-archived-many',
                    listScopeMode: 'all',
                    hookMode: 'ok',
                    countArchived: 'omitted',
                    filterTopic: 'none',
                    mutateValue: true,
                    targetForeign: false,
                    sendBadInput: false,
                }),
            },
            {
                name: 'list-rejects-unknown-query-param',
                enters: ['strict-400'],
                build: () => ({
                    fixture: 'configured',
                    operation: 'list',
                    listScopeMode: 'all',
                    hookMode: 'none',
                    countArchived: 'omitted',
                    filterTopic: 'none',
                    mutateValue: true,
                    targetForeign: false,
                    sendBadInput: true,
                }),
            },
            {
                name: 'single-set-archived-rejects-extra-key',
                enters: ['strict-400'],
                build: () => ({
                    fixture: 'configured',
                    operation: 'set-archived',
                    listScopeMode: 'all',
                    hookMode: 'none',
                    countArchived: 'omitted',
                    filterTopic: 'none',
                    mutateValue: true,
                    targetForeign: false,
                    sendBadInput: true,
                }),
            },
        ],
    },
    reached: reachHttpEndpoint,
    model: modelHttpEndpoint,
    driver: async (h, observe) => {
        try {
            const fixture =
                h.fixture === 'minimal'
                    ? await getMinimal()
                    : h.fixture === 'hooks-empty'
                      ? await getHooksEmpty()
                      : await getConfigured()
            const { app, owner, foreign } = fixture
            const table = h.fixture === 'configured' ? 'notif_msg' : 'notification'
            app.database.exec(`DELETE FROM ${table}`)
            resetCtrl(h.listScopeMode, h.hookMode)
            const anomalies: string[] = []
            const hasTopic = h.fixture === 'configured'

            const seed = async (uid: string, key: string, topic: string) => {
                const res = await app.auth.api.sendNotification({
                    body: {
                        recipients: [uid],
                        idempotencyKey: key,
                        notification: { type: 'event', ...(hasTopic ? { topic } : {}) },
                    },
                })
                const item = res.results[0]!
                if (item.status !== 'created') throw new Error('Seed send failed')
                return item.notification.id
            }

            const o1Id = await seed(owner.id, 'k-o1', 'ops')
            const o2Id = await seed(owner.id, 'k-o2', 'ops')
            const o3Id = await seed(owner.id, 'k-o3', 'ops')
            await seed(owner.id, 'k-o4', 'billing')
            const f1Id = await seed(foreign.id, 'k-f1', 'ops')

            await app.ctx.adapter.update({
                model: 'notification',
                where: [{ field: 'id', value: o2Id }],
                update: { archivedAt: new Date('2026-01-01T00:00:00.000Z') },
            })
            await app.ctx.adapter.update({
                model: 'notification',
                where: [{ field: 'id', value: o3Id }],
                update: { readAt: new Date('2026-01-01T00:00:00.000Z') },
            })
            // Clear create.after events produced during fixture seeding before testing endpoint actors.
            ctrl.recorded = []

            const checkActorRecorded = (expectedOp: string) => {
                if (h.fixture !== 'configured') return
                const match = ctrl.recorded.find((ev) => ev.op === expectedOp)
                if (!match) {
                    anomalies.push(`missing-actor-event:${expectedOp}`)
                    return
                }
                if (
                    match.operation !== expectedOpFor(expectedOp) ||
                    !match.hasSession ||
                    match.sessionUserId !== owner.id ||
                    match.headerVal !== 'req-hdr'
                ) {
                    anomalies.push(`bad-session-actor:${expectedOp}`)
                }
            }

            const headers = new Headers(owner.headers)
            headers.set('x-test-hdr', 'req-hdr')

            if (h.operation === 'unauth-all') {
                const unauth = new Headers({ origin: 'http://localhost:3000' })
                const probes = [
                    await app.request('/notification/list', unauth),
                    await app.request('/notification/unread-count', unauth),
                    await app.request('/notification/set-read', unauth, { id: o1Id, read: true }),
                    await app.request('/notification/set-archived', unauth, { id: o1Id, archived: true }),
                    await app.request('/notification/delete', unauth, { id: o1Id }),
                    await app.request('/notification/set-read-many', unauth, { ids: [o1Id], read: true }),
                    await app.request('/notification/set-archived-many', unauth, { ids: [o1Id], archived: true }),
                    await app.request('/notification/delete-many', unauth, { ids: [o1Id] }),
                ]
                observe('http', {
                    status: probes[0]!.status,
                    all401: probes.every((r) => r.status === 401),
                    anomalies,
                })
                return
            }

            const targetId = h.targetForeign ? f1Id : o1Id

            if (h.sendBadInput) {
                let res: Response
                if (h.operation === 'list') {
                    res = await app.request('/notification/list?unknownKey=1', headers)
                } else if (h.operation === 'unread-count') {
                    const badRead = await app.request('/notification/unread-count?read=all', headers)
                    const badCursor = await app.request('/notification/unread-count?cursor=c1', headers)
                    const badLimit = await app.request('/notification/unread-count?limit=1', headers)
                    if (badCursor.status !== 400 || badLimit.status !== 400) {
                        anomalies.push(`unread-count-omit:${badCursor.status}:${badLimit.status}`)
                    }
                    res = badRead
                } else if (h.operation === 'set-read') {
                    res = await app.request('/notification/set-read', headers, { id: targetId, read: true, extra: 1 })
                } else if (h.operation === 'set-archived') {
                    res = await app.request('/notification/set-archived', headers, {
                        id: targetId,
                        archived: true,
                        extra: 1,
                    })
                } else if (h.operation === 'delete') {
                    res = await app.request('/notification/delete', headers, { id: targetId, extra: 1 })
                } else if (h.operation === 'set-read-many') {
                    res = await app.request('/notification/set-read-many', headers, { ids: [], read: true })
                } else if (h.operation === 'set-archived-many') {
                    res = await app.request('/notification/set-archived-many', headers, { ids: [], archived: true })
                } else {
                    res = await app.request('/notification/delete-many', headers, { ids: [] })
                }
                observe('http', {
                    status: res.status,
                    anomalies,
                })
                return
            }

            if (h.operation === 'list' || h.operation === 'unread-count') {
                const params = new URLSearchParams()
                if (h.countArchived !== 'omitted') params.set('archived', h.countArchived)
                if (h.fixture === 'configured' && h.filterTopic !== 'none') {
                    params.set('fields', JSON.stringify({ topic: h.filterTopic }))
                }
                const qs = params.toString()
                const basePath = h.operation === 'list' ? '/notification/list' : '/notification/unread-count'
                const res = await app.request(qs ? `${basePath}?${qs}` : basePath, headers)
                const allNoStore = (res.headers.get('cache-control') ?? '').includes('no-store')
                const body = (await res.json()) as {
                    code?: string
                    total?: number
                    notifications?: { id: string }[]
                    count?: number
                    hooks?: { status: string; failed: string[] }
                }
                if (res.status !== 200) {
                    observe('http', {
                        status: res.status,
                        ...(body.code ? { code: body.code } : {}),
                        allNoStore,
                        anomalies,
                    })
                    return
                }
                if (h.fixture === 'configured') {
                    checkActorRecorded('list.access')
                    checkActorRecorded('list.before')
                    checkActorRecorded('list.after')
                    if (h.hookMode === 'fail-after' && ctrl.hookErrors.length !== 1) {
                        anomalies.push('list:expected-onHookError')
                    }
                }
                const hasDateHeader = hasEncodedDates(res)
                if (!res.headers.has(notificationDateHeader)) anomalies.push('missing-transport-date-header')
                if (h.operation === 'unread-count') {
                    if (h.countArchived === 'omitted' && (h.fixture !== 'configured' || h.filterTopic === 'none')) {
                        const apiRes =
                            h.fixture === 'configured'
                                ? await (
                                      await getConfigured()
                                  ).app.auth.api.getUnreadNotificationCount({ headers: owner.headers })
                                : h.fixture === 'minimal'
                                  ? await (
                                        await getMinimal()
                                    ).app.auth.api.getUnreadNotificationCount({ headers: owner.headers })
                                  : await (
                                        await getHooksEmpty()
                                    ).app.auth.api.getUnreadNotificationCount({ headers: owner.headers })
                        if (apiRes.count !== body.count) anomalies.push(`unread-count-api-no-query:${apiRes.count}`)
                    }
                    observe('http', {
                        status: res.status,
                        count: body.count,
                        hooks: body.hooks,
                        hasDateHeader,
                        allNoStore,
                        anomalies,
                    })
                } else {
                    observe('http', {
                        status: res.status,
                        total: body.total,
                        returned: body.notifications?.length ?? 0,
                        hooks: body.hooks,
                        hasDateHeader,
                        allNoStore,
                        anomalies,
                    })
                }
                return
            }

            if (h.operation === 'set-read' || h.operation === 'set-archived') {
                const path = h.operation === 'set-read' ? '/notification/set-read' : '/notification/set-archived'
                const reqBody =
                    h.operation === 'set-read'
                        ? { id: targetId, read: h.mutateValue }
                        : { id: targetId, archived: h.mutateValue }
                const res = await app.request(path, headers, reqBody)
                const allNoStore = (res.headers.get('cache-control') ?? '').includes('no-store')
                const body = (await res.json()) as { code?: string; changed?: boolean }
                if (res.status !== 200) {
                    observe('http', {
                        status: res.status,
                        ...(body.code ? { code: body.code } : {}),
                        allNoStore,
                        anomalies,
                    })
                    return
                }
                checkActorRecorded(h.operation === 'set-read' ? 'setRead.access' : 'setArchived.access')
                if (!res.headers.has(notificationDateHeader)) anomalies.push('missing-transport-date-header')
                observe('http', {
                    status: res.status,
                    changed: body.changed,
                    hasDateHeader: hasEncodedDates(res),
                    allNoStore,
                    anomalies,
                })
                return
            }

            if (h.operation === 'delete') {
                const res = await app.request('/notification/delete', headers, { id: targetId })
                const allNoStore = (res.headers.get('cache-control') ?? '').includes('no-store')
                const body = (await res.json()) as { deleted?: boolean }
                if (!h.targetForeign) checkActorRecorded('delete.access')
                if (!res.headers.has(notificationDateHeader)) anomalies.push('missing-transport-date-header')
                observe('http', {
                    status: res.status,
                    deleted: body.deleted,
                    hasDateHeader: hasEncodedDates(res),
                    allNoStore,
                    anomalies,
                })
                return
            }

            const batchPath =
                h.operation === 'set-read-many'
                    ? '/notification/set-read-many'
                    : h.operation === 'set-archived-many'
                      ? '/notification/set-archived-many'
                      : '/notification/delete-many'
            const batchBody =
                h.operation === 'set-read-many'
                    ? { ids: [targetId], read: h.mutateValue }
                    : h.operation === 'set-archived-many'
                      ? { ids: [targetId], archived: h.mutateValue }
                      : { ids: [targetId] }
            const res = await app.request(batchPath, headers, batchBody)
            const allNoStore = (res.headers.get('cache-control') ?? '').includes('no-store')
            const body = (await res.json()) as { results?: { status: string }[] }
            if (!h.targetForeign) {
                checkActorRecorded(
                    h.operation === 'set-read-many'
                        ? 'setRead.access'
                        : h.operation === 'set-archived-many'
                          ? 'setArchived.access'
                          : 'delete.access',
                )
            }
            if (!res.headers.has(notificationDateHeader)) anomalies.push('missing-transport-date-header')
            observe('http', {
                status: res.status,
                batchStatus: body.results?.[0]?.status,
                hasDateHeader: hasEncodedDates(res),
                allNoStore,
                anomalies,
            })
        } catch (error) {
            observe('crash', toOutcome(error))
        }
    },
    check: (_history, observations, expected) =>
        compareTrace('plugin/http-recipient-endpoints', observations, expected),
    calibrations: [
        {
            name: 'allow-unauthenticated-http-access',
            law: 'plugin/http-recipient-endpoints',
            history: { constructed: 'unauthenticated-blocked-on-all-8-routes' },
            corrupt: (trace) => replaceAt(trace, 'http', (v) => ({ ...(v as Record<string, unknown>), all401: false })),
        },
        {
            name: 'ignore-read-unread-on-count',
            law: 'plugin/http-recipient-endpoints',
            history: { constructed: 'unread-count-omitted-query-minimal-fixture' },
            corrupt: (trace) => replaceAt(trace, 'http', (v) => ({ ...(v as Record<string, unknown>), count: 3 })),
        },
        {
            name: 'allow-mutating-foreign-notification-single',
            law: 'plugin/http-recipient-endpoints',
            history: { constructed: 'single-delete-own-and-session-actor' },
            corrupt: (trace) =>
                replaceAt(trace, 'http', (v) => ({ ...(v as Record<string, unknown>), deleted: false })),
        },
    ],
})
