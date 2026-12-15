import { afterEach, expect, it, vi } from 'vite-plus/test'
import * as z from 'zod'

import { inboxActionField, inboxFields } from '../../packages/better-notif/src/presets'
import { setup } from '../utils'

const cleanups: (() => void)[] = []
afterEach(() => {
    for (const close of cleanups.splice(0)) close()
})

it('integrates better-notif/presets with required:false null passthrough, filtering, and safe href validation', async () => {
    const app = await setup({
        fields: {
            ...inboxFields({ titleMaxLength: 80, bodyMaxLength: 200 }),
            ...inboxActionField(3),
        },
        list: { filters: ['title', 'href'] },
    })
    cleanups.push(app.close)
    const user = await app.user()

    const nullBodyRes = await app.auth.api.sendNotification({
        body: {
            recipients: [user.id],
            idempotencyKey: 'preset-null',
            notification: {
                type: 'inbox',
                title: '  Welcome aboard  ',
                body: null,
                href: null,
            },
        },
    })
    expect(nullBodyRes.results[0]).toMatchObject({
        status: 'created',
        notification: {
            schemaStatus: 'current',
            title: 'Welcome aboard',
            body: null,
            href: null,
            actions: [],
        },
    })

    const richRes = await app.auth.api.sendNotification({
        body: {
            recipients: [user.id],
            idempotencyKey: 'preset-rich',
            notification: {
                type: 'inbox',
                title: 'New comment',
                body: '  Someone replied to your post.  ',
                href: '  /posts/42#comment-1  ',
                actions: [
                    { label: '  View  ', href: ' /posts/42 ' },
                    { label: 'Docs', href: 'https://example.com/docs' },
                ],
            },
        },
    })
    expect(richRes.results[0]).toMatchObject({
        status: 'created',
        notification: {
            schemaStatus: 'current',
            title: 'New comment',
            body: 'Someone replied to your post.',
            href: '/posts/42#comment-1',
            actions: [
                { label: 'View', href: '/posts/42' },
                { label: 'Docs', href: 'https://example.com/docs' },
            ],
        },
    })

    for (const badNotification of [
        { type: 'inbox', title: 'Bad href', href: 'javascript:alert(1)' },
        { type: 'inbox', title: 'Bad redirect', href: '//evil.com/phish' },
        { type: 'inbox', title: 'Bad backslash', href: '/\\evil.com' },
        { type: 'inbox', title: 'Bad creds', href: 'https://user:pass@example.com' },
        {
            type: 'inbox',
            title: 'Bad action',
            actions: [{ label: 'Click', href: 'data:text/html,<script>alert(1)</script>' }],
        },
        {
            type: 'inbox',
            title: 'Too many actions',
            actions: [
                { label: '1', href: '/1' },
                { label: '2', href: '/2' },
                { label: '3', href: '/3' },
                { label: '4', href: '/4' },
            ],
        },
        { type: 'inbox', title: '   ' },
        { type: 'inbox', title: 'Empty body string', body: '   ' },
    ]) {
        await expect(
            app.auth.api.sendNotification({
                body: {
                    recipients: [user.id],
                    idempotencyKey: 'bad',
                    notification: badNotification,
                },
            }),
        ).rejects.toMatchObject({ body: { code: 'NOTIFICATION_INVALID_FIELDS' } })
    }

    const filtered = await app.auth.api.listNotifications({
        headers: user.headers,
        query: { fields: { href: '/posts/42#comment-1' } },
    })
    expect(filtered.total).toBe(1)
    expect(filtered.notifications[0]?.title).toBe('New comment')
})

it('skips input validator for null on required:false fields during sendNotification', async () => {
    const spySchema = z.string().min(1)
    const validateSpy = vi.spyOn(spySchema['~standard'], 'validate')
    const app = await setup({
        fields: {
            note: { type: 'string', required: false, validate: spySchema },
        },
    })
    cleanups.push(app.close)
    const user = await app.user()

    const res = await app.auth.api.sendNotification({
        body: {
            recipients: [user.id],
            idempotencyKey: 'null-passthrough',
            notification: { type: 'note', note: null },
        },
    })
    expect(res.results[0]).toMatchObject({
        status: 'created',
        notification: { note: null, schemaStatus: 'current' },
    })
    expect(validateSpy).not.toHaveBeenCalled()
})
