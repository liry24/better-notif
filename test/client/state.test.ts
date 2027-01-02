import { createAuthClient } from 'better-auth/client'
import type { AuthQueryAtom } from 'better-auth/client'
import { createAuthClient as createReactClient } from 'better-auth/react'
import { createAuthClient as createVueClient } from 'better-auth/vue'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import { effectScope } from 'vue'

import { notificationClient } from '../../packages/better-notif/src/client'
import type { NotificationList } from '../../packages/better-notif/src/client'
import { content, setup } from '../utils'

const cleanups: (() => void)[] = []
beforeEach(() => {
    vi.stubGlobal('window', new EventTarget())
    vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }))
})
afterEach(() => {
    for (const cleanup of cleanups.splice(0).toReversed()) cleanup()
    vi.unstubAllGlobals()
})

async function clientFixture(options?: {
    authenticated?: boolean
    sessionDelayMs?: number
    pluginOptions?: Parameters<typeof notificationClient>[0]
}) {
    const app = await setup()
    cleanups.push(app.close)
    const user = await app.user()
    let cookie = options?.authenticated === false ? '' : user.headers.get('cookie')!
    let holdNextList = false
    let failNextList = false
    const requests: { path: string; type: string | null }[] = []
    const allRequests: string[] = []
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const fetchImpl: typeof fetch = async (input, init) => {
        const request = new Request(input, init)
        request.headers.set('origin', 'http://localhost:3000')
        if (cookie) request.headers.set('cookie', cookie)
        else request.headers.delete('cookie')
        const path = new URL(request.url).pathname
        allRequests.push(path)
        if (path.endsWith('/get-session') && options?.sessionDelayMs) {
            await new Promise((resolve) => setTimeout(resolve, options.sessionDelayMs))
        }
        if (path.startsWith('/api/auth/notification/'))
            requests.push({ path, type: new URL(request.url).searchParams.get('type') })
        if (failNextList && path.endsWith('/notification/list')) {
            failNextList = false
            return new Response(JSON.stringify({ message: 'Temporarily unavailable' }), {
                status: 503,
                headers: { 'content-type': 'application/json' },
            })
        }
        const shouldHold = holdNextList && path.endsWith('/notification/list')
        if (shouldHold) holdNextList = false
        const response = await app.auth.handler(request)
        if (path.endsWith('/sign-out') && response.ok) cookie = ''
        if ((path.endsWith('/sign-in/email') || path.endsWith('/sign-up/email')) && response.ok) {
            const nextCookie = response.headers
                .getSetCookie()
                .map((value) => value.split(';')[0])
                .join('; ')
            if (nextCookie) cookie = nextCookie
        }
        if (shouldHold) {
            started.resolve()
            await release.promise
        }
        return response
    }
    const clientOptions = {
        baseURL: 'http://localhost:3000',
        fetchOptions: { customFetchImpl: fetchImpl, retry: 0 },
        sessionOptions: { refetchOnWindowFocus: false, refetchInterval: 0 },
    }
    const client = createAuthClient({ ...clientOptions, plugins: [notificationClient(options?.pluginOptions)] })
    const list = client.$store.atoms.notifications as AuthQueryAtom<NotificationList>
    const count = client.$store.atoms.unreadNotificationCount as AuthQueryAtom<{ count: number }>
    return {
        app,
        user,
        client,
        clientOptions,
        list,
        count,
        requests,
        allRequests,
        hold: () => {
            holdNextList = true
            return { started: started.promise, release: () => release.resolve() }
        },
        fail: () => {
            failNextList = true
        },
        switchTo: (headers: Headers) => {
            cookie = headers.get('cookie') ?? ''
            client.$store.notify('$sessionSignal')
        },
    }
}

it('shares list/count state, refreshes after mutations, exposes errors, and clears on sign-out without 401 requests', async () => {
    const { app, user, client, list, count, requests, fail, switchTo } = await clientFixture()
    await app.auth.api.sendNotification({
        body: { recipients: [user.id], idempotencyKey: 'client', notification: content },
    })
    cleanups.push(
        list.subscribe(() => {}),
        count.subscribe(() => {}),
    )
    await vi.waitFor(() => expect(list.get().data?.notifications).toHaveLength(1))
    await vi.waitFor(() => expect(count.get().data?.count).toBe(1))
    const id = list.get().data!.notifications[0]!.id
    expect(list.get().data!.notifications[0]!.createdAt).toBeInstanceOf(Date)
    expect((await client.notification.setRead({ id, read: true })).error).toBeNull()
    await vi.waitFor(() => expect(count.get().data?.count).toBe(0))
    expect((await client.notification.setArchived({ id, archived: true })).error).toBeNull()
    await vi.waitFor(() => expect(list.get().data?.notifications).toHaveLength(0))
    await client.notification.refetch({ archived: 'archived' })
    expect(list.get().data?.notifications).toHaveLength(1)
    fail()
    await client.notification.refetch()
    expect(list.get().error?.status).toBe(503)
    expect(list.get().data?.notifications).toHaveLength(1)
    await client.notification.refetch()
    expect(list.get().error).toBeNull()
    const requestsBeforeSignOut = requests.length
    await client.signOut()
    await vi.waitFor(() =>
        expect(list.get()).toMatchObject({ data: null, error: null, isPending: false, isRefetching: false }),
    )
    await vi.waitFor(() =>
        expect(count.get()).toMatchObject({ data: null, error: null, isPending: false, isRefetching: false }),
    )
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(requests).toHaveLength(requestsBeforeSignOut)
    const relogged = await app.ctx.test.login({ userId: user.id })
    switchTo(relogged.headers)
    await vi.waitFor(() => expect(count.get().data?.count).toBe(0))
    await vi.waitFor(() => expect(list.get().data?.notifications).toHaveLength(0))
})

it('refreshes shared state after batch updates and deletion', async () => {
    const { app, user, client, list, count } = await clientFixture()
    for (const key of ['one', 'two'])
        await app.auth.api.sendNotification({
            body: { recipients: [user.id], idempotencyKey: key, notification: content },
        })
    cleanups.push(
        list.subscribe(() => {}),
        count.subscribe(() => {}),
    )
    await vi.waitFor(() => expect(list.get().data?.notifications).toHaveLength(2))
    await vi.waitFor(() => expect(count.get().data?.count).toBe(2))
    const ids = list.get().data!.notifications.map((row) => row.id)
    expect((await client.notification.setReadMany({ ids, read: true })).error).toBeNull()
    await vi.waitFor(() => expect(count.get().data?.count).toBe(0))
    expect((await client.notification.setReadMany({ ids, read: false })).error).toBeNull()
    await vi.waitFor(() => expect(count.get().data?.count).toBe(2))
    expect((await client.notification.setArchivedMany({ ids, archived: true })).error).toBeNull()
    await vi.waitFor(() => expect(list.get().data?.notifications).toHaveLength(0))
    await vi.waitFor(() => expect(count.get().data?.count).toBe(0))
    await client.notification.refetch({ archived: 'all' })
    expect(list.get().data?.notifications).toHaveLength(2)
    expect((await client.notification.delete({ id: ids[0]! })).data).toEqual({
        deleted: true,
        hooks: { status: 'skipped', failed: [] },
    })
    await vi.waitFor(() => expect(list.get().data?.notifications).toHaveLength(1))
    expect((await client.notification.deleteMany({ ids })).error).toBeNull()
    await vi.waitFor(() => expect(list.get().data?.notifications).toHaveLength(0))
})

it('does not let a response from the previous user repopulate shared state', async () => {
    const { app, user, client, list, hold, switchTo } = await clientFixture()
    const second = await app.user()
    const firstSent = await app.auth.api.sendNotification({
        body: {
            recipients: [user.id],
            idempotencyKey: 'first',
            notification: { type: 'first' },
        },
    })
    expect(firstSent.results[0]?.status).toBe('created')
    const secondSent = await app.auth.api.sendNotification({
        body: {
            recipients: [second.id],
            idempotencyKey: 'second',
            notification: { type: 'second' },
        },
    })
    expect(secondSent.results[0]?.status).toBe('created')
    cleanups.push(list.subscribe(() => {}))
    // Server-side arrivals need an explicit refresh if the client already fetched its first page.
    await client.notification.refetch()
    await vi.waitFor(() => expect(list.get()).toMatchObject({ data: { notifications: [{ type: 'first' }] } }))
    const pending = hold()
    const oldRequest = client.notification.refetch()
    await pending.started
    switchTo(second.headers)
    expect(list.get().data).toBeNull()
    await vi.waitFor(() => expect(list.get().data?.notifications[0]?.type).toBe('second'))
    pending.release()
    await oldRequest
    expect(list.get().data?.notifications[0]?.type).toBe('second')
    await client.updateUser({ name: 'Second user updated' })
    await vi.waitFor(() => expect(list.get().data?.notifications[0]?.type).toBe('second'))
})

it('integrates with Vue reactive scopes and React SSR without fetching during SSR', async () => {
    const { app, user, clientOptions } = await clientFixture()
    await app.auth.api.sendNotification({
        body: { recipients: [user.id], idempotencyKey: 'framework', notification: content },
    })
    const vue = createVueClient({ ...clientOptions, plugins: [notificationClient()] })
    const scope = effectScope()
    cleanups.push(() => scope.stop())
    const state = scope.run(() => vue.useNotifications())!
    await vi.waitFor(() => expect(state.value.data?.notifications).toHaveLength(1))
    vi.unstubAllGlobals()
    const fetchSpy = vi.fn<typeof fetch>()
    const react = createReactClient({
        baseURL: 'http://localhost:3000',
        plugins: [notificationClient()],
        fetchOptions: { customFetchImpl: fetchSpy },
    })
    const markup = renderToString(
        createElement(() => {
            const notifications = react.useNotifications()
            return createElement('span', null, notifications.isPending ? 'Loading' : 'Ready')
        }),
    )
    expect(markup).toBe('<span>Loading</span>')
    expect(fetchSpy).not.toHaveBeenCalled()
})

it('keeps query-keyed views independent across pages, mutations, session changes and disposal', async () => {
    const { app, user, client, requests, hold, switchTo } = await clientFixture()
    const replacement = await app.user()
    for (const [owner, type, key] of [
        [user.id, 'alpha', 'a1'],
        [user.id, 'alpha', 'a2'],
        [user.id, 'alpha', 'a3'],
        [user.id, 'beta', 'b'],
        [replacement.id, 'alpha', 'next-a'],
        [replacement.id, 'beta', 'next-b'],
    ] as const)
        await app.auth.api.sendNotification({
            body: { recipients: [owner], idempotencyKey: key, notification: { type } },
        })
    const alpha = client.notification.createQuery({ type: 'alpha', limit: 1 })
    const beta = client.notification.createQuery({ type: 'beta', read: 'unread' })
    const equivalent = client.notification.createQuery({ read: 'unread', type: 'beta' })
    expect(equivalent.key).toBe(beta.key)
    expect(equivalent.notifications).not.toBe(beta.notifications)
    equivalent.dispose()
    cleanups.push(
        () => alpha.dispose(),
        () => beta.dispose(),
        alpha.notifications.subscribe(() => {}),
        beta.notifications.subscribe(() => {}),
    )
    await Promise.all([alpha.refetch(), beta.refetch()])
    await vi.waitFor(() => expect(alpha.notifications.get().data?.total).toBe(3))
    expect(beta.notifications.get().data?.notifications[0]?.userId).toBe(user.id)
    expect(alpha.unreadCount.get().data?.count).toBe(3)
    const firstId = alpha.notifications.get().data!.notifications[0]!.id
    await alpha.nextPage()
    const secondId = alpha.notifications.get().data!.notifications[0]!.id
    expect(secondId).not.toBe(firstId)
    expect(beta.notifications.get().data?.notifications[0]?.userId).toBe(user.id)
    const betaId = beta.notifications.get().data!.notifications[0]!.id
    await client.notification.setRead({ id: betaId, read: true })
    await vi.waitFor(() => expect(beta.notifications.get().data?.notifications).toEqual([]))
    await vi.waitFor(() => expect(beta.unreadCount.get().data?.count).toBe(0))
    expect(alpha.notifications.get().data?.notifications[0]?.id).toBe(secondId)
    expect(
        requests
            .filter((request) => /\/(list|unread-count)$/u.test(request.path))
            .every((request) => request.type === 'alpha' || request.type === 'beta'),
    ).toBe(true)
    const pending = hold()
    const oldResponse = alpha.refetch()
    await pending.started
    switchTo(replacement.headers)
    expect(alpha.notifications.get().data).toBeNull()
    expect(beta.notifications.get().data).toBeNull()
    await vi.waitFor(() => expect(alpha.notifications.get().data?.notifications[0]?.userId).toBe(replacement.id))
    await vi.waitFor(() => expect(beta.notifications.get().data?.notifications[0]?.userId).toBe(replacement.id))
    pending.release()
    await oldResponse
    expect(alpha.notifications.get().data?.notifications[0]?.userId).toBe(replacement.id)
    alpha.dispose()
    const requestsBefore = requests.filter((request) => request.type === 'alpha').length
    await client.notification.setRead({ id: beta.notifications.get().data!.notifications[0]!.id, read: true })
    await vi.waitFor(() => expect(beta.notifications.get().data?.notifications).toEqual([]))
    expect(requests.filter((request) => request.type === 'alpha')).toHaveLength(requestsBefore)
    expect(alpha.notifications.get().data).toBeNull()
})

it('does not fetch query instances during SSR subscriptions', () => {
    vi.unstubAllGlobals()
    const fetchSpy = vi.fn<typeof fetch>()
    const client = createAuthClient({
        baseURL: 'http://localhost:3000',
        plugins: [notificationClient()],
        fetchOptions: { customFetchImpl: fetchSpy },
    })
    const view = client.notification.createQuery({ read: 'unread' })
    const stop = view.notifications.subscribe(() => {})
    expect(view.notifications.get().data).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
    stop()
    view.dispose()
})

it('fires zero notification requests on unauthenticated mount and settles with isPending false', async () => {
    const { client, clientOptions, list, count, requests, allRequests } = await clientFixture({
        authenticated: false,
        sessionDelayMs: 25,
    })
    const queryView = client.notification.createQuery({ read: 'unread' })
    const vue = createVueClient({ ...clientOptions, plugins: [notificationClient()] })
    const scope = effectScope()
    const vueNotifications = scope.run(() => vue.useNotifications())!
    const vueUnreadCount = scope.run(() => vue.useUnreadNotificationCount())!
    cleanups.push(
        () => scope.stop(),
        () => queryView.dispose(),
        list.subscribe(() => {}),
        count.subscribe(() => {}),
        queryView.notifications.subscribe(() => {}),
    )
    await vi.waitFor(() => {
        expect(list.get().isPending).toBe(false)
        expect(count.get().isPending).toBe(false)
        expect(queryView.notifications.get().isPending).toBe(false)
        expect(vueNotifications.value.isPending).toBe(false)
        expect(vueUnreadCount.value.isPending).toBe(false)
    })
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(requests).toEqual([])
    expect(allRequests.some((path) => path.includes('/notification/'))).toBe(false)
    expect(list.get()).toMatchObject({ data: null, error: null, isPending: false, isRefetching: false })
    expect(count.get()).toMatchObject({ data: null, error: null, isPending: false, isRefetching: false })
    expect(queryView.notifications.get()).toMatchObject({
        data: null,
        error: null,
        isPending: false,
        isRefetching: false,
    })
    const lateView = client.notification.createQuery({ archived: 'all' })
    cleanups.push(() => lateView.dispose())
    expect(lateView.notifications.get()).toMatchObject({
        data: null,
        error: null,
        isPending: false,
        isRefetching: false,
    })
    cleanups.push(lateView.notifications.subscribe(() => {}))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(requests).toEqual([])
    expect(lateView.notifications.get()).toMatchObject({
        data: null,
        error: null,
        isPending: false,
        isRefetching: false,
    })
})

it('waits for pending session resolution before fetching on authenticated mount and applies defaultQuery', async () => {
    const { app, user, client, list, count, requests, allRequests, switchTo } = await clientFixture({
        sessionDelayMs: 25,
        pluginOptions: { defaultQuery: { limit: 1, read: 'unread' } },
    })
    const first = (
        await app.auth.api.sendNotification({
            body: { recipients: [user.id], idempotencyKey: 'dq-1', notification: content },
        })
    ).results[0]!
    const second = (
        await app.auth.api.sendNotification({
            body: { recipients: [user.id], idempotencyKey: 'dq-2', notification: content },
        })
    ).results[0]!
    const third = (
        await app.auth.api.sendNotification({
            body: { recipients: [user.id], idempotencyKey: 'dq-3', notification: content },
        })
    ).results[0]!
    if (first.status !== 'created' || second.status !== 'created' || third.status !== 'created')
        throw new Error('Expected created')
    await app.auth.api.setNotificationRead({ headers: user.headers, body: { id: third.notification.id, read: true } })
    cleanups.push(
        list.subscribe(() => {}),
        count.subscribe(() => {}),
    )
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(requests).toEqual([])
    await vi.waitFor(() => expect(list.get().data?.notifications).toHaveLength(1))
    await vi.waitFor(() => expect(count.get().data?.count).toBe(2))
    expect(list.get().data?.total).toBe(2)
    expect(list.get().data?.notifications[0]?.readAt).toBeNull()
    const firstGetSessionIndex = allRequests.findIndex((path) => path.endsWith('/get-session'))
    const firstNotificationIndex = allRequests.findIndex((path) => path.includes('/notification/'))
    expect(firstGetSessionIndex).toBeGreaterThanOrEqual(0)
    expect(firstNotificationIndex).toBeGreaterThan(firstGetSessionIndex)

    await client.notification.refetch({ read: 'read' })
    expect(list.get().data?.total).toBe(1)
    expect(list.get().data?.notifications[0]?.id).toBe(third.notification.id)

    await client.signOut()
    await vi.waitFor(() => expect(list.get()).toMatchObject({ data: null, error: null, isPending: false }))
    const relogged = await app.ctx.test.login({ userId: user.id })
    switchTo(relogged.headers)
    await vi.waitFor(() => expect(list.get().data?.total).toBe(2))
    expect(list.get().data?.notifications).toHaveLength(1)
})

it('resumes fetching automatically when signing in after an unauthenticated mount and sign-out', async () => {
    const { app, client, list, count, requests } = await clientFixture({ authenticated: false })
    const registered = await app.signUp('signin-flow')
    await app.auth.api.sendNotification({
        body: { recipients: [registered.id], idempotencyKey: 'signin-1', notification: content },
    })
    cleanups.push(
        list.subscribe(() => {}),
        count.subscribe(() => {}),
    )
    await vi.waitFor(() => {
        expect(list.get().isPending).toBe(false)
        expect(count.get().isPending).toBe(false)
    })
    expect(requests).toEqual([])
    const signedIn = await client.signIn.email({
        email: 'signin-flow@example.com',
        password: 'a-long-test-password',
    })
    expect(signedIn.error).toBeNull()
    await vi.waitFor(() => expect(list.get().data?.notifications).toHaveLength(1))
    await vi.waitFor(() => expect(count.get().data?.count).toBe(1))
    const countBeforeSignOut = requests.length
    await client.signOut()
    await vi.waitFor(() =>
        expect(list.get()).toMatchObject({ data: null, error: null, isPending: false, isRefetching: false }),
    )
    await vi.waitFor(() =>
        expect(count.get()).toMatchObject({ data: null, error: null, isPending: false, isRefetching: false }),
    )
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(requests).toHaveLength(countBeforeSignOut)
})

it('settles unmounted refetch, view.refetch, view.nextPage, and atom.refetch in a single request under latency', async () => {
    const app = await setup()
    cleanups.push(app.close)
    const user = await app.user()
    for (const key of ['u-1', 'u-2']) {
        await app.auth.api.sendNotification({
            body: { recipients: [user.id], idempotencyKey: key, notification: content },
        })
    }
    const cookie = user.headers.get('cookie') ?? ''

    const makeDelayedClient = () => {
        const listRequests: (string | null)[] = []
        const countRequests: (string | null)[] = []
        const customFetchImpl: typeof fetch = async (input, init) => {
            const request = new Request(input, init)
            request.headers.set('origin', 'http://localhost:3000')
            request.headers.set('cookie', cookie)
            const url = new URL(request.url)
            if (url.pathname.endsWith('/notification/list')) {
                listRequests.push(url.searchParams.get('cursor'))
                await new Promise((resolve) => setTimeout(resolve, 15))
            } else if (url.pathname.endsWith('/notification/unread-count')) {
                countRequests.push(url.searchParams.get('type'))
                await new Promise((resolve) => setTimeout(resolve, 15))
            }
            return app.auth.handler(request)
        }
        const client = createAuthClient({
            baseURL: 'http://localhost:3000',
            plugins: [notificationClient()],
            fetchOptions: { customFetchImpl, retry: 0 },
            sessionOptions: { refetchOnWindowFocus: false, refetchInterval: 0 },
        })
        return { client, listRequests, countRequests }
    }

    const actionCase = makeDelayedClient()
    await actionCase.client.notification.refetch()
    expect(actionCase.listRequests).toHaveLength(1)
    expect(actionCase.countRequests).toHaveLength(1)
    expect(actionCase.client.useNotifications.get().data?.notifications).toHaveLength(2)
    expect(actionCase.client.useUnreadNotificationCount.get().data?.count).toBe(2)

    const atomCase = makeDelayedClient()
    await atomCase.client.useNotifications.get().refetch()
    expect(atomCase.listRequests).toHaveLength(1)
    expect(atomCase.client.useNotifications.get().data?.notifications).toHaveLength(2)
    expect(atomCase.client.useNotifications.get().isPending).toBe(false)
    expect(atomCase.client.useNotifications.get().isRefetching).toBe(false)

    const viewCase = makeDelayedClient()
    const view = viewCase.client.notification.createQuery({ limit: 1 })
    cleanups.push(() => view.dispose())
    await view.refetch()
    expect(viewCase.listRequests).toHaveLength(1)
    expect(viewCase.countRequests).toHaveLength(1)
    expect(view.notifications.get().data?.notifications).toHaveLength(1)
    expect(view.notifications.get().data?.hasMore).toBe(true)

    await view.nextPage()
    expect(viewCase.listRequests).toHaveLength(2)
    expect(viewCase.listRequests[1]).not.toBeNull()
    expect(view.notifications.get().data?.notifications).toHaveLength(1)
    expect(view.notifications.get().data?.hasMore).toBe(false)
    expect(view.notifications.get().isPending).toBe(false)
})

it('synchronizes >3s unmounted sign-out and same-user new-session re-login without leaking cached notifications', async () => {
    const app = await setup({
        fields: { tag: { type: 'string' } },
        list: { filters: ['tag'] },
    })
    cleanups.push(app.close)
    const sessionOne = await app.user('relogin-user')
    const sessionTwo = await app.ctx.test.login({ userId: sessionOne.id })
    const sessionThree = await app.ctx.test.login({ userId: sessionOne.id })
    await app.auth.api.sendNotification({
        body: { recipients: [sessionOne.id], idempotencyKey: 's-1', notification: { type: 'event', tag: 'first' } },
    })

    let activeCookie = sessionOne.headers.get('cookie') ?? ''
    let listFetches = 0
    let failList = false
    const listTags: (string | null)[] = []

    const customFetchImpl: typeof fetch = async (input, init) => {
        const request = new Request(input, init)
        request.headers.set('origin', 'http://localhost:3000')
        if (activeCookie) request.headers.set('cookie', activeCookie)
        else request.headers.delete('cookie')
        const url = new URL(request.url)
        if (url.pathname.endsWith('/notification/list')) {
            listFetches++
            listTags.push(url.searchParams.get('fields'))
            if (failList) {
                return new Response(JSON.stringify({ message: 'Service Unavailable' }), {
                    status: 503,
                    headers: { 'content-type': 'application/json' },
                })
            }
        }
        return app.auth.handler(request)
    }

    const client = createAuthClient({
        baseURL: 'http://localhost:3000',
        plugins: [notificationClient<typeof app.auth>({ defaultQuery: { fields: { tag: 'first' } } })],
        fetchOptions: { customFetchImpl, retry: 0 },
        sessionOptions: { refetchOnWindowFocus: false, refetchInterval: 0 },
    })
    const listAtom = client.$store.atoms.notifications as AuthQueryAtom<NotificationList>
    const unsub1 = listAtom.subscribe(() => {})
    await vi.waitFor(() => expect(listAtom.get().data?.notifications).toHaveLength(1))

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
        unsub1()
        await vi.advanceTimersByTimeAsync(3500)
    } finally {
        vi.useRealTimers()
    }

    // Sign out while unmounted, notify $sessionSignal, then invoke refetch(): must refresh session and send 0 notification fetches.
    activeCookie = ''
    const fetchesBeforeSignout = listFetches
    client.$store.notify('$sessionSignal')
    await client.notification.refetch()
    expect(listFetches).toBe(fetchesBeforeSignout)
    expect(listAtom.get().data).toBeNull()
    expect(listAtom.get().isPending).toBe(false)

    // Log back in as the same userId with a second session, refetch custom query, unmount >3s,
    // then silently switch to a third session without firing $sessionSignal.
    activeCookie = sessionTwo.headers.get('cookie') ?? ''
    client.$store.notify('$sessionSignal')
    const unsub2 = listAtom.subscribe(() => {})
    await vi.waitFor(() => expect(listAtom.get().data?.notifications).toHaveLength(1))
    await client.notification.refetch({ read: 'all' })
    expect(listAtom.get().data?.notifications).toHaveLength(1)

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
        unsub2()
        await vi.advanceTimersByTimeAsync(3500)
    } finally {
        vi.useRealTimers()
    }

    activeCookie = sessionThree.headers.get('cookie') ?? ''
    await (client.$store.atoms.session as AuthQueryAtom<unknown>).get().refetch()
    expect(listAtom.get().data).toBeNull()

    // Failing /notification/list on the new session must not retain sessionTwo's cached data and resets defaultQuery.
    failList = true
    await client.useNotifications.get().refetch()
    expect(listAtom.get().data).toBeNull()
    expect(listTags.at(-1)).toBe(JSON.stringify({ tag: 'first' }))
})

it('does not re-enter pending when disposed during resetPage session sync, suppresses intermediate retry errors, and keeps equal JSON data stable', async () => {
    const app = await setup()
    cleanups.push(app.close)
    const user = await app.user('retry-race-user')
    await app.auth.api.sendNotification({
        body: { recipients: [user.id], idempotencyKey: 'rr-1', notification: { type: 'event' } },
    })
    const cookie = user.headers.get('cookie') ?? ''

    // 1. Dispose during resetPage() while unmounted session refresh is in flight.
    let resolveSession: (() => void) | undefined
    let listRequests = 0
    const raceClient = createAuthClient({
        baseURL: 'http://localhost:3000',
        plugins: [notificationClient()],
        fetchOptions: {
            retry: 0,
            customFetchImpl: async (input, init) => {
                const request = new Request(input, init)
                request.headers.set('origin', 'http://localhost:3000')
                request.headers.set('cookie', cookie)
                const url = new URL(request.url)
                if (url.pathname.endsWith('/get-session')) {
                    await new Promise<void>((resolve) => {
                        resolveSession = resolve
                    })
                } else if (url.pathname.endsWith('/notification/list')) {
                    listRequests++
                }
                return app.auth.handler(request)
            },
        },
        sessionOptions: { refetchOnWindowFocus: false, refetchInterval: 0 },
    })
    const raceView = raceClient.notification.createQuery({ limit: 1 })
    raceClient.$store.notify('$sessionSignal')
    const resetPromise = raceView.resetPage()
    await vi.waitFor(() => expect(resolveSession).toBeDefined())
    raceView.dispose()
    expect(raceView.notifications.value.isPending).toBe(false)
    expect(raceView.unreadCount.value.isPending).toBe(false)
    resolveSession!()
    await resetPromise
    expect(raceView.notifications.value.isPending).toBe(false)
    expect(raceView.unreadCount.value.isPending).toBe(false)
    expect(listRequests).toBe(0)

    // 2. Suppress intermediate retry errors until retry attempts are exhausted, and preserve equal JSON data.
    let countAttempts = 0
    let failCountUntil = 1
    const retryClient = createAuthClient({
        baseURL: 'http://localhost:3000',
        plugins: [notificationClient()],
        fetchOptions: {
            retry: { type: 'linear', attempts: 1, delay: 5 },
            customFetchImpl: async (input, init) => {
                const request = new Request(input, init)
                request.headers.set('origin', 'http://localhost:3000')
                request.headers.set('cookie', cookie)
                const url = new URL(request.url)
                if (url.pathname.endsWith('/notification/unread-count')) {
                    countAttempts++
                    if (countAttempts <= failCountUntil) {
                        return new Response(JSON.stringify({ message: 'Transient error' }), {
                            status: 503,
                            headers: { 'content-type': 'application/json' },
                        })
                    }
                }
                return app.auth.handler(request)
            },
        },
        sessionOptions: { refetchOnWindowFocus: false, refetchInterval: 0 },
    })
    const countAtom = retryClient.$store.atoms.unreadNotificationCount as AuthQueryAtom<{ count: number }>
    const observedErrors: unknown[] = []
    const unsub = countAtom.subscribe((state) => {
        if (state.error !== null) observedErrors.push(state.error)
    })
    cleanups.push(unsub)
    await vi.waitFor(() => expect(countAtom.get().data?.count).toBe(1))
    expect(countAttempts).toBe(2)
    expect(observedErrors).toHaveLength(0)

    const firstCountData = countAtom.get().data
    await countAtom.get().refetch()
    expect(countAtom.get().data).toBe(firstCountData)

    // Exhausting retries surfaces the final error.
    failCountUntil = countAttempts + 5
    await countAtom.get().refetch()
    expect(countAtom.get().error).not.toBeNull()
    expect(observedErrors).toHaveLength(1)
})

it('uses incoming session value during unmounted onSet transitions after an errored null session', async () => {
    const app = await setup()
    cleanups.push(app.close)
    const userOne = await app.user('onset-user-1')
    const userTwo = await app.user('onset-user-2')
    const cookieOne = userOne.headers.get('cookie') ?? ''
    let failSession = false

    const client = createAuthClient({
        baseURL: 'http://localhost:3000',
        plugins: [notificationClient()],
        fetchOptions: {
            retry: 0,
            customFetchImpl: async (input, init) => {
                const request = new Request(input, init)
                request.headers.set('origin', 'http://localhost:3000')
                request.headers.set('cookie', cookieOne)
                if (failSession && new URL(request.url).pathname.endsWith('/get-session')) {
                    return new Response(JSON.stringify({ message: 'Unauthorized' }), {
                        status: 401,
                        headers: { 'content-type': 'application/json' },
                    })
                }
                return app.auth.handler(request)
            },
        },
        sessionOptions: { refetchOnWindowFocus: false, refetchInterval: 0 },
    })

    const listAtom = client.$store.atoms.notifications as AuthQueryAtom<NotificationList>
    const sessionAtom = client.$store.atoms.session as AuthQueryAtom<{
        user?: { id?: string | null } | null
        session?: { id?: string | null } | null
    }>

    const unsub = listAtom.subscribe(() => {})
    await vi.waitFor(() => expect(listAtom.get().isPending).toBe(false))

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
        unsub()
        await vi.advanceTimersByTimeAsync(3500)
    } finally {
        vi.useRealTimers()
    }

    failSession = true
    await sessionAtom.value.refetch()
    expect(sessionAtom.value.data).toBeNull()
    expect(sessionAtom.value.error).not.toBeNull()

    client.$store.notify('$sessionSignal')
    sessionAtom.set({
        ...sessionAtom.value,
        data: { user: { id: userTwo.id }, session: { id: 'sess-2' } },
        error: null,
        isPending: false,
        isRefetching: false,
    })
    expect(listAtom.value.isPending).toBe(true)

    sessionAtom.set({
        ...sessionAtom.value,
        data: null,
        error: null,
        isPending: false,
        isRefetching: false,
    })
    expect(listAtom.value.isPending).toBe(false)
})
