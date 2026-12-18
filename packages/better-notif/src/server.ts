/* oxlint-disable no-await-in-loop -- Pagination depends on the previous cursor; sequential recipient writes bound database and hook load. */
import type { Where } from '@better-auth/core/db/adapter'
import { APIError } from 'better-auth/api'

import type { NotificationChanges } from './fields'
import type { NotificationFields, NotificationTypes, NotificationModel } from './fields'
import { authorize, before, after, reportHookError, serverActor } from './lifecycle'
import { pageIds } from './query'
import type {
    NotificationActor,
    NotificationCreateContext,
    NotificationMutationContext,
    NotificationLifecycle,
} from './types'
import type {
    Notification,
    NotificationContext,
    NotificationHookResult,
    NotificationOptions,
    RecipientAccount,
    RecipientContext,
    RecipientData,
    RecipientFilter,
    RecipientResult,
    RecipientSession,
    SendNotificationResult,
    StoredNotification,
} from './types'

const uniqueCodes = new Set([
    'SQLITE_CONSTRAINT_UNIQUE',
    'SQLITE_CONSTRAINT',
    '23505',
    '1062',
    'ER_DUP_ENTRY',
    'P2002',
    '2067',
    '1555',
])

function isUniqueConstraintError(error: unknown, depth = 0): boolean {
    return (
        error !== null &&
        typeof error === 'object' &&
        depth <= 4 &&
        (uniqueCodes.has(
            String(Reflect.get(error, 'code') ?? Reflect.get(error, 'errcode') ?? Reflect.get(error, 'errno') ?? ''),
        ) ||
            (error instanceof Error && /unique|duplicate/iu.test(error.message)) ||
            isUniqueConstraintError(Reflect.get(error, 'cause'), depth + 1))
    )
}

async function relatedIn<T extends { id: string; userId: string }>(
    adapter: NotificationContext['adapter'],
    model: string,
    where: Where[],
    select: string[],
): Promise<T[]> {
    const rows: T[] = []
    let cursor: string | undefined
    for (let pages = 0; pages < 200; pages++) {
        const page = await adapter.findMany<T>({
            model,
            select,
            limit: 500,
            sortBy: { field: 'id', direction: 'asc' },
            where: [
                ...where,
                ...(cursor === undefined ? [] : [{ field: 'id', operator: 'gt' as const, value: cursor }]),
            ],
        })
        rows.push(...page)
        const next = page.at(-1)?.id
        if (page.length < 500 || !next || next === cursor) return rows
        cursor = next
    }
    return rows
}

function groupByUser<T extends { userId: string }>(rows: T[]): Map<string, T[]> {
    const map = new Map<string, T[]>()
    for (const row of rows) {
        const list = map.get(row.userId)
        if (list) list.push(row)
        else map.set(row.userId, [row])
    }
    return map
}

const accountFields = [
    'id',
    'userId',
    'accountId',
    'providerId',
    'scope',
    'createdAt',
    'updatedAt',
    'accessTokenExpiresAt',
    'refreshTokenExpiresAt',
] as const
const sessionFields = ['id', 'userId', 'createdAt', 'updatedAt', 'expiresAt', 'ipAddress', 'userAgent'] as const

function pick<T extends object, K extends keyof T>(source: T, keys: readonly K[]): Pick<T, K> {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Every key in K is copied from source.
    return Object.fromEntries(keys.map((key) => [key, source[key]])) as Pick<T, K>
}

export interface SendInput<TContext> {
    recipients: string[] | 'all'
    notification: Record<string, unknown>
    contentHash: string
    idempotencyKey: string
    limit: number
    cursor?: string | undefined
    filter?: RecipientFilter<TContext> | undefined
}

export async function send<TContext, F extends NotificationFields, K extends NotificationTypes>(
    ctx: NotificationContext,
    options: NotificationOptions<TContext, F, K>,
    model: NotificationModel<F, K>,
    input: SendInput<TContext>,
    actor: NotificationActor = serverActor(),
): Promise<SendNotificationResult<F, K>> {
    const serial = ctx.options.advanced?.database?.generateId === 'serial'
    const prefetchedUsers = new Map<string, RecipientData['user']>()
    let ids: string[]
    if (input.recipients === 'all') {
        const users = await ctx.adapter.findMany<RecipientData['user']>({
            model: 'user',
            limit: input.limit + 1,
            sortBy: { field: 'id', direction: 'asc' },
            where: input.cursor === undefined ? [] : [{ field: 'id', operator: 'gt', value: input.cursor }],
        })
        for (const user of users.slice(0, input.limit)) prefetchedUsers.set(user.id, user)
        ids = users.map((user) => user.id)
    } else {
        ids = pageIds(input.recipients, input.cursor, input.limit, serial)
    }
    const targetIds = ids.slice(0, input.limit)
    if (targetIds.length === 0) return { results: [], hasMore: false, nextCursor: null }

    const existingByUserId = new Map<string, StoredNotification>()
    if (targetIds.length === 1) {
        const single = await ctx.adapter.findOne<StoredNotification>({
            model: 'notification',
            where: [
                { field: 'userId', value: targetIds[0]! },
                { field: 'idempotencyKey', value: input.idempotencyKey },
            ],
        })
        if (single) existingByUserId.set(single.userId, single)
    } else {
        const existingRows = await ctx.adapter.findMany<StoredNotification>({
            model: 'notification',
            where: [
                { field: 'idempotencyKey', value: input.idempotencyKey },
                { field: 'userId', operator: 'in', value: targetIds },
            ],
        })
        for (const row of existingRows) existingByUserId.set(row.userId, row)
    }

    const afterCreate = options.hooks?.create?.after
    const hasAccessCreate = Boolean(options.access?.create)
    const hasPreWriteCallbacks = Boolean(
        hasAccessCreate || options.loadContext || input.filter || options.hooks?.create?.before,
    )

    if (input.recipients !== 'all') {
        const needUserIds = hasAccessCreate ? targetIds : targetIds.filter((userId) => !existingByUserId.has(userId))
        if (needUserIds.length === 1) {
            const singleUser = await ctx.adapter.findOne<RecipientData['user']>({
                model: 'user',
                where: [{ field: 'id', value: needUserIds[0]! }],
            })
            if (singleUser) prefetchedUsers.set(singleUser.id, singleUser)
        } else if (needUserIds.length) {
            const users = await ctx.adapter.findMany<RecipientData['user']>({
                model: 'user',
                where: [{ field: 'id', operator: 'in', value: needUserIds }],
            })
            for (const user of users) prefetchedUsers.set(user.id, user)
        }
    }

    let accountsByUserId = new Map<string, RecipientAccount[]>()
    let sessionsByUserId = new Map<string, RecipientSession[]>()
    let preWriteRelatedError: unknown
    let hasPreWriteRelatedError = false

    const loadRelatedBatch = async (userIds: string[]) => {
        const [accountRows, sessionRows] = await Promise.all([
            options.recipient?.accounts === false
                ? Promise.resolve([])
                : relatedIn<RecipientAccount>(
                      ctx.adapter,
                      'account',
                      [{ field: 'userId', operator: 'in', value: userIds }],
                      [...accountFields],
                  ),
            options.recipient?.sessions === false || ctx.options.secondaryStorage
                ? Promise.resolve([])
                : relatedIn<RecipientSession>(
                      ctx.adapter,
                      'session',
                      [
                          { field: 'userId', operator: 'in', value: userIds },
                          { field: 'expiresAt', operator: 'gt', value: new Date() },
                      ],
                      [...sessionFields],
                  ),
        ])
        return {
            accounts: groupByUser(accountRows.map((row) => pick(row, accountFields))),
            sessions: groupByUser(sessionRows.map((row) => pick(row, sessionFields))),
        }
    }

    if (hasPreWriteCallbacks) {
        const needRelatedIds = (
            hasAccessCreate ? targetIds : targetIds.filter((userId) => !existingByUserId.has(userId))
        ).filter((userId) => prefetchedUsers.has(userId))
        if (needRelatedIds.length > 0) {
            try {
                const loaded = await loadRelatedBatch(needRelatedIds)
                accountsByUserId = loaded.accounts
                sessionsByUserId = loaded.sessions
            } catch (error) {
                preWriteRelatedError = error
                hasPreWriteRelatedError = true
            }
        }
    }

    const loadRecipientContext = async (userId: string): Promise<RecipientContext<TContext>> => {
        const user = prefetchedUsers.get(userId)
        if (!user)
            throw new APIError('NOT_FOUND', {
                code: 'NOTIFICATION_USER_NOT_FOUND',
                message: 'Recipient does not exist',
            })
        if (hasPreWriteRelatedError) throw preWriteRelatedError
        const accounts =
            options.recipient?.accounts === false ? [] : structuredClone(accountsByUserId.get(userId) ?? [])
        const sessions =
            options.recipient?.sessions === false
                ? []
                : ctx.options.secondaryStorage
                  ? structuredClone(
                        (await ctx.internalAdapter.listSessions(userId, { onlyActiveSessions: true })).map((row) =>
                            pick(row, sessionFields),
                        ),
                    )
                  : structuredClone(sessionsByUserId.get(userId) ?? [])
        const data: RecipientData = { user: structuredClone(user), accounts, sessions }
        const loadedContext = options.loadContext ? await options.loadContext(structuredClone(data)) : undefined
        return { ...data, context: loadedContext }
    }

    const deferAfterHooks = !hasPreWriteCallbacks && Boolean(afterCreate)
    type Outcome =
        | { kind: 'done'; result: RecipientResult<F, K> }
        | { kind: 'deferred'; userId: string; notification: Notification<F, K> }
    const outcomes: Outcome[] = []
    // Scan at most 100 candidates per call; use application jobs and ID batches for large audiences.
    for (const userId of targetIds) {
        try {
            outcomes.push(
                await sendOne(
                    ctx,
                    options,
                    model,
                    input,
                    userId,
                    actor,
                    existingByUserId.get(userId) ?? null,
                    prefetchedUsers.get(userId) ?? null,
                    loadRecipientContext,
                    deferAfterHooks,
                    afterCreate,
                ),
            )
        } catch (error) {
            const known = error instanceof APIError && error.body?.code?.startsWith('NOTIFICATION_')
            if (!known) ctx.logger.error('Notification recipient processing failed', { userId })
            outcomes.push({
                kind: 'done',
                result: {
                    userId,
                    status: 'failed',
                    error: {
                        code: known ? error.body!.code! : 'NOTIFICATION_SEND_FAILED',
                        message: known ? error.body!.message! : 'Recipient processing failed; retry this user ID',
                    },
                },
            })
        }
    }

    const deferred = outcomes.filter((item) => item.kind === 'deferred')
    const deferredResults = new Map<string, RecipientResult<F, K>>()
    if (deferred.length > 0 && afterCreate) {
        const createdIds = deferred.map((item) => item.userId)
        let afterContextError: unknown
        let hasAfterContextError = false
        try {
            const loaded = await loadRelatedBatch(createdIds)
            accountsByUserId = loaded.accounts
            sessionsByUserId = loaded.sessions
        } catch (error) {
            afterContextError = error
            hasAfterContextError = true
        }
        for (const item of deferred) {
            if (hasAfterContextError) {
                ctx.logger.error('Notification after hook context failed')
                await reportHookError(ctx, options.onHookError, {
                    operation: 'create',
                    id: item.notification.id,
                    userId: item.userId,
                    hook: 'create.after',
                    error: afterContextError,
                })
                deferredResults.set(item.userId, {
                    userId: item.userId,
                    status: 'created',
                    notification: item.notification,
                    hooks: { status: 'failed', failed: ['create.after'] },
                })
                continue
            }
            let hooks: NotificationHookResult
            try {
                const recipient = await loadRecipientContext(item.userId)
                hooks = await after(
                    ctx,
                    afterCreate,
                    {
                        operation: 'create',
                        session: actor.session,
                        headers: actor.headers,
                        userId: item.userId,
                        record: item.notification,
                        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- prepare validated this type and changes removes private/foreign fields.
                        changes: model.changes(input.notification) as NotificationChanges<F, K>,
                        recipient,
                        idempotencyKey: input.idempotencyKey,
                        previous: null,
                    },
                    'create.after',
                    options.onHookError,
                )
            } catch (error) {
                ctx.logger.error('Notification after hook context failed')
                await reportHookError(ctx, options.onHookError, {
                    operation: 'create',
                    id: item.notification.id,
                    userId: item.userId,
                    hook: 'create.after',
                    error,
                })
                hooks = { status: 'failed', failed: ['create.after'] }
            }
            deferredResults.set(item.userId, {
                userId: item.userId,
                status: 'created',
                notification: item.notification,
                hooks,
            })
        }
    }

    const results: RecipientResult<F, K>[] = outcomes.map((item) =>
        item.kind === 'done' ? item.result : deferredResults.get(item.userId)!,
    )
    const hasMore = ids.length > input.limit
    return { results, hasMore, nextCursor: hasMore ? ids[input.limit - 1]! : null }
}

async function sendOne<TContext, F extends NotificationFields, K extends NotificationTypes>(
    ctx: NotificationContext,
    options: NotificationOptions<TContext, F, K>,
    model: NotificationModel<F, K>,
    input: SendInput<TContext>,
    userId: string,
    actor: NotificationActor,
    existing: StoredNotification | null,
    prefetchedUser: RecipientData['user'] | null,
    loadRecipientContext: (userId: string) => Promise<RecipientContext<TContext>>,
    deferAfterHook: boolean,
    afterCreate: NonNullable<NotificationOptions<TContext, F, K>['hooks']>['create'] extends infer C
        ? C extends { after?: infer A }
            ? A
            : never
        : never,
): Promise<
    | { kind: 'done'; result: RecipientResult<F, K> }
    | { kind: 'deferred'; userId: string; notification: Notification<F, K> }
> {
    const where: Where[] = [
        { field: 'userId', value: userId },
        { field: 'idempotencyKey', value: input.idempotencyKey },
    ]
    let pendingRecipient: Promise<RecipientContext<TContext>> | undefined
    const getRecipient = () => (pendingRecipient ??= loadRecipientContext(userId))
    const event = async (row: StoredNotification | null): Promise<NotificationCreateContext<TContext, F, K>> => ({
        operation: 'create',
        session: actor.session,
        headers: actor.headers,
        userId,
        record: row ? await model.present(row) : null,
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- prepare validated this type and changes removes private/foreign fields.
        changes: model.changes(input.notification) as NotificationChanges<F, K>,
        recipient: await getRecipient(),
        idempotencyKey: input.idempotencyKey,
    })
    if (options.access?.create) await authorize(options.access.create, await event(existing))
    if (existing) return { kind: 'done', result: await duplicate(existing, input.contentHash, model) }
    // Check the recipient even when no application callback needs related data.
    if (!prefetchedUser)
        throw new APIError('NOT_FOUND', { code: 'NOTIFICATION_USER_NOT_FOUND', message: 'Recipient does not exist' })
    if (options.loadContext) await getRecipient()
    if (input.filter) {
        const matches = await input.filter(structuredClone(await getRecipient()))
        if (typeof matches !== 'boolean')
            throw new APIError('BAD_REQUEST', {
                code: 'NOTIFICATION_INVALID_FILTER_RESULT',
                message: 'The filter must return a boolean',
            })
        if (!matches) return { kind: 'done', result: { userId, status: 'skipped' } }
    }
    if (options.hooks?.create?.before)
        await before(options.hooks.create.before, { ...(await event(null)), previous: null })
    let created: StoredNotification
    try {
        created = await ctx.adapter.create<StoredNotification>({
            model: 'notification',
            data: {
                ...structuredClone(input.notification),
                contentHash: input.contentHash,
                userId,
                idempotencyKey: input.idempotencyKey,
                createdAt: new Date(),
                readAt: null,
                archivedAt: null,
            },
        })
    } catch (error) {
        if (isUniqueConstraintError(error)) {
            const winner = await ctx.adapter.findOne<StoredNotification>({ model: 'notification', where })
            if (winner) {
                if (options.access?.create) await authorize(options.access.create, await event(winner))
                return { kind: 'done', result: await duplicate(winner, input.contentHash, model) }
            }
        }
        throw error
    }
    const notification = await model.present(created)
    if (deferAfterHook) return { kind: 'deferred', userId, notification }
    let hooks: NotificationHookResult = { status: 'skipped', failed: [] }
    if (afterCreate) {
        hooks = await after(
            ctx,
            afterCreate,
            {
                ...(await event(null)),
                record: notification,
                previous: null,
            },
            'create.after',
            options.onHookError,
        )
    }
    return { kind: 'done', result: { userId, status: 'created', notification, hooks } }
}
async function duplicate<F extends NotificationFields, K extends NotificationTypes>(
    existing: StoredNotification,
    contentHash: string,
    model: NotificationModel<F, K>,
): Promise<RecipientResult<F, K>> {
    if (existing.contentHash !== contentHash)
        throw new APIError('CONFLICT', {
            code: 'NOTIFICATION_IDEMPOTENCY_CONFLICT',
            message:
                'This recipient and key identify different content or a legacy record without a content fingerprint',
        })
    return {
        userId: existing.userId,
        status: 'duplicate',
        notification: await model.present(existing),
        hooks: { status: 'skipped', failed: [] },
    }
}
export async function setState<TContext, F extends NotificationFields, K extends NotificationTypes>(
    ctx: NotificationContext,
    options: NotificationOptions<TContext, F, K>,
    model: NotificationModel<F, K>,
    userId: string,
    id: string,
    field: 'readAt' | 'archivedAt',
    value: boolean,
    conditions: Where[] = [],
    actor: NotificationActor = serverActor(),
    prefetched?: StoredNotification,
) {
    // Filters guard selection and the write; the saved state may no longer match them.
    const where: Where[] = [
        { field: 'id', value: id },
        { field: 'userId', value: userId },
    ]
    const previous =
        prefetched ??
        (await ctx.adapter.findOne<StoredNotification>({
            model: 'notification',
            where: [...where, ...conditions],
        }))
    if (!previous)
        throw new APIError('NOT_FOUND', { code: 'NOTIFICATION_NOT_FOUND', message: 'Notification not found' })
    const record = await model.present(previous)
    const timestamp = value ? new Date() : null
    const apply = async <O extends 'setRead' | 'setArchived'>(
        operation: O,
        changes: NotificationMutationContext<F, K, O>['changes'],
        policy: ((event: NotificationMutationContext<F, K, O>) => boolean | Promise<boolean>) | undefined,
        lifecycle:
            | NotificationLifecycle<NotificationMutationContext<F, K, O> & { previous: typeof record }>
            | undefined,
    ): Promise<{ notification: Notification<F, K>; changed: boolean; hooks: NotificationHookResult }> => {
        const event = {
            operation,
            changes,
            record,
            userId,
            headers: actor.headers,
            session: actor.session,
            previous: record,
        }
        await authorize(policy, event, actor.managed)
        if ((previous[field] !== null) === value) {
            return { notification: record, changed: false, hooks: { status: 'skipped', failed: [] } }
        }
        await before(lifecycle?.before, event)
        const changed = await ctx.adapter.updateMany({
            model: 'notification',
            where: [...where, ...conditions, { field, operator: value ? 'eq' : 'ne', value: null }],
            update: { [field]: timestamp },
        })
        if (changed > 0) {
            const updated = await model.present({ ...previous, [field]: timestamp })
            const hooks = await after(
                ctx,
                lifecycle?.after,
                { ...event, record: updated },
                `${operation}.after`,
                options.onHookError,
            )
            return { notification: updated, changed: true, hooks }
        }
        const row = await ctx.adapter.findOne<StoredNotification>({ model: 'notification', where })
        if (!row) throw new APIError('NOT_FOUND', { code: 'NOTIFICATION_NOT_FOUND', message: 'Notification not found' })
        return { notification: await model.present(row), changed: false, hooks: { status: 'skipped', failed: [] } }
    }
    return field === 'readAt'
        ? apply('setRead', { readAt: timestamp }, options.access?.setRead, options.hooks?.setRead)
        : apply('setArchived', { archivedAt: timestamp }, options.access?.setArchived, options.hooks?.setArchived)
}
export async function deleteRecord<TContext, F extends NotificationFields, K extends NotificationTypes>(
    ctx: NotificationContext,
    options: NotificationOptions<TContext, F, K>,
    model: NotificationModel<F, K>,
    userId: string,
    id: string,
    conditions: Where[] = [],
    actor: NotificationActor = serverActor(),
    prefetched?: StoredNotification,
) {
    const where: Where[] = [{ field: 'id', value: id }, { field: 'userId', value: userId }, ...conditions]
    const row = prefetched ?? (await ctx.adapter.findOne<StoredNotification>({ model: 'notification', where }))
    if (!row) return { deleted: false, hooks: { status: 'skipped', failed: [] } satisfies NotificationHookResult }
    const record = await model.present(row)
    const event: NotificationMutationContext<F, K, 'delete'> & { previous: typeof record } = {
        operation: 'delete',
        record,
        previous: record,
        changes: {},
        userId,
        session: actor.session,
        headers: actor.headers,
    }
    await authorize(options.access?.delete, event, actor.managed)
    await before(options.hooks?.delete?.before, event)
    const deleted = (await ctx.adapter.deleteMany({ model: 'notification', where })) > 0
    const hooks: NotificationHookResult = deleted
        ? await after(ctx, options.hooks?.delete?.after, event, 'delete.after', options.onHookError)
        : { status: 'skipped', failed: [] }
    return { deleted, hooks }
}
