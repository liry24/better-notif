import { expect, it } from 'vite-plus/test'

import {
    inboxActionField,
    inboxFields,
    isSafeNotificationHref,
    safeHrefSchema,
} from '../../packages/better-notif/src/presets'

it('accepts safe relative and HTTP(S) hrefs while rejecting XSS, open redirects, credentials, and control chars', () => {
    for (const valid of [
        '/',
        '/notifications',
        '/items/1?tab=all#details',
        'https://example.com',
        'http://localhost:3000/callback?a=1#b',
        'https://example.com:8443/path',
        '/items/🎉',
        '/'.padEnd(2048, 'a'),
    ]) {
        expect(isSafeNotificationHref(valid), valid).toBe(true)
    }

    for (const invalid of [
        '',
        '   ',
        ' /foo',
        '/foo ',
        '//evil.com',
        '//evil.com/path',
        '/\\evil.com',
        '\\evil.com',
        'items/1',
        'javascript:alert(1)',
        'JAVASCRIPT:alert(1)',
        'java\tscript:alert(1)',
        'data:text/html,<script>alert(1)</script>',
        'vbscript:msgbox(1)',
        'file:///etc/passwd',
        'mailto:user@example.com',
        'https:evil.com',
        'https:/evil.com',
        'https://user:pass@example.com',
        'https://user@example.com',
        'https://:pass@example.com',
        'https://@example.com',
        'https://:@example.com',
        'https://example.com/a\\b',
        '/foo\nbar',
        '/foo\u0000bar',
        '/foo\u007fbar',
        '/foo\u0080bar',
        '/foo\u009fbar',
        '/foo\ud800bar',
        '/foo\udc00bar',
        '/foo\udc00\ud800bar',
        '/'.padEnd(2049, 'a'),
        123 as unknown as string,
    ]) {
        expect(isSafeNotificationHref(invalid), JSON.stringify(invalid)).toBe(false)
    }
})

it('validates safeHrefSchema, inboxFields, and inboxActionField cleanly', async () => {
    expect(await safeHrefSchema['~standard'].validate('  /items/42  ')).toEqual({ value: '/items/42' })
    expect(await safeHrefSchema['~standard'].validate('  javascript:alert(1)  ')).toHaveProperty('issues')

    const defaults = inboxFields()
    expect(defaults.title.required).toBe(true)
    expect(defaults.body.required).toBe(false)
    expect(defaults.href.required).toBe(false)
    expect(await defaults.title.validate['~standard'].validate('  Hello  ')).toEqual({ value: 'Hello' })
    expect(await defaults.title.validate['~standard'].validate('   ')).toHaveProperty('issues')
    expect(await defaults.title.validate['~standard'].validate('x'.repeat(201))).toHaveProperty('issues')
    expect(await defaults.body.validate['~standard'].validate(null)).toEqual({ value: null })
    expect(await defaults.body.validate['~standard'].validate('  Body  ')).toEqual({ value: 'Body' })
    expect(await defaults.body.validate['~standard'].validate('   ')).toHaveProperty('issues')
    expect(await defaults.href.validate['~standard'].validate(null)).toEqual({ value: null })
    expect(await defaults.href.validate['~standard'].validate('  https://example.com  ')).toEqual({
        value: 'https://example.com',
    })
    expect(await defaults.href.validate['~standard'].validate('//evil.com')).toHaveProperty('issues')

    const bounded = inboxFields({ titleMaxLength: 5, bodyMaxLength: 8 })
    expect(await bounded.title.validate['~standard'].validate('123456')).toHaveProperty('issues')
    expect(await bounded.body.validate['~standard'].validate('123456789')).toHaveProperty('issues')
    expect(() => inboxFields({ titleMaxLength: 0 })).toThrow(RangeError)
    expect(() => inboxFields({ bodyMaxLength: -1 })).toThrow(RangeError)
    expect(() => inboxFields({ titleMaxLength: 1.5 })).toThrow(RangeError)

    const actionField = inboxActionField(2)
    expect(actionField.actions.defaultValue()).toEqual([])
    expect(actionField.actions.defaultValue()).not.toBe(actionField.actions.defaultValue())
    expect(
        await actionField.actions.validate['~standard'].validate([
            { label: '  View  ', href: '  /items/1  ' },
            { label: 'Docs', href: 'https://example.com/docs' },
        ]),
    ).toEqual({
        value: [
            { label: 'View', href: '/items/1' },
            { label: 'Docs', href: 'https://example.com/docs' },
        ],
    })
    expect(
        await actionField.actions.validate['~standard'].validate([
            { label: '1', href: '/1' },
            { label: '2', href: '/2' },
            { label: '3', href: '/3' },
        ]),
    ).toHaveProperty('issues')
    expect(
        await actionField.actions.validate['~standard'].validate([{ label: 'x'.repeat(81), href: '/1' }]),
    ).toHaveProperty('issues')
    expect(
        await actionField.actions.validate['~standard'].validate([{ label: 'Bad', href: 'javascript:alert(1)' }]),
    ).toHaveProperty('issues')
    expect(() => inboxActionField(0)).toThrow(RangeError)
    expect(() => inboxActionField(1.5)).toThrow(RangeError)
    expect(
        await actionField.actions.validate['~standard'].validate([
            { id: ' view ', label: 'View', href: '/items/1' },
            { id: 'open', label: 'View', href: '/items/1' },
        ]),
    ).toEqual({
        value: [
            { id: 'view', label: 'View', href: '/items/1' },
            { id: 'open', label: 'View', href: '/items/1' },
        ],
    })
    expect(
        await actionField.actions.validate['~standard'].validate([
            { id: 'dup', label: 'A', href: '/a' },
            { id: 'dup', label: 'B', href: '/b' },
        ]),
    ).toHaveProperty('issues')
    expect(
        await actionField.actions.validate['~standard'].validate([
            { label: 'View', href: '/items/1' },
            { label: 'View', href: '/items/1' },
        ]),
    ).toHaveProperty('issues')
    expect(
        await actionField.actions.validate['~standard'].validate([{ id: '   ', label: 'Blank', href: '/a' }]),
    ).toHaveProperty('issues')
})
