import { APIError } from 'better-auth/api'
import { afterEach, expect, it, vi } from 'vite-plus/test'

import { allowAllScope, isCurrentNotification, scopeIn } from '../../packages/better-notif/src/index'
import { setup } from '../utils'
const cleanups: (() => void)[] = []
afterEach(() => {
    for (const close of cleanups.splice(0)) close()
})

it('separates Boolean create access from lifecycle hooks and rechecks duplicates', async () => {
    let allowed = true
    const access = vi.fn<() => boolean>(() => allowed)
    const before = vi.fn<(event: { changes: { type: string } }) => void>(
        ({ changes }: { changes: { type: string } }) => {
            changes.type = 'callback mutation'
        },
    )
    const after = vi.fn<(event: unknown) => void>()
    const app = await setup({ access: { create: access }, hooks: { create: { before, after } } })
    cleanups.push(app.close)
    const user = await app.user()
    const body = {
        recipients: [user.id],
        idempotencyKey: 'creation',
        notification: { type: 'event' },
    }
    expect((await app.auth.api.sendNotification({ body })).results[0]).toMatchObject({
        status: 'created',
        notification: { type: 'event' },
        hooks: { status: 'completed', failed: [] },
    })
    expect((await app.auth.api.sendNotification({ body })).results[0]?.status).toBe('duplicate')
    allowed = false
    expect((await app.auth.api.sendNotification({ body })).results[0]).toMatchObject({
        status: 'failed',
        error: { code: 'NOTIFICATION_ACCESS_DENIED' },
    })
    expect(access).toHaveBeenCalledTimes(3)
    expect(before).toHaveBeenCalledTimes(1)
    expect(after).toHaveBeenCalledTimes(1)
    expect(await app.ctx.adapter.count({ model: 'notification' })).toBe(1)
})

it('fails closed for missing/invalid policy results and does not interpret lifecycle false as access', async () => {
    const app = await setup({ access: { create: (() => undefined) as never } })
    cleanups.push(app.close)
    const user = await app.user()
    const body = {
        recipients: [user.id],
        idempotencyKey: 'invalid-policy',
        notification: { type: 'event' },
    }
    expect((await app.auth.api.sendNotification({ body })).results[0]).toMatchObject({
        status: 'failed',
        error: { code: 'NOTIFICATION_ACCESS_DENIED' },
    })
    const invalid = await setup({ hooks: { create: { before: (() => false) as never } } })
    cleanups.push(invalid.close)
    const other = await invalid.user()
    expect(
        (await invalid.auth.api.sendNotification({ body: { ...body, recipients: [other.id] } })).results[0],
    ).toMatchObject({ status: 'failed', error: { code: 'NOTIFICATION_HOOK_FAILED' } })
    expect(await invalid.ctx.adapter.count({ model: 'notification' })).toBe(0)
})

it('uses owner-scoped Boolean access for direct/bulk writes, no-ops, and trusted maintenance', async () => {
    let allowed = true
    const access = vi.fn<(event: { record: { userId: string }; session: { user: { id: string } } | null }) => boolean>(
        ({ record, session }: { record: { userId: string }; session: { user: { id: string } } | null }) =>
            allowed && record.userId === session?.user.id,
    )
    const before = vi.fn<(event: unknown) => void>(),
        after = vi.fn<(event: unknown) => void>()
    const app = await setup({
        access: { setRead: access, setArchived: access, delete: access },
        hooks: { setRead: { before, after }, setArchived: { before, after }, delete: { before, after } },
    })
    cleanups.push(app.close)
    const owner = await app.user(),
        foreign = await app.user()
    const sent = await app.auth.api.sendNotification({
        body: {
            recipients: [owner.id, foreign.id],
            idempotencyKey: 'state',
            notification: { type: 'event' },
        },
    })
    const own = sent.results.find((row) => row.userId === owner.id)!,
        other = sent.results.find((row) => row.userId === foreign.id)!
    if (own.status !== 'created' || other.status !== 'created') throw new Error('Fixture send failed')
    const id = own.notification.id
    await app.auth.api.setNotificationRead({ headers: owner.headers, body: { id, read: true } })
    await app.auth.api.setNotificationRead({ headers: owner.headers, body: { id, read: true } })
    expect(before).toHaveBeenCalledTimes(1)
    expect(after).toHaveBeenCalledTimes(1)
    expect(access).toHaveBeenCalledTimes(2)
    allowed = false
    await expect(
        app.auth.api.setNotificationRead({ headers: owner.headers, body: { id, read: true } }),
    ).rejects.toMatchObject({ body: { code: 'NOTIFICATION_ACCESS_DENIED' } })
    await expect(
        app.auth.api.setNotificationArchived({ headers: owner.headers, body: { id, archived: true } }),
    ).rejects.toMatchObject({ body: { code: 'NOTIFICATION_ACCESS_DENIED' } })
    await expect(app.auth.api.deleteNotification({ headers: owner.headers, body: { id } })).rejects.toMatchObject({
        body: { code: 'NOTIFICATION_ACCESS_DENIED' },
    })
    const calls = access.mock.calls.length
    const batch = await app.auth.api.setNotificationsArchived({
        headers: owner.headers,
        body: { ids: [id, other.notification.id], archived: true },
    })
    expect(batch.results.find((row) => row.id === id)).toMatchObject({
        status: 'failed',
        error: { code: 'NOTIFICATION_ACCESS_DENIED' },
    })
    expect(batch.results.find((row) => row.id === other.notification.id)).toMatchObject({ status: 'not_found' })
    expect(access).toHaveBeenCalledTimes(calls + 1)
    const response = await app.request('/notification/set-read-many', owner.headers, { ids: [id], read: false })
    expect(response.status).toBe(200)
    expect((await response.json()).results[0]).toMatchObject({
        status: 'failed',
        error: { code: 'NOTIFICATION_ACCESS_DENIED' },
    })
    const maintained = await app.auth.api.setUserNotificationsArchived({
        body: { userIds: [owner.id], ids: [id], archived: true },
    })
    expect(maintained.results[0]).toMatchObject({ status: 'updated', hooks: { status: 'completed', failed: [] } })
    expect(before).toHaveBeenCalledTimes(2)
    expect(after.mock.calls.at(-1)?.[0]).toMatchObject({
        session: null,
        operation: 'setArchived',
        record: { archivedAt: expect.any(Date) },
        previous: { archivedAt: null },
    })
    expect(
        (await app.auth.api.deleteUserNotifications({ body: { userIds: [owner.id], ids: [id] } })).results[0],
    ).toMatchObject({ status: 'deleted', hooks: { status: 'completed', failed: [] } })
})

it('applies declarative list access before pagination and counting without escaping ownership', async () => {
    const app = await setup({
        fields: { category: { type: 'string' } },
        list: { filters: ['category'] },
        access: {
            list: ({ session }) => ({
                where: [
                    { field: 'category', value: 'visible' },
                    { field: 'userId', value: session!.user.id },
                ],
            }),
        },
    })
    cleanups.push(app.close)
    const owner = await app.user(),
        foreign = await app.user()
    for (let index = 0; index < 105; index++)
        await app.auth.api.sendNotification({
            body: {
                recipients: [owner.id, foreign.id],
                idempotencyKey: `list-${index}`,
                notification: { type: 'event', category: index < 3 ? 'visible' : 'hidden' },
            },
        })
    const first = await app.auth.api.listNotifications({ headers: owner.headers, query: { limit: 2 } })
    expect(first.total).toBe(3)
    expect(first.notifications).toHaveLength(2)
    expect(first.notifications.every((row) => row.userId === owner.id && row.category === 'visible')).toBe(true)
    const next = await app.auth.api.listNotifications({
        headers: owner.headers,
        query: { limit: 2, cursor: first.nextCursor! },
    })
    expect(next.notifications).toHaveLength(1)
    expect(next.total).toBe(3)
    expect((await app.auth.api.getUnreadNotificationCount({ headers: owner.headers, query: {} })).count).toBe(3)
    expect(
        (await app.auth.api.listNotifications({ headers: owner.headers, query: { fields: { category: 'hidden' } } }))
            .total,
    ).toBe(0)
})

it('rejects false, undefined, invalid, and OR list scopes for both HTTP list and count', async () => {
    let scope: unknown = false
    const app = await setup({ access: { list: (() => scope) as never } })
    cleanups.push(app.close)
    const user = await app.user()
    for (scope of [
        false,
        undefined,
        true,
        { where: [{ field: 'userId', value: user.id, connector: 'OR' }] },
        { where: [{ field: 'unknown', value: 'x' }] },
        { where: [{ field: 'createdAt', operator: 'in', value: [new Date()] }] },
    ]) {
        expect((await app.request('/notification/list', user.headers)).status).toBe(403)
        expect((await app.request('/notification/unread-count', user.headers)).status).toBe(403)
    }
})

it('blocks failed before hooks and keeps successful writes when after hooks fail', async () => {
    let failBefore = false
    const before = vi.fn<() => void>(() => {
        if (failBefore) throw new Error('private before error')
    })
    const after = vi.fn<() => void>(() => {
        throw new Error('private after error')
    })
    const app = await setup({
        hooks: { create: { before, after }, setRead: { before, after }, delete: { before, after } },
    })
    cleanups.push(app.close)
    const user = await app.user()
    const body = { recipients: [user.id], idempotencyKey: 'hooks', notification: { type: 'event' } }
    const sent = (await app.auth.api.sendNotification({ body })).results[0]!
    expect(sent).toMatchObject({ status: 'created', hooks: { status: 'failed', failed: ['create.after'] } })
    if (sent.status !== 'created') throw new Error('Fixture send failed')
    const id = sent.notification.id
    failBefore = true
    await expect(
        app.auth.api.setNotificationRead({ headers: user.headers, body: { id, read: true } }),
    ).rejects.toMatchObject({ body: { code: 'NOTIFICATION_HOOK_FAILED' } })
    await expect(app.auth.api.deleteNotification({ headers: user.headers, body: { id } })).rejects.toMatchObject({
        body: { code: 'NOTIFICATION_HOOK_FAILED' },
    })
    expect(
        (await app.auth.api.listNotifications({ headers: user.headers, query: {} })).notifications[0]?.readAt,
    ).toBeNull()
    expect((await app.auth.api.sendNotification({ body })).results[0]?.status).toBe('duplicate')
    failBefore = false
    expect(await app.auth.api.setNotificationRead({ headers: user.headers, body: { id, read: true } })).toMatchObject({
        changed: true,
        hooks: { status: 'failed', failed: ['setRead.after'] },
    })
    expect(await app.auth.api.setNotificationRead({ headers: user.headers, body: { id, read: true } })).toMatchObject({
        changed: false,
        hooks: { status: 'skipped', failed: [] },
    })
    expect(await app.auth.api.deleteNotification({ headers: user.headers, body: { id } })).toMatchObject({
        deleted: true,
        hooks: { status: 'failed', failed: ['delete.after'] },
    })
    expect(await app.ctx.adapter.count({ model: 'notification' })).toBe(0)
    expect(after).toHaveBeenCalledTimes(3)
})

it('rechecks create access when a concurrent insert wins the idempotency constraint', async () => {
    let allowed = true
    const access = vi.fn<() => boolean>(() => allowed),
        after = vi.fn<(event: unknown) => void>()
    const app = await setup({ access: { create: access }, hooks: { create: { after } } })
    cleanups.push(app.close)
    const user = await app.user()
    const create = app.ctx.adapter.create.bind(app.ctx.adapter)
    vi.spyOn(app.ctx.adapter, 'create').mockImplementationOnce(async (input) => {
        await create(input)
        allowed = false
        throw new Error('Simulated unique winner')
    })
    const sent = await app.auth.api.sendNotification({
        body: { recipients: [user.id], idempotencyKey: 'race', notification: { type: 'event' } },
    })
    expect(sent.results[0]).toMatchObject({ status: 'failed', error: { code: 'NOTIFICATION_ACCESS_DENIED' } })
    expect(access).toHaveBeenCalledTimes(2)
    expect(after).not.toHaveBeenCalled()
    expect(await app.ctx.adapter.count({ model: 'notification' })).toBe(1)
})

it('reports list/count after failures separately from successful reads and blocks before failures', async () => {
    let block = false
    const before = vi.fn<() => void>(() => {
        if (block) throw new Error('private before detail')
    })
    const after = vi.fn<() => void>(() => {
        throw new Error('private after detail')
    })
    const app = await setup({ hooks: { list: { before, after } } })
    cleanups.push(app.close)
    const user = await app.user()
    await app.auth.api.sendNotification({
        body: { recipients: [user.id], idempotencyKey: 'read-hooks', notification: { type: 'event' } },
    })
    const list = await app.request('/notification/list', user.headers)
    expect(list.status).toBe(200)
    expect(await list.json()).toMatchObject({
        total: 1,
        hooks: { status: 'failed', failed: ['list.after'] },
        notifications: [{ type: 'event' }],
    })
    const count = await app.request('/notification/unread-count', user.headers)
    expect(count.status).toBe(200)
    expect(await count.json()).toEqual({ count: 1, hooks: { status: 'failed', failed: ['list.after'] } })
    block = true
    expect((await app.request('/notification/list', user.headers)).status).toBe(500)
    expect((await app.request('/notification/unread-count', user.headers)).status).toBe(500)
    expect(after).toHaveBeenCalledTimes(2)
    expect(await app.ctx.adapter.count({ model: 'notification' })).toBe(1)
})

it('rethrows APIError from access policies and before hooks, fails closed on non-APIError access errors, and invokes onHookError safely', async () => {
    const hookErrors: {
        operation: string
        id: string | null
        userId: string
        hook: string
        error: unknown
    }[] = []
    let throwInOnHookError = false
    let mode: 'ok' | 'api_access' | 'raw_access' | 'api_before' | 'raw_before' | 'bool_after' = 'ok'
    const app = await setup({
        access: {
            create: () => {
                if (mode === 'api_access')
                    throw new APIError('TOO_MANY_REQUESTS', {
                        code: 'NOTIFICATION_RATE_LIMITED',
                        message: 'Rate limited',
                    })
                if (mode === 'raw_access') throw new Error('unexpected policy crash')
                return true
            },
            list: () => {
                if (mode === 'api_access')
                    throw new APIError('FORBIDDEN', { code: 'CUSTOM_LIST_DENIED', message: 'Blocked list' })
                if (mode === 'raw_access') throw new Error('unexpected list crash')
                return { where: [] }
            },
            setRead: () => {
                if (mode === 'api_access')
                    throw new APIError('UNPROCESSABLE_ENTITY', { code: 'CUSTOM_POLICY', message: 'Custom policy' })
                if (mode === 'raw_access') throw new Error('unexpected read crash')
                return true
            },
            setArchived: () => {
                if (mode === 'raw_access') throw new Error('unexpected archive crash')
                return true
            },
            delete: () => {
                if (mode === 'api_access') throw new APIError('CONFLICT', { code: 'CUSTOM_DELETE', message: 'Locked' })
                return true
            },
        },
        hooks: {
            create: {
                before: () => {
                    if (mode === 'api_before')
                        throw new APIError('BAD_REQUEST', {
                            code: 'NOTIFICATION_REJECTED',
                            message: 'Rejected before create',
                        })
                    if (mode === 'raw_before') throw new Error('raw before error')
                },
                after: () => {
                    if (mode === 'bool_after') return false as unknown as void
                    throw new Error('create after boom')
                },
            },
            list: {
                before: () => {
                    if (mode === 'api_before')
                        throw new APIError('TOO_MANY_REQUESTS', { code: 'LIST_THROTTLED', message: 'Slow down' })
                    if (mode === 'raw_before') throw new Error('raw list before error')
                },
                after: () => {
                    return true as unknown as void
                },
            },
            setRead: {
                before: () => {
                    if (mode === 'api_before')
                        throw new APIError('BAD_REQUEST', { code: 'CUSTOM_BEFORE', message: 'Before blocked' })
                    if (mode === 'raw_before') throw new Error('raw read before error')
                },
                after: () => {
                    throw new Error('setRead after boom')
                },
            },
            setArchived: {
                after: () => {
                    throw new Error('setArchived after boom')
                },
            },
            delete: {
                after: () => {
                    throw new Error('delete after boom')
                },
            },
        },
        onHookError: async (event) => {
            hookErrors.push(event)
            if (throwInOnHookError) throw new Error('error reporter crashed')
        },
    })
    cleanups.push(app.close)
    const user = await app.user()

    const created = (
        await app.auth.api.sendNotification({
            body: { recipients: [user.id], idempotencyKey: 'hook-1', notification: { type: 'event' } },
        })
    ).results[0]!
    expect(created).toMatchObject({ status: 'created', hooks: { status: 'failed', failed: ['create.after'] } })
    if (created.status !== 'created') throw new Error('Expected created')
    const id = created.notification.id

    throwInOnHookError = true
    const listed = await app.auth.api.listNotifications({ headers: user.headers, query: {} })
    expect(listed.hooks).toEqual({ status: 'failed', failed: ['list.after'] })
    const readRes = await app.auth.api.setNotificationRead({ headers: user.headers, body: { id, read: true } })
    expect(readRes.hooks).toEqual({ status: 'failed', failed: ['setRead.after'] })
    const archivedRes = await app.auth.api.setNotificationArchived({
        headers: user.headers,
        body: { id, archived: true },
    })
    expect(archivedRes.hooks).toEqual({ status: 'failed', failed: ['setArchived.after'] })
    const deletedRes = await app.auth.api.deleteNotification({ headers: user.headers, body: { id } })
    expect(deletedRes).toEqual({ deleted: true, hooks: { status: 'failed', failed: ['delete.after'] } })

    expect(hookErrors).toHaveLength(5)
    expect(hookErrors[0]).toMatchObject({ operation: 'create', id, userId: user.id, hook: 'create.after' })
    expect(hookErrors[1]).toMatchObject({ operation: 'list', id: null, userId: user.id, hook: 'list.after' })
    expect(hookErrors[2]).toMatchObject({ operation: 'setRead', id, userId: user.id, hook: 'setRead.after' })
    expect(hookErrors[3]).toMatchObject({ operation: 'setArchived', id, userId: user.id, hook: 'setArchived.after' })
    expect(hookErrors[4]).toMatchObject({ operation: 'delete', id, userId: user.id, hook: 'delete.after' })
    expect(hookErrors[1]!.error).toBeInstanceOf(Error)

    throwInOnHookError = false
    mode = 'bool_after'
    const boolAfter = (
        await app.auth.api.sendNotification({
            body: { recipients: [user.id], idempotencyKey: 'hook-2', notification: { type: 'event' } },
        })
    ).results[0]!
    expect(boolAfter).toMatchObject({ status: 'created', hooks: { status: 'failed', failed: ['create.after'] } })
    if (boolAfter.status !== 'created') throw new Error('Expected created')
    const id2 = boolAfter.notification.id

    mode = 'api_access'
    expect(
        (
            await app.auth.api.sendNotification({
                body: {
                    recipients: [user.id],
                    idempotencyKey: 'hook-3',
                    notification: { type: 'event' },
                },
            })
        ).results[0],
    ).toMatchObject({ status: 'failed', error: { code: 'NOTIFICATION_RATE_LIMITED', message: 'Rate limited' } })
    expect((await app.request('/notification/list', user.headers)).status).toBe(403)
    expect(await (await app.request('/notification/list', user.headers)).json()).toMatchObject({
        code: 'CUSTOM_LIST_DENIED',
    })
    expect((await app.request('/notification/set-read', user.headers, { id: id2, read: true })).status).toBe(422)
    expect((await app.request('/notification/delete', user.headers, { id: id2 })).status).toBe(409)

    mode = 'raw_access'
    expect(
        (
            await app.auth.api.sendNotification({
                body: {
                    recipients: [user.id],
                    idempotencyKey: 'hook-4',
                    notification: { type: 'event' },
                },
            })
        ).results[0],
    ).toMatchObject({ status: 'failed', error: { code: 'NOTIFICATION_ACCESS_DENIED' } })
    expect((await app.request('/notification/list', user.headers)).status).toBe(403)
    expect((await app.request('/notification/set-read', user.headers, { id: id2, read: true })).status).toBe(403)
    expect((await app.request('/notification/set-archived', user.headers, { id: id2, archived: true })).status).toBe(
        403,
    )

    mode = 'api_before'
    expect(
        (
            await app.auth.api.sendNotification({
                body: {
                    recipients: [user.id],
                    idempotencyKey: 'hook-5',
                    notification: { type: 'event' },
                },
            })
        ).results[0],
    ).toMatchObject({ status: 'failed', error: { code: 'NOTIFICATION_REJECTED', message: 'Rejected before create' } })
    expect((await app.request('/notification/list', user.headers)).status).toBe(429)
    expect((await app.request('/notification/set-read', user.headers, { id: id2, read: true })).status).toBe(400)

    mode = 'raw_before'
    expect((await app.request('/notification/list', user.headers)).status).toBe(500)
    await expect(
        app.auth.api.setNotificationRead({ headers: user.headers, body: { id: id2, read: true } }),
    ).rejects.toMatchObject({ body: { code: 'NOTIFICATION_HOOK_FAILED' } })
})

it('supports allowAllScope and scopeIn in declarative list access', async () => {
    const allowApp = await setup({ access: { list: () => allowAllScope } })
    cleanups.push(allowApp.close)
    const allowUser = await allowApp.user()
    await allowApp.auth.api.sendNotification({
        body: { recipients: [allowUser.id], idempotencyKey: 'allow-1', notification: { type: 'event' } },
    })
    expect((await allowApp.auth.api.listNotifications({ headers: allowUser.headers, query: {} })).total).toBe(1)

    let allowedCategories: string[] = ['news', 'alerts', 'news']
    const scopeApp = await setup({
        fields: { category: { type: 'string' } },
        access: { list: () => scopeIn('category', allowedCategories) },
    })
    cleanups.push(scopeApp.close)
    const scopeUser = await scopeApp.user()
    for (const category of ['news', 'alerts', 'muted']) {
        await scopeApp.auth.api.sendNotification({
            body: {
                recipients: [scopeUser.id],
                idempotencyKey: `cat-${category}`,
                notification: { type: 'event', category },
            },
        })
    }
    const filtered = await scopeApp.auth.api.listNotifications({ headers: scopeUser.headers, query: {} })
    expect(filtered.total).toBe(2)
    expect(
        filtered.notifications
            .filter(isCurrentNotification)
            .map((n) => n.category)
            .toSorted((a, b) => a.localeCompare(b)),
    ).toEqual(['alerts', 'news'])

    allowedCategories = []
    expect((await scopeApp.request('/notification/list', scopeUser.headers)).status).toBe(403)
})
