import { expect, it } from 'vite-plus/test'

import { notificationDateHeader as clientDateHeader } from '../../packages/better-notif/src/client'
import { notificationDateHeader as serverDateHeader } from '../../packages/better-notif/src/index'
import {
    decodeNotificationDates,
    encodeNotificationDates,
    notificationDateDepthLimit,
    notificationDateHeader,
    notificationDateLimit,
    notificationDateNodeLimit,
    notificationDatePathLimit,
    parseNotificationTransport,
} from '../../packages/better-notif/src/transport'

it('restores only actual dates and rejects malformed metadata or prototype-traversing paths', () => {
    expect(serverDateHeader).toBe(notificationDateHeader)
    expect(clientDateHeader).toBe(notificationDateHeader)
    const iso = '2026-01-01T00:00:00.000Z'
    const data = { nested: [{ date: new Date(iso), text: iso }], nullable: null }
    const paths = decodeNotificationDates(encodeNotificationDates(data))
    expect(parseNotificationTransport(JSON.stringify(data), paths)).toEqual(data)
    for (const invalid of [
        [],
        ['missing'],
        ['nested', '01', 'date'],
        ['__proto__', 'polluted'],
        ['nested', '0', 'constructor'],
        ['nullable'],
        Array.from({ length: notificationDateDepthLimit + 1 }, () => 'a'),
    ])
        expect(() => parseNotificationTransport(JSON.stringify(data), [invalid])).toThrow(TypeError)
    expect(() =>
        parseNotificationTransport(JSON.stringify(data), [
            ['nested', '0', 'date'],
            ['nested', '0', 'date'],
        ]),
    ).toThrow(TypeError)
    for (const metadata of [
        [],
        { v: 2, paths: [] },
        { v: 1, paths: [], extra: true },
        { v: 1, paths: [123] },
        { v: 1, paths: [[]] },
        { v: 1, paths: [['__proto__']] },
        { v: 1, paths: [Array.from({ length: notificationDateDepthLimit + 1 }, () => 'a')] },
        { v: 1, paths: Array.from({ length: notificationDatePathLimit + 1 }, (_, i) => [`f${i}`]) },
    ])
        expect(() => decodeNotificationDates(JSON.stringify(metadata))).toThrow(TypeError)
    for (const missing of [null, '']) {
        expect(() => decodeNotificationDates(missing)).toThrow(TypeError)
        expect(() => decodeNotificationDates(missing)).toThrow(
            `Missing notification date metadata (${notificationDateHeader}). If calling cross-origin, ensure Access-Control-Expose-Headers includes ${notificationDateHeader}.`,
        )
    }
    expect(() => decodeNotificationDates(' '.repeat(notificationDateLimit + 1))).toThrow(
        'Missing or oversized notification date metadata',
    )
    expect(() => parseNotificationTransport(JSON.stringify({ date: 'invalid' }), [['date']])).toThrow(TypeError)
    expect(() => parseNotificationTransport(JSON.stringify({ date: '2026-01-01T00:00:00Z' }), [['date']])).toThrow(
        TypeError,
    )
    expect(Object.prototype).not.toHaveProperty('polluted')
    const unicode = { '\u65e5\ud83d\udcc5': new Date(iso) }
    const header = encodeNotificationDates(unicode)
    expect(header).not.toMatch(/[^\x20-\x7e]/u)
    expect(parseNotificationTransport(JSON.stringify(unicode), decodeNotificationDates(header))).toEqual(unicode)
    expect(notificationDateLimit).toBe(8192)
    expect(() => encodeNotificationDates({ ['x'.repeat(notificationDateLimit)]: new Date(iso) })).toThrow(RangeError)
})

it('bounds full pages with array paths without converting mixed strings or nulls', () => {
    const date = new Date('2026-01-01T00:00:00.000Z')
    const data = {
        notifications: Array.from({ length: 100 }, (_, index) => ({
            createdAt: date,
            readAt: index % 2 ? date : null,
            archivedAt: date,
        })),
    }
    const header = encodeNotificationDates(data)
    expect(header.length).toBeLessThan(200)
    expect(parseNotificationTransport(JSON.stringify(data), decodeNotificationDates(header))).toEqual(data)
    const mixed = { values: [{ date }, { date: date.toISOString() }, { date: null }] }
    const paths = decodeNotificationDates(encodeNotificationDates(mixed))
    expect(paths).toEqual([['values', '0', 'date']])
    expect(parseNotificationTransport(JSON.stringify(mixed), paths)).toEqual(mixed)
    expect(() =>
        parseNotificationTransport(JSON.stringify(data), [
            ['notifications', '*', 'createdAt'],
            ['notifications', '0', 'createdAt'],
        ]),
    ).toThrow(TypeError)
    expect(() => parseNotificationTransport(JSON.stringify({ values: [date, 'invalid'] }), [['values', '*']])).toThrow(
        TypeError,
    )
    expect(() => parseNotificationTransport(JSON.stringify({ values: [{}, {}] }), [['values', '*', 'date']])).toThrow(
        TypeError,
    )
    const partial = { values: [{ date }, {}, { date: null }] }
    expect(
        parseNotificationTransport(JSON.stringify(partial), decodeNotificationDates(encodeNotificationDates(partial))),
    ).toEqual(partial)
    const legacy = { values: [{ date }, { date: new Date(Number.NaN) }] }
    expect(
        parseNotificationTransport(JSON.stringify(legacy), decodeNotificationDates(encodeNotificationDates(legacy))),
    ).toEqual({ values: [{ date }, { date: null }] })
})

it('coalesces nested array date paths within the header budget', () => {
    const date = new Date('2026-01-01T00:00:00.000Z')
    const data = {
        notifications: Array.from({ length: 100 }, () => ({
            createdAt: date,
            events: [{ at: date }, { at: date }],
        })),
    }
    const header = encodeNotificationDates(data)
    expect(header.length).toBeLessThan(200)
    expect(parseNotificationTransport(JSON.stringify(data), decodeNotificationDates(header))).toEqual(data)
})

it('enforces aligned traversal limits and rejects non-array wildcards', () => {
    expect(notificationDateDepthLimit).toBe(32)
    expect(notificationDatePathLimit).toBe(512)
    expect(notificationDateNodeLimit).toBe(100_000)

    const date = new Date('2026-01-01T00:00:00.000Z')
    let exactDepth: Record<string, unknown> = { d: date }
    for (let i = 0; i < notificationDateDepthLimit - 1; i++) exactDepth = { n: exactDepth }
    expect(
        parseNotificationTransport(
            JSON.stringify(exactDepth),
            decodeNotificationDates(encodeNotificationDates(exactDepth)),
        ),
    ).toEqual(exactDepth)

    const tooDeep = { n: exactDepth }
    expect(() => encodeNotificationDates(tooDeep)).toThrow(RangeError)

    const cyclic: Record<string, unknown> = { date }
    cyclic.self = cyclic
    expect(() => encodeNotificationDates(cyclic)).toThrow(RangeError)

    expect(() => encodeNotificationDates({ '*': date })).toThrow(RangeError)
    expect(() => encodeNotificationDates({ '*': { nested: date } })).toThrow(RangeError)
    expect(() =>
        encodeNotificationDates(Object.defineProperty({}, '__proto__', { value: date, enumerable: true })),
    ).toThrow(RangeError)
    expect(() => encodeNotificationDates({ constructor: date })).toThrow(RangeError)
    expect(() => encodeNotificationDates({ prototype: { nested: date } })).toThrow(RangeError)
    expect(encodeNotificationDates({ '*': 'plain-text' })).toBe('{"v":1,"paths":[]}')

    const maxPaths = Object.fromEntries(Array.from({ length: notificationDatePathLimit }, (_, i) => [`d${i}`, date]))
    expect(decodeNotificationDates(encodeNotificationDates(maxPaths))).toHaveLength(notificationDatePathLimit)
    const tooManyPaths = { ...maxPaths, extra: date }
    expect(() => encodeNotificationDates(tooManyPaths)).toThrow(RangeError)

    const largeArray = Array.from({ length: 100 }, () => ({
        a: date,
        b: date,
        c: date,
        d: date,
        e: date,
        f: date,
    }))
    expect(decodeNotificationDates(encodeNotificationDates(largeArray))).toHaveLength(6)

    const tooManyNodes = {
        items: Array.from({ length: notificationDateNodeLimit + 1 }, () => 1),
    }
    expect(() => encodeNotificationDates(tooManyNodes)).toThrow(RangeError)

    const nonArrayWildcard = { items: [{ sub: {} }, { sub: [{ date }] }] }
    expect(() =>
        parseNotificationTransport(JSON.stringify(nonArrayWildcard), [['items', '*', 'sub', '*', 'date']]),
    ).toThrow(TypeError)
    expect(() =>
        parseNotificationTransport(
            JSON.stringify({ x: date }),
            Array.from({ length: notificationDatePathLimit + 1 }, (_, i) => [`f${i}`]),
        ),
    ).toThrow(TypeError)
})
