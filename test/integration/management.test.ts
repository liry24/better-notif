import { afterEach, expect, it, vi } from 'vite-plus/test'

import { content, setup } from '../utils'

const cleanups: (() => void)[] = []
afterEach(() => {
    for (const close of cleanups.splice(0)) close()
})

it.each(['read', 'archived'] as const)(
    'returns persisted %s state and runs after hooks when leaving a filter',
    async (field) => {
        const before = vi.fn<() => void>()
        const after = vi.fn<() => void>()
        const app = await setup({
            hooks: { setRead: { before, after }, setArchived: { before, after } },
        })
        cleanups.push(app.close)
        const owner = await app.user()
        const foreign = await app.user()
        const sent = await app.auth.api.sendNotification({
            body: { recipients: [owner.id, foreign.id], idempotencyKey: 'filtered-state', notification: content },
        })
        const row = sent.results.find((result) => result.userId === owner.id)!
        if (row.status !== 'created') throw new Error('Expected created notification')
        const id = row.notification.id
        const timestamp = expect.any(Date)
        for (const value of [true, false]) {
            const filter =
                field === 'read'
                    ? { read: value ? ('unread' as const) : ('read' as const) }
                    : { archived: value ? ('unarchived' as const) : ('archived' as const) }
            const target = { userIds: [owner.id], filter }
            const result =
                field === 'read'
                    ? await app.auth.api.setUserNotificationsRead({ body: { ...target, read: value } })
                    : await app.auth.api.setUserNotificationsArchived({ body: { ...target, archived: value } })
            const state = { [field + 'At']: value ? timestamp : null }
            expect(result.results).toEqual([
                {
                    id,
                    status: 'updated',
                    hooks: { status: 'completed', failed: [] },
                    notification: expect.objectContaining(state),
                },
            ])
            expect(after).toHaveBeenLastCalledWith(
                expect.objectContaining({
                    record: expect.objectContaining(state),
                    previous: expect.objectContaining({ [field + 'At']: value ? null : timestamp }),
                }),
            )
            const repeat =
                field === 'read'
                    ? await app.auth.api.setUserNotificationsRead({ body: { ...target, ids: [id], read: value } })
                    : await app.auth.api.setUserNotificationsArchived({
                          body: { ...target, ids: [id], archived: value },
                      })
            expect(repeat.results).toEqual([{ id, status: 'not_found' }])
        }
        expect(before).toHaveBeenCalledTimes(2)
        expect(after).toHaveBeenCalledTimes(2)
        expect(
            (await app.auth.api.listUserNotifications({ query: { userIds: [foreign.id] } })).notifications[0],
        ).toMatchObject({ readAt: null, archivedAt: null })
    },
)

it('rechecks management filters at the write and skips after hooks when the record no longer matches', async () => {
    const before = vi.fn<() => Promise<void>>()
    const after = vi.fn<() => void>()
    const app = await setup({ hooks: { setRead: { before, after } } })
    cleanups.push(app.close)
    const owner = await app.user()
    const sent = await app.auth.api.sendNotification({
        body: { recipients: [owner.id], idempotencyKey: 'filter-race', notification: content },
    })
    const row = sent.results[0]!
    if (row.status !== 'created') throw new Error('Expected created notification')
    before.mockImplementation(async () => {
        await app.ctx.adapter.update({
            model: 'notification',
            where: [{ field: 'id', value: row.notification.id }],
            update: { archivedAt: new Date() },
        })
    })
    const result = await app.auth.api.setUserNotificationsRead({
        body: { userIds: [owner.id], filter: { read: 'unread', archived: 'unarchived' }, read: true },
    })
    expect(result.results).toEqual([
        {
            id: row.notification.id,
            status: 'unchanged',
            hooks: { status: 'skipped', failed: [] },
            notification: expect.objectContaining({ readAt: null, archivedAt: expect.any(Date) }),
        },
    ])
    expect(before).toHaveBeenCalledTimes(1)
    expect(after).not.toHaveBeenCalled()
})

it('scopes every client operation to its session and permits explicit trusted server targets', async () => {
    const readHook = vi.fn<() => void>()
    const app = await setup({ hooks: { setRead: { after: readHook } } })
    cleanups.push(app.close)
    const a = await app.user()
    const b = await app.user()
    const sent = await app.auth.api.sendNotification({
        body: { recipients: [a.id, b.id], idempotencyKey: 'owned', notification: content },
    })
    const aRow = sent.results.find((r) => r.userId === a.id)!
    const bRow = sent.results.find((r) => r.userId === b.id)!
    if (aRow.status !== 'created' || bRow.status !== 'created') throw new Error('Expected created notifications')
    const ids = [aRow.notification.id, bRow.notification.id, 'missing']
    for (const [path, field] of [
        ['set-read-many', 'read'],
        ['set-archived-many', 'archived'],
    ] as const) {
        expect((await app.request(`/notification/${path}`, new Headers(), { ids, [field]: true })).status).toBe(401)
        const response = await app.request(`/notification/${path}`, a.headers, { ids, [field]: true })
        expect(response.status).toBe(200)
        const result = (await response.json()) as { results: { id: string; status: string }[] }
        expect(result.results.find((r) => r.id === bRow.notification.id)?.status).toBe('not_found')
        expect(result.results.find((r) => r.id === 'missing')?.status).toBe('not_found')
        expect(
            (await app.request(`/notification/${path}`, a.headers, { ids, userIds: 'all', [field]: true })).status,
        ).toBe(400)
    }
    expect(
        (await app.auth.api.listNotifications({ headers: a.headers, query: { archived: 'all' } })).notifications.map(
            (n) => n.userId,
        ),
    ).toEqual([a.id])
    let bList = await app.auth.api.listUserNotifications({ query: { userIds: [b.id] } })
    expect(bList.notifications[0]).toMatchObject({ readAt: null, archivedAt: null })
    const changed = await app.auth.api.setUserNotificationsRead({ body: { userIds: [b.id], read: true } })
    expect(changed.results[0]?.status).toBe('updated')
    expect(
        (await app.auth.api.setUserNotificationsRead({ body: { userIds: [b.id], read: true } })).results[0]?.status,
    ).toBe('unchanged')
    expect(readHook).toHaveBeenCalledTimes(2)
    await app.auth.api.setUserNotificationsRead({ body: { userIds: [b.id], read: false } })
    expect(await app.auth.api.getUserUnreadNotificationCount({ query: { userIds: [b.id] } })).toEqual({ count: 1 })
    expect((await app.request('/notification/delete', a.headers, { id: bRow.notification.id })).status).toBe(200)
    bList = await app.auth.api.listUserNotifications({ query: { userIds: [b.id] } })
    expect(bList.notifications).toHaveLength(1)
    const removed = await app.auth.api.deleteNotifications({ headers: a.headers, body: { ids } })
    expect(removed.results.find((r) => r.id === aRow.notification.id)?.status).toBe('deleted')
    expect(removed.results.find((r) => r.id === bRow.notification.id)?.status).toBe('not_found')
    expect((await app.auth.api.listUserNotifications({ query: { userIds: 'all' } })).notifications).toHaveLength(1)
    expect((await app.auth.api.deleteUserNotifications({ body: { userIds: [b.id] } })).results[0]?.status).toBe(
        'deleted',
    )
    expect(await app.ctx.adapter.count({ model: 'notification' })).toBe(0)
})

it('keeps server maintenance off HTTP and requires explicit bounded targets', async () => {
    const app = await setup()
    cleanups.push(app.close)
    const user = await app.user()
    for (const name of [
        'listUserNotifications',
        'getUserUnreadNotificationCount',
        'setUserNotificationsRead',
        'setUserNotificationsArchived',
        'deleteUserNotifications',
    ] as const) {
        expect(app.auth.api[name].path).toBeFalsy()
        const path = name.replace(/[A-Z]/gu, (char) => `-${char.toLowerCase()}`)
        for (const prefix of ['/', '/notification/']) {
            expect(
                (await app.request(prefix + path, user.headers, { userIds: 'all', read: true, archived: true })).status,
            ).toBe(404)
            expect((await app.request(prefix + path, user.headers)).status).toBe(404)
        }
    }
    for (const body of [
        {},
        { userIds: [] },
        { userIds: 'all', limit: 101 },
        { userIds: 'all', ids: [] },
        { userIds: 'all', filter: { arbitrary: true } },
    ]) {
        await expect(app.auth.api.deleteUserNotifications({ body: body as never })).rejects.toBeDefined()
    }
})

it('bounds bulk processing, preserves cursor progress through deletions, and retries partial failures', async () => {
    const app = await setup()
    cleanups.push(app.close)
    const user = await app.user()
    for (let n = 0; n < 105; n++) {
        await app.ctx.adapter.create({
            model: 'notification',
            data: {
                ...content,
                userId: user.id,
                idempotencyKey: `seed-${n}`,
                createdAt: new Date('2026-01-01'),
                readAt: null,
                archivedAt: new Date(),
            },
        })
    }
    const target = {
        userIds: [user.id],
        filter: { archived: 'archived' as const, createdBefore: new Date('2026-02-01') },
    }
    const spy = vi.spyOn(app.ctx.adapter, 'deleteMany').mockRejectedValueOnce(new Error('private database detail'))
    const first = await app.auth.api.deleteUserNotifications({ body: target })
    expect(first.results).toHaveLength(100)
    expect(first.hasMore).toBe(true)
    const failed = first.results.find((r) => r.status === 'failed')!
    expect(failed).toMatchObject({
        error: { code: 'NOTIFICATION_MUTATION_FAILED', message: 'Notification operation failed; retry this ID' },
    })
    spy.mockRestore()
    const second = await app.auth.api.deleteUserNotifications({ body: { ...target, cursor: first.nextCursor! } })
    expect(second.results).toHaveLength(5)
    expect(second.nextCursor).toBeNull()
    expect(
        (await app.auth.api.deleteUserNotifications({ body: { ...target, ids: [failed.id, failed.id] } })).results,
    ).toHaveLength(1)
    expect(await app.ctx.adapter.count({ model: 'notification' })).toBe(0)
})

it('physically deletes records and allows the same idempotency key to create again', async () => {
    const hook = vi.fn<() => void>()
    const app = await setup({ hooks: { create: { after: hook } } })
    cleanups.push(app.close)
    const user = await app.user()
    const body = { recipients: [user.id], idempotencyKey: 'reuse', notification: content }
    const result = (await app.auth.api.sendNotification({ body })).results[0]!
    if (result.status !== 'created') throw new Error('Expected created notification')
    await app.auth.api.deleteNotification({ headers: user.headers, body: { id: result.notification.id } })
    expect(await app.ctx.adapter.count({ model: 'notification' })).toBe(0)
    expect((await app.auth.api.sendNotification({ body })).results[0]?.status).toBe('created')
    expect(hook).toHaveBeenCalledTimes(2)
})

it('batch-prefetches rows for mutateNotifications with and without explicit ids without N+1 findOne queries', async () => {
    const app = await setup()
    cleanups.push(app.close)
    const user = await app.user()
    const ids: string[] = []
    for (let i = 0; i < 20; i++) {
        const res = await app.auth.api.sendNotification({
            body: { recipients: [user.id], idempotencyKey: `m-${i}`, notification: content },
        })
        const item = res.results[0]!
        if (item.status !== 'created') throw new Error('Expected created')
        ids.push(item.notification.id)
    }

    const findManySpy = vi.spyOn(app.ctx.adapter, 'findMany')
    const findOneSpy = vi.spyOn(app.ctx.adapter, 'findOne')
    const updateManySpy = vi.spyOn(app.ctx.adapter, 'updateMany')
    const deleteManySpy = vi.spyOn(app.ctx.adapter, 'deleteMany')

    const readRes = await app.auth.api.setNotificationsRead({
        headers: user.headers,
        body: { ids: [...ids, 'missing-id'], read: true },
    })
    expect(readRes.results).toHaveLength(21)
    expect(readRes.results.filter((r) => r.status === 'updated')).toHaveLength(20)
    expect(readRes.results.filter((r) => r.status === 'not_found')).toHaveLength(1)
    expect(findManySpy.mock.calls.filter(([query]) => query.model === 'notification')).toHaveLength(1)
    expect(findOneSpy.mock.calls.filter(([query]) => query.model === 'notification')).toHaveLength(0)
    expect(updateManySpy.mock.calls.filter(([query]) => query.model === 'notification')).toHaveLength(20)

    findManySpy.mockClear()
    findOneSpy.mockClear()
    deleteManySpy.mockClear()

    const delRes = await app.auth.api.deleteUserNotifications({
        body: { userIds: [user.id] },
    })
    expect(delRes.results).toHaveLength(20)
    expect(delRes.results.every((r) => r.status === 'deleted')).toBe(true)
    expect(findManySpy.mock.calls.filter(([query]) => query.model === 'notification')).toHaveLength(1)
    expect(findOneSpy.mock.calls.filter(([query]) => query.model === 'notification')).toHaveLength(0)
    expect(deleteManySpy.mock.calls.filter(([query]) => query.model === 'notification')).toHaveLength(20)
})

it('reports not_found instead of failed when a notification is deleted concurrently after batch prefetch', async () => {
    const app = await setup()
    cleanups.push(app.close)
    const user = await app.user()
    const sent = await app.auth.api.sendNotification({
        body: { recipients: [user.id], idempotencyKey: 'concurrent-del', notification: content },
    })
    const created = sent.results[0]!
    if (created.status !== 'created') throw new Error('Expected created notification')

    const origUpdateMany = app.ctx.adapter.updateMany.bind(app.ctx.adapter)
    const spy = vi.spyOn(app.ctx.adapter, 'updateMany').mockImplementationOnce(async (query) => {
        app.database.prepare('DELETE FROM notification WHERE id = ?').run(created.notification.id)
        return origUpdateMany(query)
    })

    const result = await app.auth.api.setNotificationsRead({
        headers: user.headers,
        body: { ids: [created.notification.id], read: true },
    })
    spy.mockRestore()
    expect(result.results).toEqual([{ id: created.notification.id, status: 'not_found' }])
})
