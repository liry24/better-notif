import { expect, it } from 'vite-plus/test'
import * as z from 'zod'

import { isCurrentNotification as clientIsCurrentNotification } from '../../packages/better-notif/src/client'
import { createNotificationModel } from '../../packages/better-notif/src/fields'
import { isCurrentNotification } from '../../packages/better-notif/src/index'
import { contentSchema, listQuerySchema } from '../../packages/better-notif/src/schema'
import type { StoredNotification } from '../../packages/better-notif/src/types'

it('marks absent and null globally required output fields as legacy in retained records', async () => {
    const model = createNotificationModel(
        {
            name: { type: 'string', validator: { output: z.string() } },
            optional: { type: 'string', required: false, validator: { output: z.string() } },
        },
        undefined,
    )
    const retained: StoredNotification = {
        id: 'retained',
        userId: 'user',
        idempotencyKey: 'retained',
        type: 'event',
        createdAt: new Date(),
        readAt: null,
        archivedAt: null,
    }
    const legacy = await model.present(retained)
    expect(legacy).toMatchObject({ name: null, schemaStatus: 'legacy' })
    expect(isCurrentNotification(legacy)).toBe(false)
    expect(clientIsCurrentNotification(legacy)).toBe(false)
    expect(await model.present({ ...retained, name: null })).toMatchObject({ name: null, schemaStatus: 'legacy' })
    const current = await model.present({ ...retained, name: 'Saved' })
    expect(current).toMatchObject({
        name: 'Saved',
        optional: null,
        schemaStatus: 'current',
    })
    expect(isCurrentNotification(current)).toBe(true)
    expect(clientIsCurrentNotification(current)).toBe(true)
})

it('validates headless content and query bounds cleanly', () => {
    expect(contentSchema.parse({ type: 'test', extra: 'ignored' })).toEqual({ type: 'test' })
    expect(contentSchema.safeParse({ type: '' }).success).toBe(false)
    expect(contentSchema.safeParse({ type: 'x'.repeat(101) }).success).toBe(false)
    expect(contentSchema.safeParse({}).success).toBe(false)
    expect(listQuerySchema.safeParse({ limit: 101 }).success).toBe(false)
    expect(listQuerySchema.safeParse({ cursor: '' }).success).toBe(false)
    expect(listQuerySchema.parse({})).toEqual({
        limit: 20,
        read: 'all',
        archived: 'unarchived',
    })
})

it('rejects undefined, missing, and null-range values in scopeWhere and falls back safely in present', async () => {
    const model = createNotificationModel(
        {
            orgId: { type: 'string' },
            secret: { type: 'string', returned: false },
            payload: { type: 'json', required: false },
        },
        undefined,
    )
    expect(() => model.scopeWhere({ where: [{ field: 'orgId', value: undefined }] })).toThrow(/denied|invalid/iu)
    expect(() => model.scopeWhere({ where: [{ field: 'orgId' }] })).toThrow(/denied|invalid/iu)
    expect(() => model.scopeWhere({ where: [{ field: 'createdAt', operator: 'gt', value: null }] })).toThrow(
        /denied|invalid/iu,
    )
    expect(() => model.scopeWhere({ where: [{ field: 'title', value: 'x' }] })).toThrow(/denied|invalid/iu)
    await expect(
        model.prepare({
            type: 'event',
            orgId: 'org-1',
            secret: 's',
            payload: JSON.parse('{"__proto__":{"polluted":true}}'),
        }),
    ).rejects.toThrow(/denied|invalid/iu)
    const malformed: StoredNotification = {
        id: 'bad',
        userId: 'user',
        idempotencyKey: 'bad',
        type: '',
        createdAt: new Date(),
        readAt: null,
        archivedAt: null,
        orgId: 'org-1',
    }
    const presentedMalformed = await model.present(malformed)
    expect(presentedMalformed).toMatchObject({ id: 'bad', type: '', schemaStatus: 'legacy' })
    expect(presentedMalformed).not.toHaveProperty('title')
    expect(presentedMalformed).not.toHaveProperty('body')
    expect(presentedMalformed).not.toHaveProperty('actions')
    const missingPrivate: StoredNotification = {
        id: 'ok',
        userId: 'user',
        idempotencyKey: 'ok',
        type: 'event',
        createdAt: new Date(),
        readAt: null,
        archivedAt: null,
        orgId: 'org-1',
    }
    expect(await model.present(missingPrivate)).toMatchObject({ id: 'ok', schemaStatus: 'current' })
})

it('normalizes plain-object undefined properties in JSON fields and rejects invalid structures and bounds', async () => {
    const model = createNotificationModel(
        {
            payload: { type: 'json', required: false },
            defaulted: { type: 'json', defaultValue: () => ({ a: 1, b: undefined }) },
            transformed: {
                type: 'json',
                required: false,
                validator: { output: z.object({ a: z.number(), b: z.string().optional() }) },
            },
        },
        undefined,
    )
    const first = await model.prepare({
        type: 'event',
        payload: {
            a: 1,
            b: undefined,
            nested: { keep: true, drop: undefined },
            list: [{ ok: 'yes', skip: undefined }],
        },
    })
    const second = await model.prepare({
        type: 'event',
        payload: { a: 1, nested: { keep: true }, list: [{ ok: 'yes' }] },
    })
    expect(first.content.payload).toEqual({ a: 1, nested: { keep: true }, list: [{ ok: 'yes' }] })
    expect(Object.hasOwn(first.content.payload as object, 'b')).toBe(false)
    expect(first.content.defaulted).toEqual({ a: 1 })
    expect(Object.hasOwn(first.content.defaulted as object, 'b')).toBe(false)
    expect(first.contentHash).toBe(second.contentHash)

    let okDeep: Record<string, unknown> = { leaf: 1 }
    for (let i = 0; i < 31; i++) okDeep = { child: okDeep }
    const exactArray = Array.from({ length: 9_999 }, (_, i) => i)
    const okPrepared = await model.prepare({ type: 'event', payload: okDeep })
    expect(okPrepared.content.payload).toEqual(okDeep)
    const exactPrepared = await model.prepare({ type: 'event', payload: exactArray })
    expect(exactPrepared.content.payload).toHaveLength(9_999)

    let deep: Record<string, unknown> = { leaf: 1 }
    for (let i = 0; i < 32; i++) deep = { child: deep }
    const largeArray = Array.from({ length: 10_000 }, (_, i) => i)
    const extraPropArray = Object.assign([1, 2], { extra: true })
    const getterObject = Object.defineProperty({}, 'x', { enumerable: true, get: () => 1 })
    const nonEnumerableObject = Object.defineProperty({}, 'x', { enumerable: false, value: 1 })
    class CustomBox {
        value = 1
    }
    for (const bad of [
        [undefined],
        { list: [undefined] },
        { value: Number.POSITIVE_INFINITY },
        { value: Number.NEGATIVE_INFINITY },
        extraPropArray,
        getterObject,
        nonEnumerableObject,
        new CustomBox(),
        deep,
        largeArray,
    ]) {
        await expect(model.prepare({ type: 'event', payload: bad })).rejects.toMatchObject({
            body: { code: 'NOTIFICATION_INVALID_FIELDS' },
        })
    }

    const row: StoredNotification = {
        id: 'json-out',
        userId: 'user',
        idempotencyKey: 'json-out',
        type: 'event',
        payload: null,
        defaulted: { a: 1 },
        transformed: { a: 1, b: undefined },
        createdAt: new Date(),
        readAt: null,
        archivedAt: null,
    }
    const presented = await model.present(row)
    expect(presented).toMatchObject({ schemaStatus: 'current', transformed: { a: 1 } })
    expect(Object.hasOwn((presented as { transformed: object }).transformed, 'b')).toBe(false)

    const invalidOutputModel = createNotificationModel(
        {
            transformed: {
                type: 'json',
                required: false,
                validator: { output: z.unknown().transform(() => [undefined]) },
            },
        },
        undefined,
    )
    const legacyOut = await invalidOutputModel.present({
        id: 'json-bad-out',
        userId: 'user',
        idempotencyKey: 'json-bad-out',
        type: 'event',
        transformed: { ok: true },
        createdAt: new Date(),
        readAt: null,
        archivedAt: null,
    })
    expect(legacyOut).toMatchObject({ schemaStatus: 'legacy', transformed: null })
})
