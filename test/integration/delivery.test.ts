import { DatabaseSync } from 'node:sqlite'

import { betterAuth } from 'better-auth'
import { getMigrations } from 'better-auth/db/migration'
import { afterEach, expect, it, vi } from 'vite-plus/test'

import {
    drainSendNotification,
    iterateSendNotification,
    notification,
    type NotificationOptions,
} from '../../packages/better-notif/src/index'
import { content, setup } from '../utils'

const cleanups: (() => void)[] = []
afterEach(() => {
    for (const close of cleanups.splice(0)) close()
})

function countQueries<TContext>(app: Awaited<ReturnType<typeof setup<TContext>>>) {
    const counts = {
        findMany: 0,
        findOne: 0,
        create: 0,
        updateMany: 0,
        deleteMany: 0,
        sqlDataQueries: 0,
    }
    const byModel: Record<string, number> = {}
    const bump = (model: string) => {
        byModel[model] = (byModel[model] ?? 0) + 1
    }
    const origFindMany = app.ctx.adapter.findMany.bind(app.ctx.adapter)
    const origFindOne = app.ctx.adapter.findOne.bind(app.ctx.adapter)
    const origCreate = app.ctx.adapter.create.bind(app.ctx.adapter)
    const origUpdateMany = app.ctx.adapter.updateMany.bind(app.ctx.adapter)
    const origDeleteMany = app.ctx.adapter.deleteMany.bind(app.ctx.adapter)
    const origPrepare = app.database.prepare.bind(app.database)

    const spies = [
        vi.spyOn(app.ctx.adapter, 'findMany').mockImplementation((query) => {
            counts.findMany++
            bump(query.model)
            return origFindMany(query)
        }),
        vi.spyOn(app.ctx.adapter, 'findOne').mockImplementation((query) => {
            counts.findOne++
            bump(query.model)
            return origFindOne(query)
        }),
        vi.spyOn(app.ctx.adapter, 'create').mockImplementation((query) => {
            counts.create++
            bump(query.model)
            return origCreate(query)
        }),
        vi.spyOn(app.ctx.adapter, 'updateMany').mockImplementation((query) => {
            counts.updateMany++
            bump(query.model)
            return origUpdateMany(query)
        }),
        vi.spyOn(app.ctx.adapter, 'deleteMany').mockImplementation((query) => {
            counts.deleteMany++
            bump(query.model)
            return origDeleteMany(query)
        }),
        vi.spyOn(app.database, 'prepare').mockImplementation((sql) => {
            if (!/sqlite_schema|pragma_table_info/iu.test(sql)) counts.sqlDataQueries++
            return origPrepare(sql)
        }),
    ]
    return {
        counts,
        byModel,
        totalAdapter: () => counts.findMany + counts.findOne + counts.create + counts.updateMany + counts.deleteMany,
        reset: () => {
            counts.findMany = 0
            counts.findOne = 0
            counts.create = 0
            counts.updateMany = 0
            counts.deleteMany = 0
            counts.sqlDataQueries = 0
            for (const key of Object.keys(byModel)) delete byModel[key]
        },
        restore: () => {
            for (const spy of spies) spy.mockRestore()
        },
    }
}

async function seedUsers(
    app: {
        ctx: {
            internalAdapter: {
                linkAccount: (data: { userId: string; providerId: string; accountId: string }) => Promise<unknown>
                createSession: (userId: string) => Promise<unknown>
            }
        }
        createUser: (name?: string) => Promise<{ id: string }>
    },
    count: number,
    withRelations = false,
) {
    const ids: string[] = []
    for (let i = 0; i < count; i++) {
        const user = await app.createUser(`u-${i}`)
        ids.push(user.id)
        if (withRelations) {
            await app.ctx.internalAdapter.linkAccount({
                userId: user.id,
                providerId: 'credential',
                accountId: `acc-${i}`,
            })
            await app.ctx.internalAdapter.createSession(user.id)
        }
    }
    return ids
}

it('avoids N+1 queries on 100-recipient sends, duplicates, and supports recipient opt-out', async () => {
    const plainApp = await setup()
    cleanups.push(plainApp.close)
    const plainIds = await seedUsers(plainApp, 100)
    const plainMetrics = countQueries(plainApp)
    const plainRes = await plainApp.auth.api.sendNotification({
        body: { recipients: 'all', idempotencyKey: 'plain-100', notification: content },
    })
    expect(plainRes.results.filter((r) => r.status === 'created')).toHaveLength(100)
    expect(plainMetrics.totalAdapter()).toBe(102)
    expect(plainMetrics.counts.sqlDataQueries).toBe(102)
    expect(plainMetrics.counts.findMany).toBe(2)
    expect(plainMetrics.counts.findOne).toBe(0)
    expect(plainMetrics.counts.create).toBe(100)

    plainMetrics.reset()
    const dupRes = await plainApp.auth.api.sendNotification({
        body: { recipients: plainIds, idempotencyKey: 'plain-100', notification: content },
    })
    expect(dupRes.results.filter((r) => r.status === 'duplicate')).toHaveLength(100)
    expect(plainMetrics.totalAdapter()).toBe(1)
    expect(plainMetrics.counts.sqlDataQueries).toBe(1)
    expect(plainMetrics.byModel).toEqual({ notification: 1 })
    plainMetrics.restore()

    const callbackObserved = { accounts: 0, sessions: 0 }
    const cbApp = await setup({
        loadContext: ({ accounts, sessions }) => {
            callbackObserved.accounts += accounts.length
            callbackObserved.sessions += sessions.length
            return { ok: true }
        },
        access: { create: () => true },
        hooks: { create: { after: () => {} } },
    })
    cleanups.push(cbApp.close)
    await seedUsers(cbApp, 100, true)
    const cbMetrics = countQueries(cbApp)
    const cbRes = await cbApp.auth.api.sendNotification({
        body: { recipients: 'all', idempotencyKey: 'cb-100', notification: content },
    })
    expect(cbRes.results.filter((r) => r.status === 'created')).toHaveLength(100)
    expect(cbMetrics.totalAdapter()).toBe(104)
    expect(cbMetrics.counts.sqlDataQueries).toBe(104)
    expect(cbMetrics.byModel).toEqual({ user: 1, notification: 101, account: 1, session: 1 })
    expect(callbackObserved).toEqual({ accounts: 100, sessions: 100 })
    cbMetrics.restore()

    const optOutObserved: { accounts: number; sessions: number }[] = []
    const optOutApp = await setup({
        recipient: { accounts: false, sessions: false },
        loadContext: ({ accounts, sessions }) => {
            optOutObserved.push({ accounts: accounts.length, sessions: sessions.length })
            return { ok: true }
        },
        access: { create: () => true },
        hooks: { create: { after: () => {} } },
    })
    cleanups.push(optOutApp.close)
    await seedUsers(optOutApp, 100, true)
    const optOutMetrics = countQueries(optOutApp)
    const optOutRes = await optOutApp.auth.api.sendNotification({
        body: { recipients: 'all', idempotencyKey: 'optout-100', notification: content },
    })
    expect(optOutRes.results.filter((r) => r.status === 'created')).toHaveLength(100)
    expect(optOutMetrics.totalAdapter()).toBe(102)
    expect(optOutMetrics.counts.sqlDataQueries).toBe(102)
    expect(optOutMetrics.byModel).toEqual({ user: 1, notification: 101 })
    expect(optOutObserved).toHaveLength(100)
    expect(optOutObserved.every((entry) => entry.accounts === 0 && entry.sessions === 0)).toBe(true)
    optOutMetrics.restore()

    const afterOnlyAccounts: number[] = []
    const afterOnlyApp = await setup({
        hooks: {
            create: {
                after: ({ recipient }) => {
                    afterOnlyAccounts.push(recipient.accounts.length)
                },
            },
        },
    })
    cleanups.push(afterOnlyApp.close)
    await seedUsers(afterOnlyApp, 100, true)
    const afterMetrics = countQueries(afterOnlyApp)
    const afterRes = await afterOnlyApp.auth.api.sendNotification({
        body: { recipients: 'all', idempotencyKey: 'after-100', notification: content },
    })
    expect(afterRes.results.filter((r) => r.status === 'created')).toHaveLength(100)
    expect(afterMetrics.totalAdapter()).toBe(104)
    expect(afterOnlyAccounts).toHaveLength(100)
    expect(afterOnlyAccounts.every((n) => n === 1)).toBe(true)
    afterMetrics.restore()
})

it('respects selective recipient opt-outs and secondaryStorage session lookups', async () => {
    const accountsOnlyApp = await setup({
        recipient: { sessions: false },
        hooks: {
            create: {
                after: ({ recipient }) => {
                    expect(recipient.accounts).toHaveLength(1)
                    expect(recipient.sessions).toEqual([])
                },
            },
        },
    })
    cleanups.push(accountsOnlyApp.close)
    const ids = await seedUsers(accountsOnlyApp, 3, true)
    const m = countQueries(accountsOnlyApp)
    await accountsOnlyApp.auth.api.sendNotification({
        body: { recipients: ids, idempotencyKey: 'sel', notification: content },
    })
    expect(m.byModel.session).toBeUndefined()
    expect(m.byModel.account).toBe(1)
    m.restore()

    const db = new DatabaseSync(':memory:')
    cleanups.push(() => {
        if (db.isOpen) db.close()
    })
    const secondaryStore = new Map<string, string>()
    const seenSecondarySessions: number[] = []
    const auth = betterAuth({
        database: db,
        baseURL: 'http://localhost:3000',
        secret: 'secondary-storage-test-secret-over-thirty-two-chars',
        emailAndPassword: { enabled: true },
        secondaryStorage: {
            get: (key) => secondaryStore.get(key) ?? null,
            getAndDelete: (key) => {
                const value = secondaryStore.get(key) ?? null
                secondaryStore.delete(key)
                return value
            },
            increment: (key) => {
                const next = Number(secondaryStore.get(key) ?? '0') + 1
                secondaryStore.set(key, String(next))
                return next
            },
            set: (key, value) => {
                secondaryStore.set(key, value)
            },
            delete: (key) => {
                secondaryStore.delete(key)
            },
        },
        plugins: [
            notification({
                recipient: { accounts: false, sessions: true },
                loadContext: ({ accounts, sessions }) => {
                    seenSecondarySessions.push(sessions.length)
                    expect(accounts).toEqual([])
                    return true
                },
            }),
        ] as const,
        logger: { disabled: true },
    })
    await (await getMigrations(auth.options)).runMigrations()
    const ctx = await auth.$context
    const signedUp = await auth.api.signUpEmail({
        body: { email: 'sec@example.com', password: 'a-long-test-password', name: 'Sec' },
    })
    const listSpy = vi.spyOn(ctx.internalAdapter, 'listSessions')
    const sent = await auth.api.sendNotification({
        body: { recipients: [signedUp.user.id], idempotencyKey: 'sec-1', notification: content },
    })
    expect(sent.results[0]?.status).toBe('created')
    expect(listSpy).toHaveBeenCalledTimes(1)
    expect(seenSecondarySessions).toEqual([1])
})

it('paginates array and all-user deliveries via iterateSendNotification and drainSendNotification', async () => {
    let failAfterFor = new Set<string>()
    const hooks: NotificationOptions['hooks'] = {
        create: {
            after: ({ userId }) => {
                if (failAfterFor.has(userId)) throw new Error('after delivery failed')
            },
        },
    }
    const app = await setup({ hooks })
    cleanups.push(app.close)
    const ids = await seedUsers(app, 230)
    const sorted = [...ids].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    failAfterFor = new Set([sorted[0]!, sorted[105]!])

    const pages: { count: number; hasMore: boolean; nextCursor: string | null }[] = []
    const shuffledWithDups = [...ids.toReversed(), ids[0]!, ids[50]!]
    for await (const page of iterateSendNotification(
        app.auth.api.sendNotification,
        {
            recipients: shuffledWithDups,
            idempotencyKey: 'iter-array',
            notification: content,
            limit: 100,
        },
        {
            onPage: (entry) => {
                pages.push({
                    count: entry.results.length,
                    hasMore: entry.hasMore,
                    nextCursor: entry.nextCursor,
                })
            },
        },
    )) {
        expect(page.results.length).toBeGreaterThan(0)
    }
    expect(pages).toEqual([
        { count: 100, hasMore: true, nextCursor: sorted[99]! },
        { count: 100, hasMore: true, nextCursor: sorted[199]! },
        { count: 30, hasMore: false, nextCursor: null },
    ])

    const dupSummary = await drainSendNotification(app.auth.api.sendNotification, {
        recipients: [...ids, 'missing-1'],
        idempotencyKey: 'iter-array',
        notification: content,
        limit: 100,
    })
    expect(dupSummary).toMatchObject({
        counts: { created: 0, duplicate: 230, skipped: 0, hookFailed: 0, failed: 1 },
        failures: [{ userId: 'missing-1', code: 'NOTIFICATION_USER_NOT_FOUND' }],
        pages: 3,
        lastCursor: null,
        completed: true,
    })

    const controller = new AbortController()
    const abortedSummary = await drainSendNotification(
        app.auth.api.sendNotification,
        {
            recipients: 'all',
            idempotencyKey: 'drain-all',
            notification: content,
            limit: 80,
        },
        {
            onPage: () => {
                controller.abort()
            },
            signal: controller.signal,
        },
    )
    expect(abortedSummary.pages).toBe(1)
    expect(abortedSummary.completed).toBe(false)
    expect(abortedSummary.lastCursor).toBe(sorted[79]!)
    expect(abortedSummary.counts).toEqual({
        created: 80,
        duplicate: 0,
        skipped: 0,
        hookFailed: 1,
        failed: 0,
    })

    const resumedMaxPages = await drainSendNotification(
        app.auth.api.sendNotification,
        {
            recipients: 'all',
            idempotencyKey: 'drain-all',
            notification: content,
            limit: 80,
            cursor: abortedSummary.lastCursor!,
        },
        { maxPages: 1 },
    )
    expect(resumedMaxPages.pages).toBe(1)
    expect(resumedMaxPages.completed).toBe(false)
    expect(resumedMaxPages.lastCursor).toBe(sorted[159]!)
    expect(resumedMaxPages.counts).toEqual({
        created: 80,
        duplicate: 0,
        skipped: 0,
        hookFailed: 1,
        failed: 0,
    })

    const finalPage = await drainSendNotification(app.auth.api.sendNotification, {
        recipients: 'all',
        idempotencyKey: 'drain-all',
        notification: content,
        limit: 80,
        cursor: resumedMaxPages.lastCursor!,
        filter: ({ user }) => user.id !== sorted[229]!,
    })
    expect(finalPage).toEqual({
        counts: { created: 69, duplicate: 0, skipped: 1, hookFailed: 0, failed: 0 },
        failures: [],
        pages: 1,
        lastCursor: null,
        completed: true,
    })

    const emptySummary = await drainSendNotification(app.auth.api.sendNotification, {
        recipients: [],
        idempotencyKey: 'empty',
        notification: content,
    })
    expect(emptySummary).toEqual({
        counts: { created: 0, duplicate: 0, skipped: 0, hookFailed: 0, failed: 0 },
        failures: [],
        pages: 0,
        lastCursor: null,
        completed: true,
    })

    const preAborted = new AbortController()
    preAborted.abort()
    const preAbortedSummary = await drainSendNotification(
        app.auth.api.sendNotification,
        {
            recipients: ids,
            idempotencyKey: 'pre-abort',
            notification: content,
            cursor: sorted[10]!,
        },
        { signal: preAborted.signal },
    )
    expect(preAbortedSummary).toEqual({
        counts: { created: 0, duplicate: 0, skipped: 0, hookFailed: 0, failed: 0 },
        failures: [],
        pages: 0,
        lastCursor: sorted[10]!,
        completed: false,
    })
})

it('isolates prefetched recipient context across loadContext, filter, and lifecycle hooks and validates delivery limits and serial IDs', async () => {
    const beforeDates: number[] = []
    const afterDates: number[] = []
    const filterAccountCounts: number[] = []
    const app = await setup({
        loadContext: (recipient) => {
            recipient.user.createdAt.setFullYear(1999)
            recipient.accounts.length = 0
            recipient.sessions.length = 0
            return { mutable: { tag: 'original' } }
        },
        hooks: {
            create: {
                before: ({ recipient }) => {
                    beforeDates.push(recipient.user.createdAt.getFullYear())
                    expect(recipient.accounts).toHaveLength(1)
                    expect(recipient.sessions).toHaveLength(1)
                    expect(recipient.context).toEqual({ mutable: { tag: 'original' } })
                },
                after: ({ recipient }) => {
                    afterDates.push(recipient.user.createdAt.getFullYear())
                    expect(recipient.context).toEqual({ mutable: { tag: 'original' } })
                },
            },
        },
    })
    cleanups.push(app.close)
    const ids = await seedUsers(app, 2, true)
    const sent = await app.auth.api.sendNotification({
        body: {
            recipients: ids,
            idempotencyKey: 'isolated-ctx',
            notification: content,
            filter: (recipient) => {
                filterAccountCounts.push(recipient.accounts.length)
                recipient.user.createdAt.setFullYear(1975)
                recipient.accounts.pop()
                recipient.sessions.pop()
                if (recipient.context) {
                    recipient.context.mutable.tag = 'mutated-in-filter'
                }
                return true
            },
        },
    })
    expect(sent.results.every((entry) => entry.status === 'created')).toBe(true)
    expect(filterAccountCounts).toEqual([1, 1])
    expect(beforeDates.every((year) => year >= 2020)).toBe(true)
    expect(afterDates).toEqual(beforeDates)

    for (const badLimit of [0, -1, 1.5, 101, Number.NaN]) {
        await expect(
            drainSendNotification(app.auth.api.sendNotification, {
                recipients: ids,
                idempotencyKey: 'bad-limit',
                notification: content,
                limit: badLimit,
            }),
        ).rejects.toThrow(RangeError)
    }

    const serialDb = new DatabaseSync(':memory:')
    cleanups.push(() => {
        if (serialDb.isOpen) serialDb.close()
    })
    const serialAuth = betterAuth({
        database: serialDb,
        baseURL: 'http://localhost:3000',
        secret: 'serial-delivery-secret-at-least-thirty-two-chars',
        emailAndPassword: { enabled: true },
        advanced: { database: { generateId: 'serial' } },
        plugins: [notification()] as const,
        logger: { disabled: true },
    })
    await (await getMigrations(serialAuth.options)).runMigrations()
    const createdSerialIds: string[] = []
    for (let i = 0; i < 3; i++) {
        const signed = await serialAuth.api.signUpEmail({
            body: { email: `serial-${i}@example.com`, password: 'a-long-test-password', name: `Serial ${i}` },
        })
        createdSerialIds.push(signed.user.id)
    }
    const serialSummary = await drainSendNotification(
        serialAuth.api.sendNotification,
        {
            recipients: [...createdSerialIds, 'missing-1'],
            idempotencyKey: 'serial-drain',
            notification: content,
            limit: 2,
        },
        { serial: true },
    )
    expect(serialSummary).toMatchObject({
        counts: { created: 3, duplicate: 0, skipped: 0, hookFailed: 0, failed: 1 },
        failures: [{ userId: 'missing-1', code: 'NOTIFICATION_USER_NOT_FOUND' }],
        completed: true,
    })
})
