type NotificationCreateHook = NonNullable<NonNullable<NonNullable<NotificationOptions['hooks']>['create']>['after']>
import * as v from 'valibot'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import * as z from 'zod'

import { notification } from '../../packages/better-notif/src/index'
import type { NotificationOptions } from '../../packages/better-notif/src/index'
import { setup } from '../utils'

const cleanups: (() => void)[] = []
afterEach(() => {
    for (const close of cleanups.splice(0)) close()
})

it('creates native nullable columns and validates Zod/Valibot once per send with kind requirements', async () => {
    const amount = z.string().transform(async (value) => Number(value))
    const validateAmount = vi.spyOn(amount['~standard'], 'validate')
    const created = vi.fn<NonNullable<NotificationCreateHook>>()
    const app = await setup({
        types: {
            invoice: { fields: { amount: { type: 'number', validator: { input: amount } } } },
            post: {
                fields: {
                    slug: { type: 'string', validator: { input: v.pipe(v.string(), v.trim(), v.toLowerCase()) } },
                },
            },
        },
        hooks: { create: { after: created } },
    })
    cleanups.push(app.close)
    const columns = app.database.prepare('PRAGMA table_info(notification)').all()
    expect(columns.find((row) => row.name === 'amount')).toMatchObject({ notnull: 0 })
    expect(columns.find((row) => row.name === 'slug')).toMatchObject({ notnull: 0 })
    expect(columns.some((row) => row.name === 'title')).toBe(false)
    expect(columns.some((row) => row.name === 'body')).toBe(false)
    expect(columns.some((row) => row.name === 'actions')).toBe(false)
    expect(columns.some((row) => row.name === 'data')).toBe(false)
    const first = await app.user()
    const second = await app.user()
    const body = {
        recipients: [first.id, second.id],
        idempotencyKey: 'invoice',
        notification: { type: 'invoice' as const, amount: '42' },
    }
    const sent = await app.auth.api.sendNotification({ body })
    expect(sent.results.map((r) => r.status)).toEqual(['created', 'created'])
    expect(validateAmount).toHaveBeenCalledTimes(1)
    expect(created).toHaveBeenCalledTimes(2)
    expect(created.mock.calls[0]![0].record).toMatchObject({ amount: 42, schemaStatus: 'current' })
    expect((await app.auth.api.sendNotification({ body })).results.map((r) => r.status)).toEqual([
        'duplicate',
        'duplicate',
    ])
    expect(validateAmount).toHaveBeenCalledTimes(2)
    const list = await app.auth.api.listNotifications({ headers: first.headers, query: {} })
    expect(list.notifications[0]).toMatchObject({ amount: 42, schemaStatus: 'current' })
    expect(validateAmount).toHaveBeenCalledTimes(2)
    expect(list.notifications[0]).not.toHaveProperty('contentHash')
    const updated = await app.auth.api.setNotificationRead({
        headers: first.headers,
        body: { id: list.notifications[0]!.id, read: true },
    })
    expect(updated.notification).toMatchObject({ amount: 42 })
    const conflict = await app.auth.api.sendNotification({
        body: { ...body, notification: { ...body.notification, amount: '43' } },
    })
    expect(conflict.results[0]).toMatchObject({
        status: 'failed',
        error: { code: 'NOTIFICATION_IDEMPOTENCY_CONFLICT' },
    })
    const post = await app.auth.api.sendNotification({
        body: {
            recipients: [first.id],
            idempotencyKey: 'post',
            notification: { type: 'post', slug: ' HELLO ' },
        },
    })
    expect(post.results[0]).toMatchObject({ status: 'created', notification: { slug: 'hello' } })
})

it('rejects missing conditional/global fields, unknown fields/kinds and invalid or thrown validators before recipient work', async () => {
    const load = vi.fn<() => undefined>()
    const hook = vi.fn<NonNullable<NotificationCreateHook>>()
    const app = await setup({
        fields: {
            source: { type: 'string' },
            hidden: { type: 'boolean', input: false, defaultValue: false },
            failing: {
                type: 'string',
                required: false,
                validator: {
                    input: {
                        '~standard': {
                            version: 1,
                            vendor: 'test',
                            validate: async () => {
                                throw new Error('private validator detail')
                            },
                        },
                    },
                },
            },
        },
        types: { invoice: { fields: { amount: { type: 'number', validator: { input: v.number() } } } } },
        loadContext: load,
        hooks: { create: { after: hook } },
    })
    cleanups.push(app.close)
    const user = await app.user()
    const valid = { type: 'invoice', source: 'app', amount: 1 }
    const send = (value: unknown) =>
        app.auth.api.sendNotification({
            body: { recipients: [user.id], idempotencyKey: 'bad', notification: value as never },
        })
    for (const value of [
        { ...valid, amount: undefined },
        { ...valid, amount: null },
        { ...valid, amount: 'wrong' },
        { ...valid, source: undefined },
        { ...valid, unexpected: 1 },
        { ...valid, hidden: false },
        { ...valid, contentHash: 'injected' },
        { ...valid, schemaStatus: 'current' },
    ])
        await expect(send(value)).rejects.toMatchObject({ body: { code: 'NOTIFICATION_INVALID_FIELDS' } })
    await expect(send({ ...valid, type: 'missing' })).rejects.toMatchObject({
        body: { code: 'NOTIFICATION_UNKNOWN_TYPE' },
    })
    await expect(send({ ...valid, failing: 'x' })).rejects.toMatchObject({
        body: { code: 'NOTIFICATION_SCHEMA_ERROR', message: 'Notification field validator failed' },
    })
    expect(load).not.toHaveBeenCalled()
    expect(hook).not.toHaveBeenCalled()
    expect(await app.ctx.adapter.count({ model: 'notification' })).toBe(0)
})

it('honors native defaults, field mapping, visibility, dates and adapter transforms without double application', async () => {
    const input = vi.fn<(value: unknown) => string>((value) => `stored:${String(value)}`)
    const output = vi.fn<(value: unknown) => string>((value) => String(value).replace(/^stored:/u, ''))
    const generated = vi.fn<() => string>(() => crypto.randomUUID())
    const app = await setup({
        fields: {
            code: { type: 'string', fieldName: 'appCode', transform: { input, output } },
            token: { type: 'string', input: false, returned: false, defaultValue: generated },
            enabled: { type: 'boolean', defaultValue: false },
            count: { type: 'number', defaultValue: 5, validator: { input: z.string().transform(Number) } },
            tags: { type: 'string[]', required: false },
        },
        schema: { modelName: 'appNotification' },
        types: { event: { fields: { scheduledAt: { type: 'date' } } } },
    })
    cleanups.push(app.close)
    const user = await app.user()
    const scheduledAt = new Date('2026-10-05T00:00:00Z')
    const body = {
        recipients: [user.id],
        idempotencyKey: 'native',
        notification: { type: 'event' as const, code: 'abc', scheduledAt, tags: ['one', 'two'] },
    }
    const result = (await app.auth.api.sendNotification({ body })).results[0]!
    expect(result).toMatchObject({
        status: 'created',
        notification: { code: 'abc', enabled: false, count: 5, scheduledAt, tags: ['one', 'two'] },
    })
    expect(result).not.toHaveProperty('notification.token')
    expect(input).toHaveBeenCalledTimes(1)
    expect(app.database.prepare('SELECT appCode, token FROM appNotification').get()).toMatchObject({
        appCode: 'stored:abc',
        token: expect.any(String),
    })
    expect((await app.auth.api.sendNotification({ body })).results[0]?.status).toBe('duplicate')
    expect(input).toHaveBeenCalledTimes(1)
    expect(generated).toHaveBeenCalledTimes(2)
    const list = await app.auth.api.listUserNotifications({ query: { userIds: [user.id] } })
    expect(list.notifications[0]).toMatchObject({ code: 'abc', schemaStatus: 'current' })
    expect(list.notifications[0]).not.toHaveProperty('token')
    expect(output).toHaveBeenCalled()
})

it('keeps removed kinds and incompatible historical rows readable as legacy, without replaying input validators', async () => {
    const input = vi.fn<(value: unknown) => { value: string }>((value) => ({ value: String(value) }))
    const output = z.string().min(2)
    const app = await setup({
        fields: {
            secret: { type: 'string', required: false, returned: false },
            unsafeOutput: {
                type: 'string',
                required: false,
                validator: { output: z.string().transform(() => 1n) },
            },
        },
        types: {
            post: {
                fields: {
                    slug: {
                        type: 'string',
                        validator: { input: { '~standard': { version: 1, vendor: 'test', validate: input } }, output },
                    },
                },
            },
        },
    })
    cleanups.push(app.close)
    const user = await app.user()
    for (const [id, type, slug] of [
        ['removed', 'old.post', 'valid'],
        ['missing', 'post', null],
        ['invalid', 'post', 'x'],
    ] as const) {
        await app.ctx.adapter.create({
            model: 'notification',
            data: {
                id,
                userId: user.id,
                idempotencyKey: id,
                type,
                slug,
                secret: 'private',
                unsafeOutput: 'unsafe',
                createdAt: new Date(),
                readAt: null,
                archivedAt: null,
            },
            forceAllowId: true,
        })
    }
    const list = await app.auth.api.listNotifications({ headers: user.headers, query: {} })
    expect(list.notifications).toHaveLength(3)
    expect(list.notifications.every((row) => row.schemaStatus === 'legacy')).toBe(true)
    expect(list.notifications.every((row) => !Object.hasOwn(row, 'secret'))).toBe(true)
    expect(list.notifications.every((row) => row.unsafeOutput === null)).toBe(true)
    expect(input).not.toHaveBeenCalled()
    await app.auth.api.setNotificationRead({ headers: user.headers, body: { id: 'removed', read: true } })
    const removed = await app.auth.api.deleteNotifications({
        headers: user.headers,
        body: { ids: list.notifications.map((row) => row.id) },
    })
    expect(removed.results.every((row) => row.status === 'deleted')).toBe(true)
})

it('supports explicitly selected JSON fields and rejects values that cannot survive their native storage', async () => {
    const app = await setup({ fields: { metadata: { type: 'json', required: false } } })
    cleanups.push(app.close)
    const user = await app.user()
    const send = (metadata: unknown, idempotencyKey = 'json') =>
        app.auth.api.sendNotification({
            body: {
                recipients: [user.id],
                idempotencyKey,
                notification: { type: 'event', metadata } as never,
            },
        })
    const circular: Record<string, unknown> = {}
    circular.self = circular
    const sparse: unknown[] = []
    sparse.length = 2
    for (const metadata of [
        [undefined],
        { x: Number.NaN },
        { x: 1n },
        { x: new Date() },
        circular,
        sparse,
        { [Symbol('x')]: 1 },
    ]) {
        await expect(send(metadata)).rejects.toMatchObject({ body: { code: 'NOTIFICATION_INVALID_FIELDS' } })
    }
    const created = await send({ a: 1, b: undefined, nested: { b: 2, drop: undefined, a: 1 } })
    expect(created.results[0]).toMatchObject({
        status: 'created',
        notification: { metadata: { a: 1, nested: { a: 1, b: 2 } } },
    })
    expect((await send({ nested: { a: 1, b: 2 }, a: 1 })).results[0]?.status).toBe('duplicate')
    const stored = app.database.prepare('SELECT metadata FROM notification WHERE idempotencyKey = ?').get('json') as {
        metadata: string
    }
    expect(JSON.parse(stored.metadata)).toEqual({ a: 1, nested: { a: 1, b: 2 } })
    expect(Object.hasOwn(JSON.parse(stored.metadata), 'b')).toBe(false)

    const transformApp = await setup({
        fields: {
            payload: {
                type: 'json',
                validate: z.string(),
                transform: {
                    input: (value: unknown) => (value === 'drop' ? { a: 1, b: undefined } : [undefined]),
                },
            },
        },
    })
    cleanups.push(transformApp.close)
    const tUser = await transformApp.user()
    const tCreated = await transformApp.auth.api.sendNotification({
        body: {
            recipients: [tUser.id],
            idempotencyKey: 'transform-ok',
            notification: { type: 'event', payload: 'drop' },
        },
    })
    expect(tCreated.results[0]).toMatchObject({ status: 'created', notification: { payload: { a: 1 } } })
    const tStored = transformApp.database
        .prepare('SELECT payload FROM notification WHERE idempotencyKey = ?')
        .get('transform-ok') as { payload: string }
    expect(JSON.parse(tStored.payload)).toEqual({ a: 1 })
    const tRejected = await transformApp.auth.api.sendNotification({
        body: {
            recipients: [tUser.id],
            idempotencyKey: 'transform-bad',
            notification: { type: 'event', payload: 'bad' },
        },
    })
    expect(tRejected.results[0]).toMatchObject({
        status: 'failed',
        error: { code: 'NOTIFICATION_INVALID_FIELDS', message: 'Invalid transformed notification field: payload' },
    })
    expect(await transformApp.ctx.adapter.count({ model: 'notification' })).toBe(1)
})

it('allows user-defined title/body/actions fields while rejecting built-in column collisions and invalid kind requirements', async () => {
    const customApp = await setup({
        fields: {
            title: { type: 'string' },
            body: { type: 'string', required: false },
            actions: { type: 'json', required: false },
        },
    })
    cleanups.push(customApp.close)
    const owner = await customApp.user()
    const sent = await customApp.auth.api.sendNotification({
        body: {
            recipients: [owner.id],
            idempotencyKey: 'custom-content',
            notification: { type: 'event', title: 'Hello', actions: [{ id: 'open', label: 'Open' }] },
        },
    })
    expect(sent.results[0]).toMatchObject({
        status: 'created',
        notification: { type: 'event', title: 'Hello', body: null, actions: [{ id: 'open', label: 'Open' }] },
    })

    const bareApp = await setup()
    cleanups.push(bareApp.close)
    const bareUser = await bareApp.user()
    await expect(
        bareApp.auth.api.sendNotification({
            body: {
                recipients: [bareUser.id],
                idempotencyKey: 'unexpected-title',
                notification: { type: 'event', title: 'Unexpected' } as unknown as { type: string },
            },
        }),
    ).rejects.toMatchObject({ body: { code: 'NOTIFICATION_INVALID_FIELDS' } })
    const bareSent = await bareApp.auth.api.sendNotification({
        body: { recipients: [bareUser.id], idempotencyKey: 'bare-event', notification: { type: 'event' } },
    })
    expect(bareSent.results[0]).toMatchObject({
        status: 'created',
        notification: { type: 'event', schemaStatus: 'current' },
    })
    const bareListed = await bareApp.auth.api.listNotifications({ headers: bareUser.headers, query: {} })
    expect(bareListed.notifications[0]).not.toHaveProperty('title')
    expect(bareListed.notifications[0]).not.toHaveProperty('body')
    expect(bareListed.notifications[0]).not.toHaveProperty('actions')

    expect(() =>
        notification({
            types: {
                event: {
                    fields: {
                        title: { type: 'string' },
                        body: { type: 'string', required: false },
                        actions: { type: 'json', required: false },
                    },
                },
            },
        }),
    ).not.toThrow()

    for (const additionalFields of [
        { id: { type: 'string' } },
        { schemaStatus: { type: 'string' } },
        { userId: { type: 'string' } },
        { idempotencyKey: { type: 'string' } },
        { type: { type: 'string' } },
        { contentHash: { type: 'string' } },
        { createdAt: { type: 'date' } },
        { readAt: { type: 'date' } },
        { archivedAt: { type: 'date' } },
        { custom: { type: 'string', fieldName: 'USERID' } },
        { one: { type: 'string', fieldName: 'same' }, two: { type: 'string', fieldName: 'same' } },
        { hidden: { type: 'string', required: true, input: false } },
        JSON.parse('{"__proto__":{"type":"string"}}'),
    ])
        expect(() => notification({ fields: additionalFields })).toThrow(/notification|Non-input/u)
    expect(() => notification({ types: { event: { fields: { type: { type: 'string' } } } } })).toThrow(
        'Invalid notification field name',
    )
})

it('keeps type-local validators/defaults distinct while sharing compatible nullable storage', async () => {
    const firstDefault = vi.fn<() => string>(() => 'first'),
        secondDefault = vi.fn<() => string>(() => 'second')
    const firstInput = z.string().transform(async (value) => value.toUpperCase())
    const firstValidation = vi.spyOn(firstInput['~standard'], 'validate')
    const app = await setup({
        fields: { source: { type: 'string' } },
        types: {
            first: {
                fields: {
                    value: {
                        type: 'string',
                        fieldName: 'appValue',
                        validate: firstInput,
                        validator: { output: z.string().transform((value) => value.length) },
                    },
                    generated: { type: 'string', defaultValue: firstDefault },
                },
            },
            second: {
                fields: {
                    value: {
                        type: 'string',
                        fieldName: 'appValue',
                        required: false,
                        validate: v.pipe(v.string(), v.trim()),
                    },
                    generated: { type: 'string', defaultValue: secondDefault },
                },
            },
            plain: {},
        },
    })
    cleanups.push(app.close)
    const user = await app.user()
    const send = (value: unknown, idempotencyKey: string) =>
        app.auth.api.sendNotification({
            body: { recipients: [user.id], idempotencyKey, notification: value as never },
        })
    const first = { type: 'first', source: 'app', value: 'hello' }
    expect((await send(first, 'first')).results[0]).toMatchObject({
        status: 'created',
        notification: { value: 5, generated: 'first', schemaStatus: 'current' },
    })
    expect((await send({ type: 'second', source: 'app', value: ' hello ' }, 'second')).results[0]).toMatchObject({
        status: 'created',
        notification: { value: 'hello', generated: 'second', schemaStatus: 'current' },
    })
    expect((await send({ type: 'plain', source: 'app' }, 'plain')).results[0]).toMatchObject({
        status: 'created',
        notification: { type: 'plain', schemaStatus: 'current' },
    })
    const list = await app.auth.api.listNotifications({ headers: user.headers, query: {} })
    expect(list.notifications.find((row) => row.type === 'plain')).not.toHaveProperty('value')
    expect(firstValidation).toHaveBeenCalledTimes(1)
    expect(firstDefault).toHaveBeenCalledTimes(1)
    expect(secondDefault).toHaveBeenCalledTimes(1)
    expect(
        app.database.prepare('SELECT appValue, generated FROM notification WHERE type = ?').get('plain'),
    ).toMatchObject({ appValue: null, generated: null })
    const columns = app.database.prepare('PRAGMA table_info(notification)').all()
    expect(columns.find((row) => row.name === 'source')).toMatchObject({ notnull: 1 })
    expect(columns.find((row) => row.name === 'appValue')).toMatchObject({ notnull: 0 })
    await expect(send({ type: 'plain', source: 'app', value: 'foreign' }, 'foreign')).rejects.toMatchObject({
        body: { code: 'NOTIFICATION_INVALID_FIELDS' },
    })
    await expect(send({ type: 'first', source: 'app' }, 'missing')).rejects.toMatchObject({
        body: { code: 'NOTIFICATION_INVALID_FIELDS' },
    })
})

it('skips type-local native transforms on unrelated null columns and applies each once', async () => {
    const input = vi.fn<(value: unknown) => string>((value) => {
        if (typeof value !== 'string') throw new Error('Unexpected native value')
        return `stored:${value}`
    })
    const output = vi.fn<(value: unknown) => string>((value) => {
        if (typeof value !== 'string') throw new Error('Unexpected native value')
        return value.replace(/^stored:/u, '')
    })
    const app = await setup({
        types: { coded: { fields: { code: { type: 'string', transform: { input, output } } } }, plain: {} },
    })
    cleanups.push(app.close)
    const user = await app.user()
    expect(
        (
            await app.auth.api.sendNotification({
                body: {
                    recipients: [user.id],
                    idempotencyKey: 'plain',
                    notification: { type: 'plain' },
                },
            })
        ).results[0]?.status,
    ).toBe('created')
    expect(input).not.toHaveBeenCalled()
    expect(output).not.toHaveBeenCalled()
    const sent = await app.auth.api.sendNotification({
        body: {
            recipients: [user.id],
            idempotencyKey: 'coded',
            notification: { type: 'coded', code: 'abc' },
        },
    })
    expect(sent.results[0]).toMatchObject({ status: 'created', notification: { code: 'abc' } })
    expect(input).toHaveBeenCalledTimes(1)
    expect(output).toHaveBeenCalledTimes(1)
})

it('rejects conflicting shared storage and validators without requiring schema conversion', () => {
    expect(() =>
        notification({
            fields: { value: { type: 'string' } },
            types: { event: { fields: { value: { type: 'string' } } } },
        }),
    ).toThrow('redeclares common field')
    expect(() =>
        notification({
            types: {
                first: { fields: { value: { type: 'string' } } },
                second: { fields: { value: { type: 'number' } } },
            },
        }),
    ).toThrow('Conflicting notification storage definitions')
    expect(() =>
        notification({
            types: {
                first: { fields: { one: { type: 'string', fieldName: 'shared' } } },
                second: { fields: { two: { type: 'string', fieldName: 'SHARED' } } },
            },
        }),
    ).toThrow('Conflicting notification column')
    expect(() =>
        notification({
            types: {
                event: {
                    fields: { value: { type: 'string', validate: z.string(), validator: { input: v.string() } } },
                },
            },
        }),
    ).toThrow('Conflicting notification input validators')
    const badTypeConfig: unknown = { types: { event: { required: ['value'] } } }
    expect(() => notification(badTypeConfig as Parameters<typeof notification>[0])).toThrow(
        'Unknown notification type option',
    )
})

it('validates JSON-safe transformed outputs through Zod and Valibot type-local fields', async () => {
    const app = await setup({
        types: {
            zod: {
                fields: {
                    payload: { type: 'json', validate: z.string().transform(async (value) => ({ nested: [value] })) },
                },
            },
            valibot: {
                fields: {
                    payload: {
                        type: 'json',
                        validate: v.pipe(
                            v.string(),
                            v.transform((value) => ({ nested: [value] })),
                        ),
                    },
                },
            },
            unsafe: { fields: { payload: { type: 'json', validate: z.string().transform(() => ({ value: 1n })) } } },
        },
    })
    cleanups.push(app.close)
    const user = await app.user()
    for (const type of ['zod', 'valibot'] as const)
        expect(
            (
                await app.auth.api.sendNotification({
                    body: {
                        recipients: [user.id],
                        idempotencyKey: type,
                        notification: { type, payload: 'safe' },
                    },
                })
            ).results[0],
        ).toMatchObject({ status: 'created', notification: { payload: { nested: ['safe'] } } })
    await expect(
        app.auth.api.sendNotification({
            body: {
                recipients: [user.id],
                idempotencyKey: 'unsafe',
                notification: { type: 'unsafe', payload: 'x' },
            },
        }),
    ).rejects.toMatchObject({ body: { code: 'NOTIFICATION_INVALID_FIELDS' } })
    expect(await app.ctx.adapter.count({ model: 'notification' })).toBe(2)
})

it('presents a newly created record once and keeps private type-local defaults out of callbacks', async () => {
    const output = z.string().transform((value) => value.length)
    const validateOutput = vi.spyOn(output['~standard'], 'validate')
    const app = await setup({
        types: {
            secret: {
                fields: {
                    label: { type: 'string', validator: { output } },
                    privateCode: { type: 'string', input: false, returned: false, defaultValue: 'internal' },
                },
            },
            plain: {},
        },
        hooks: {
            create: {
                after: ({ record, changes }) => {
                    expect(record).not.toHaveProperty('privateCode')
                    expect(changes).not.toHaveProperty('privateCode')
                },
            },
        },
    })
    cleanups.push(app.close)
    const user = await app.user()
    expect(
        (
            await app.auth.api.sendNotification({
                body: {
                    recipients: [user.id],
                    idempotencyKey: 'secret',
                    notification: { type: 'secret', label: 'abc' },
                },
            })
        ).results[0],
    ).toMatchObject({ status: 'created', notification: { label: 3 }, hooks: { status: 'completed', failed: [] } })
    expect(validateOutput).toHaveBeenCalledTimes(1)
    expect(app.database.prepare('SELECT privateCode FROM notification WHERE type = ?').get('secret')).toMatchObject({
        privateCode: 'internal',
    })
    expect(
        (
            await app.auth.api.sendNotification({
                body: {
                    recipients: [user.id],
                    idempotencyKey: 'plain',
                    notification: { type: 'plain' },
                },
            })
        ).results[0]?.status,
    ).toBe('created')
    expect(app.database.prepare('SELECT privateCode FROM notification WHERE type = ?').get('plain')).toMatchObject({
        privateCode: null,
    })
    expect(validateOutput).toHaveBeenCalledTimes(1)
})

it('distinguishes validated changes from the native result after adapter input transforms', async () => {
    const app = await setup({
        types: {
            event: {
                fields: {
                    amount: {
                        type: 'number',
                        validate: z.string(),
                        transform: { input: (value: unknown) => Number(value) },
                    },
                },
            },
        },
        hooks: {
            create: {
                before: ({ changes }) => {
                    const value: string = changes.amount
                    expect(value).toBe('7')
                },
                after: ({ record }) => {
                    if (record.schemaStatus !== 'current') throw new Error('Expected a current notification')
                    const value: number = record.amount
                    expect(value).toBe(7)
                },
            },
        },
    })
    cleanups.push(app.close)
    const user = await app.user()
    expect(
        (
            await app.auth.api.sendNotification({
                body: {
                    recipients: [user.id],
                    idempotencyKey: 'native-transform',
                    notification: { type: 'event', amount: '7' },
                },
            })
        ).results[0],
    ).toMatchObject({
        status: 'created',
        notification: { amount: 7, schemaStatus: 'current' },
        hooks: { status: 'completed', failed: [] },
    })
    const list = await app.auth.api.listNotifications({ headers: user.headers, query: {} })
    const item = list.notifications[0]!
    if (item.schemaStatus !== 'current') throw new Error('Expected a current notification')
    const value: number = item.amount
    expect(value).toBe(7)
})

it('maps built-in columns via schema.fields across storage, filters, list access, and state writes', async () => {
    const app = await setup({
        fields: {
            category: { type: 'string', fieldName: 'category_name' },
            actions: { type: 'json', fieldName: 'actions_json', required: false },
        },
        schema: {
            modelName: 'app_notifications',
            fields: {
                userId: { fieldName: 'user_id' },
                idempotencyKey: { fieldName: 'idempotency_key' },
                type: { fieldName: 'notif_type' },
                contentHash: { fieldName: 'content_hash' },
                createdAt: { fieldName: 'created_at' },
                readAt: { fieldName: 'read_at' },
                archivedAt: { fieldName: 'archived_at' },
            },
        },
        list: { filters: ['category'] },
        access: {
            list: () => ({
                where: [{ field: 'category', value: 'visible' }],
            }),
        },
    })
    cleanups.push(app.close)
    const columns = (app.database.prepare('PRAGMA table_info(app_notifications)').all() as { name: string }[]).map(
        (column) => column.name,
    )
    expect(columns).toEqual(
        expect.arrayContaining([
            'user_id',
            'idempotency_key',
            'notif_type',
            'content_hash',
            'actions_json',
            'created_at',
            'read_at',
            'archived_at',
            'category_name',
        ]),
    )
    expect(columns).not.toContain('userId')
    expect(columns).not.toContain('readAt')
    const owner = await app.user()
    const sent = await app.auth.api.sendNotification({
        body: {
            recipients: [owner.id],
            idempotencyKey: 'mapped-1',
            notification: {
                type: 'event',
                category: 'visible',
                actions: [{ id: 'open', label: 'Open', href: '/items/1' }],
            },
        },
    })
    expect(sent.results[0]).toMatchObject({ status: 'created', notification: { category: 'visible' } })
    const dup = await app.auth.api.sendNotification({
        body: {
            recipients: [owner.id],
            idempotencyKey: 'mapped-1',
            notification: {
                type: 'event',
                category: 'visible',
                actions: [{ id: 'open', label: 'Open', href: '/items/1' }],
            },
        },
    })
    expect(dup.results[0]?.status).toBe('duplicate')
    await app.auth.api.sendNotification({
        body: {
            recipients: [owner.id],
            idempotencyKey: 'mapped-2',
            notification: { type: 'event', category: 'hidden' },
        },
    })
    const listed = await app.auth.api.listNotifications({
        headers: owner.headers,
        query: { fields: { category: 'visible' } },
    })
    expect(listed.total).toBe(1)
    expect(listed.notifications[0]?.actions).toEqual([{ id: 'open', label: 'Open', href: '/items/1' }])
    expect((await app.auth.api.getUnreadNotificationCount({ headers: owner.headers, query: {} })).count).toBe(1)
    const id = listed.notifications[0]!.id
    await app.auth.api.setNotificationRead({ headers: owner.headers, body: { id, read: true } })
    await app.auth.api.setNotificationArchived({ headers: owner.headers, body: { id, archived: true } })
    const row = app.database
        .prepare('SELECT user_id, notif_type, read_at, archived_at, category_name FROM app_notifications WHERE id = ?')
        .get(id) as {
        user_id: string
        notif_type: string
        read_at: string | null
        archived_at: string | null
        category_name: string
    }
    expect(row.user_id).toBe(owner.id)
    expect(row.notif_type).toBe('event')
    expect(row.read_at).not.toBeNull()
    expect(row.archived_at).not.toBeNull()
    expect(row.category_name).toBe('visible')
    expect((await app.auth.api.deleteNotification({ headers: owner.headers, body: { id } })).deleted).toBe(true)
})

it('rejects invalid or colliding schema.fields overrides at configuration time', () => {
    expect(() => notification({ schema: { fields: { unknown: { fieldName: 'x' } } } as never })).toThrow(
        'Invalid notification schema field',
    )
    expect(() =>
        notification({ schema: { fields: { userId: { fieldName: 'user_id', type: 'number' } } } as never }),
    ).toThrow('Invalid notification schema field option')
    expect(() => notification({ schema: { fields: { userId: { fieldName: 'bad-column' } } } })).toThrow(
        'Invalid notification column',
    )
    expect(() => notification({ schema: { fields: { readAt: { fieldName: 'createdAt' } } } })).toThrow(
        'Conflicting notification column',
    )
    expect(() =>
        notification({ schema: { fields: { readAt: { fieldName: 'ts' }, archivedAt: { fieldName: 'ts' } } } }),
    ).toThrow('Conflicting notification column')
    expect(() => notification({ schema: { fields: { readAt: { fieldName: 'id' } } } })).toThrow(
        'Conflicting notification column',
    )
    expect(() =>
        notification({
            fields: { custom: { type: 'string', fieldName: 'user_id' } },
            schema: { fields: { userId: { fieldName: 'user_id' } } },
        }),
    ).toThrow('Conflicting notification column')
    expect(() => notification({ types: { legacy: {} } })).toThrow('Invalid notification type: legacy')
})

it('passes null and undefined through root optional fields with transforms without invoking them', async () => {
    const numInput = vi.fn<(value: unknown) => number>((value) => Number(value))
    const numOutput = vi.fn<(value: unknown) => string>((value) => String(value))
    const jsonInput = vi.fn<(value: unknown) => Record<string, unknown>>((value) => ({ wrapped: value }))
    const jsonOutput = vi.fn<(value: unknown) => string>((value) => String(value))
    const app = await setup({
        fields: {
            amount: {
                type: 'number',
                required: false,
                validate: z.string(),
                transform: { input: numInput, output: numOutput },
            },
            payload: {
                type: 'json',
                required: false,
                transform: { input: jsonInput, output: jsonOutput },
            },
        },
    })
    cleanups.push(app.close)
    const user = await app.user()
    const sentNull = await app.auth.api.sendNotification({
        body: {
            recipients: [user.id],
            idempotencyKey: 'shared-opt-null',
            notification: { type: 'event', amount: null, payload: null },
        },
    })
    expect(sentNull.results[0]).toMatchObject({
        status: 'created',
        notification: { amount: null, payload: null },
    })
    const sentOmitted = await app.auth.api.sendNotification({
        body: {
            recipients: [user.id],
            idempotencyKey: 'shared-opt-omit',
            notification: { type: 'event' },
        },
    })
    expect(sentOmitted.results[0]).toMatchObject({
        status: 'created',
        notification: { amount: null, payload: null },
    })
    expect(numInput).not.toHaveBeenCalled()
    expect(numOutput).not.toHaveBeenCalled()
    expect(jsonInput).not.toHaveBeenCalled()
    expect(jsonOutput).not.toHaveBeenCalled()

    const listed = await app.auth.api.listNotifications({ headers: user.headers, query: {} })
    expect(listed.notifications).toHaveLength(2)
    expect(listed.notifications.every((row) => row.amount === null && row.payload === null)).toBe(true)
    expect(numOutput).not.toHaveBeenCalled()
    expect(jsonOutput).not.toHaveBeenCalled()
})

it('rejects camelCase/snake_case column collisions and prototype keys, while keeping standalone transform outputs current', async () => {
    expect(() =>
        notification({
            fields: {
                fooBar: { type: 'string' },
                foo_bar: { type: 'string' },
            },
        }),
    ).toThrow('Conflicting notification column')
    expect(() =>
        notification({
            fields: {
                custom: { type: 'string', fieldName: 'created_at' },
            },
        }),
    ).toThrow('Conflicting notification column')
    expect(() =>
        notification({
            schema: { fields: { readAt: { fieldName: 'created_at' } } },
        }),
    ).toThrow('Conflicting notification column')
    expect(() =>
        notification({
            schema: { fields: { createdAt: { fieldName: 'read_at' } } },
        }),
    ).toThrow('Conflicting notification column')
    for (const reservedName of ['toString', 'hasOwnProperty', 'constructor', 'prototype']) {
        expect(() => notification({ fields: { [reservedName]: { type: 'string' } } })).toThrow(
            'Invalid notification field name',
        )
        expect(() => notification({ fields: { safe: { type: 'string', fieldName: reservedName } } })).toThrow(
            'Conflicting notification column',
        )
    }

    const app = await setup({
        fields: {
            coded: {
                type: 'string',
                transform: {
                    input: (value: number) => `v:${value}`,
                    output: (value: string) => Number(value.slice(2)),
                },
            },
            payload: {
                type: 'json',
                transform: {
                    output: (value: unknown) => (typeof value === 'string' ? value.replace(/^prefix:/u, '') : value),
                },
            },
        },
    })
    cleanups.push(app.close)
    const user = await app.user()
    const sent = await app.auth.api.sendNotification({
        body: {
            recipients: [user.id],
            idempotencyKey: 'standalone-transform',
            notification: { type: 'event', coded: 42, payload: { nested: '2026-01-01T00:00:00.000Z' } },
        },
    })
    expect(sent.results[0]).toMatchObject({
        status: 'created',
        notification: {
            schemaStatus: 'current',
            coded: 42,
            payload: { nested: '2026-01-01T00:00:00.000Z' },
        },
    })
    const listed = await app.auth.api.listNotifications({ headers: user.headers, query: {} })
    expect(listed.notifications[0]).toMatchObject({
        schemaStatus: 'current',
        coded: 42,
        payload: { nested: '2026-01-01T00:00:00.000Z' },
    })
})
