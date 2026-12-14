function keep(..._values: unknown[]) {}
import { betterAuth } from 'better-auth'
import { createAuthClient } from 'better-auth/client'
import { createAuthClient as reactClient } from 'better-auth/react'
import { createAuthClient as vueClient } from 'better-auth/vue'
import * as v from 'valibot'
import * as z from 'zod'

import {
    isCurrentNotification as clientIsCurrentNotification,
    notificationClient,
} from '../packages/better-notif/src/client'
import type {
    CurrentNotification as ClientCurrentNotification,
    LegacyNotification as ClientLegacyNotification,
} from '../packages/better-notif/src/client'
import { isCurrentNotification, notification } from '../packages/better-notif/src/index'
import type {
    CurrentNotification,
    LegacyNotification,
    NotificationFields,
    NotificationHookResult,
    NotificationInput,
    NotificationOperation,
    NotificationTypes,
} from '../packages/better-notif/src/index'

type IsAny<T> = 0 extends 1 & T ? true : false
type Concrete<T> = IsAny<T> extends true ? false : unknown extends T ? false : true
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- Generic conditional signatures distinguish exact types, including any.
type Equal<T, U> = (<V>() => V extends T ? 1 : 2) extends <V>() => V extends U ? 1 : 2 ? true : false
function assertType<T extends true>(proof: T) {
    return proof
}
function configure<const F extends NotificationFields, const K extends NotificationTypes>(fields: F, types: K) {
    return notification({ fields, types })
}

const auth = betterAuth({ plugins: [notification({ loadContext: () => ({ organizationIds: ['org-1'] }) })] })
const client = createAuthClient({ plugins: [notificationClient()] })
const react = reactClient({ plugins: [notificationClient()] })
const vue = vueClient({ plugins: [notificationClient()] })
const fields = {
    hidden: { type: 'string', returned: false, input: false, defaultValue: 'internal' },
    priority: { type: 'number', defaultValue: 1 },
    source: { type: 'string' },
    nativeAmount: {
        type: 'number',
        required: false,
        validate: z.string(),
        transform: { input: (value) => (value === null ? null : Number(value)) },
    },
    summary: { type: 'string', required: false, validator: { output: z.string().transform((value) => value.length) } },
} as const satisfies NotificationFields
const types = {
    invoice: { fields: { amount: { type: 'number', validate: z.string().transform(Number) } } },
    post: { fields: { slug: { type: 'string', validate: v.string() } } },
} as const satisfies NotificationTypes
const typedAuth = betterAuth({
    plugins: [
        notification({
            fields,
            types,
            list: { filters: ['amount', 'slug'] },
            loadContext: () => ({ organizationId: 'org' }),
            access: {
                create: ({ changes, record, recipient, session, headers }) => {
                    assertType<Concrete<typeof changes>>(true)
                    assertType<Concrete<typeof record>>(true)
                    assertType<
                        Equal<typeof session, import('../packages/better-notif/src/index').NotificationSession | null>
                    >(true)
                    assertType<Equal<typeof headers, Headers>>(true)
                    if (changes.type === 'invoice') {
                        assertType<Equal<typeof changes.amount, number>>(true)
                        changes.amount.toFixed()
                    }
                    assertType<Equal<typeof recipient.context, { organizationId: string } | undefined>>(true)
                    return true
                },
                list: () => ({ where: [{ field: 'amount', operator: 'gte', value: 0 }] }),
                setRead: ({ changes, record }) => {
                    assertType<Equal<typeof changes.readAt, Date | null>>(true)
                    assertType<Concrete<typeof record>>(true)
                    return true
                },
            },
            hooks: {
                create: {
                    before: ({ changes, record, previous }) => {
                        assertType<Equal<typeof previous, null>>(true)
                        assertType<Equal<typeof changes.summary, string | null>>(true)
                        assertType<Equal<typeof changes.nativeAmount, string | null>>(true)
                        assertType<Concrete<typeof record>>(true)
                        if (changes.type === 'invoice') {
                            assertType<Equal<typeof changes.amount, number>>(true)
                            changes.amount.toFixed()
                        }
                    },
                    after: ({ record: item, recipient }) => {
                        assertType<Concrete<typeof item>>(true)
                        assertType<Concrete<typeof recipient>>(true)
                        assertType<Equal<typeof recipient.context, { organizationId: string } | undefined>>(true)
                        recipient.context?.organizationId.toUpperCase()
                        if (item.schemaStatus === 'current' && item.type === 'invoice') {
                            assertType<Equal<typeof item.amount, number>>(true)
                            assertType<Equal<typeof item.summary, number | null>>(true)
                            assertType<Equal<typeof item.nativeAmount, number | null>>(true)
                            item.amount.toFixed()
                            // @ts-expect-error Fields of another type are absent.
                            item.slug?.toUpperCase()
                            // @ts-expect-error Hooks receive transformed numbers.
                            item.amount.toUpperCase()
                        }
                        if (item.schemaStatus === 'current' && item.type === 'post') {
                            item.slug.toUpperCase()
                            // @ts-expect-error Fields of another type are absent.
                            item.amount.toFixed()
                        }
                        // @ts-expect-error Private fields are omitted from public results and callbacks.
                        keep(item.hidden)
                    },
                },
                setRead: {
                    after: ({ changes: { readAt }, userId }) => {
                        assertType<Equal<typeof readAt, Date | null>>(true)
                        assertType<Equal<typeof userId, string>>(true)
                    },
                },
            },
        }),
    ],
})
const typedClient = createAuthClient({
    plugins: [
        notificationClient<typeof typedAuth>({
            defaultQuery: { limit: 50, read: 'unread', fields: { amount: 12 } },
        }),
    ],
})
const typedReact = reactClient({ plugins: [notificationClient<typeof typedAuth>()] })
const typedVue = vueClient({ plugins: [notificationClient<typeof typedAuth>()] })
const readonlyServerAuth = {
    options: {
        plugins: [notification({ fields, types })] as const,
    },
}
const readonlyClient = createAuthClient({ plugins: [notificationClient<typeof readonlyServerAuth>()] })
type Input = NotificationInput<typeof fields, typeof types>
type GenericClientPlugin = ReturnType<typeof notificationClient>
const configuredAuth = betterAuth({ plugins: [configure(fields, types)] })

export async function schemaTypeContracts() {
    assertType<Concrete<typeof notification>>(true)
    assertType<Concrete<ReturnType<typeof notification>>>(true)
    assertType<Concrete<typeof notificationClient>>(true)
    assertType<Concrete<ReturnType<typeof notificationClient>>>(true)
    assertType<Equal<GenericClientPlugin['id'], 'notification'>>(true)
    assertType<Concrete<ReturnType<GenericClientPlugin['getAtoms']>>>(true)
    assertType<Concrete<ReturnType<GenericClientPlugin['getActions']>>>(true)
    assertType<Concrete<ReturnType<ReturnType<GenericClientPlugin['getActions']>['notification']['createQuery']>>>(true)
    assertType<Concrete<typeof configuredAuth.api.sendNotification>>(true)
    assertType<Concrete<Parameters<typeof configuredAuth.api.sendNotification>[0]>>(true)
    assertType<Concrete<Awaited<ReturnType<typeof configuredAuth.api.sendNotification>>>>(true)
    assertType<Concrete<typeof typedAuth.api.listUserNotifications>>(true)
    assertType<Concrete<typeof typedClient.notification.list>>(true)
    assertType<Concrete<Parameters<typeof typedClient.notification.list>[0]>>(true)
    assertType<Concrete<typeof typedClient.notification.createQuery>>(true)
    assertType<Concrete<ReturnType<typeof typedClient.notification.createQuery>>>(true)
    assertType<Concrete<typeof typedClient.notification.setRead>>(true)
    assertType<Equal<Extract<Input, { type: 'invoice' }>['amount'], string>>(true)
    assertType<Equal<Extract<Input, { type: 'post' }>['slug'], string>>(true)
    const invoice: Input = { type: 'invoice', amount: '12', source: 'app' }
    // @ts-expect-error Kind-specific required slug is missing.
    const missing: Input = { type: 'post', source: 'app' }
    // @ts-expect-error Field validators determine input types.
    const wrongInput: Input = { type: 'invoice', amount: 12, source: 'app' }
    // @ts-expect-error Configured kinds are closed on writes.
    const unknown: Input = { type: 'unknown', source: 'app' }
    // @ts-expect-error Input false is respected.
    const hidden: Input = { ...invoice, hidden: 'injected' }
    // @ts-expect-error Globally required source is required on every kind.
    const commonMissing: Input = { type: 'invoice', amount: '12' }
    keep(missing, wrongInput, unknown, hidden, commonMissing)
    const sent = await typedAuth.api.sendNotification({
        body: {
            recipients: ['one'],
            idempotencyKey: 'key',
            notification: invoice,
            filter: ({ context }) => context?.organizationId === 'org',
        },
    })
    const item = sent.results[0]
    assertType<Concrete<typeof sent>>(true)
    assertType<Concrete<typeof item>>(true)
    if (item?.status === 'created') {
        assertType<Equal<typeof item.hooks, NotificationHookResult>>(true)
    }
    if (
        item?.status === 'created' &&
        item.notification.schemaStatus === 'current' &&
        item.notification.type === 'invoice'
    ) {
        assertType<Equal<typeof item.notification.amount, number>>(true)
        item.notification.amount.toFixed()
    }
    await configuredAuth.api.sendNotification({
        body: {
            recipients: ['one'],
            idempotencyKey: 'bad',
            // @ts-expect-error Generic configuration wrappers preserve closed notification kinds.
            notification: { type: 'unknown', source: 'app' },
        },
    })
    await typedAuth.api.sendNotification({
        body: {
            recipients: ['one'],
            idempotencyKey: 'key',
            // @ts-expect-error Factory endpoint inference preserves per-kind required fields.
            notification: { type: 'post', source: 'app' },
        },
    })
    const list = await typedAuth.api.listUserNotifications({ query: { userIds: ['one'] } })
    const serverItem = list.notifications[0]
    assertType<Concrete<typeof list>>(true)
    assertType<Concrete<typeof serverItem>>(true)
    if (serverItem && isCurrentNotification(serverItem)) {
        assertType<Equal<typeof serverItem, CurrentNotification<typeof fields, typeof types>>>(true)
        if (serverItem.type === 'invoice') serverItem.amount.toFixed()
    }
    if (serverItem && !isCurrentNotification(serverItem)) {
        assertType<Equal<typeof serverItem, LegacyNotification<typeof fields, typeof types>>>(true)
        assertType<Equal<typeof serverItem.amount, unknown>>(true)
        // @ts-expect-error Historical fields cannot be assumed to match the current schema.
        serverItem.amount.toFixed()
    }
    const currentServerItems = list.notifications.filter(isCurrentNotification)
    assertType<Equal<typeof currentServerItems, CurrentNotification<typeof fields, typeof types>[]>>(true)
    keep(currentServerItems)
    const response = await typedClient.notification.list({ query: {} })
    assertType<Concrete<typeof response>>(true)
    assertType<Concrete<typeof response.data>>(true)
    assertType<Equal<NonNullable<typeof response.data>['hooks'], NotificationHookResult>>(true)
    await typedClient.notification.list({ query: { fields: { amount: 12 }, cursor: 'opaque-cursor' } })
    const readonlyRes = await readonlyClient.notification.list({ query: {} })
    const readonlyItem = readonlyRes.data?.notifications[0]
    if (readonlyItem?.schemaStatus === 'current' && readonlyItem.type === 'invoice') {
        assertType<Equal<typeof readonlyItem.amount, number>>(true)
    }
    // @ts-expect-error defaultQuery enforces native filter types.
    notificationClient<typeof typedAuth>({ defaultQuery: { fields: { amount: '12' } } })
    // @ts-expect-error defaultQuery excludes non-returned fields.
    notificationClient<typeof typedAuth>({ defaultQuery: { fields: { hidden: 'internal' } } })
    const view = typedClient.notification.createQuery({ fields: { slug: 'item' }, read: 'unread' })
    const viewed = view.notifications.get().data?.notifications[0]
    assertType<Concrete<typeof viewed>>(true)
    if (viewed?.schemaStatus === 'current' && viewed.type === 'invoice') viewed.amount.toFixed()
    // @ts-expect-error Private fields cannot be used in list filters.
    typedClient.notification.createQuery({ fields: { hidden: 'internal' } })
    // @ts-expect-error Filters consume native database types.
    typedClient.notification.createQuery({ fields: { amount: '12' } })
    // @ts-expect-error Cursor pagination replaces the former offset contract.
    typedClient.notification.createQuery({ offset: 20 })
    const clientItem = response.data?.notifications[0]
    if (clientItem && clientIsCurrentNotification(clientItem)) {
        assertType<Equal<typeof clientItem, ClientCurrentNotification<typeof fields, typeof types>>>(true)
        if (clientItem.type === 'post') {
            assertType<Equal<typeof clientItem.slug, string>>(true)
            // @ts-expect-error An invoice field is absent from post results.
            keep(clientItem.amount)
            assertType<Equal<typeof clientItem.summary, number | null>>(true)
            clientItem.slug.toUpperCase()
        }
    }
    if (clientItem && !clientIsCurrentNotification(clientItem)) {
        assertType<Equal<typeof clientItem, ClientLegacyNotification<typeof fields, typeof types>>>(true)
    }
    const changed = await typedClient.notification.setRead({ id: 'one', read: false })
    assertType<Concrete<typeof changed>>(true)
    if (changed.data?.notification.schemaStatus === 'current' && changed.data.notification.type === 'invoice')
        changed.data.notification.amount.toFixed()
    const batch = await typedClient.notification.setReadMany({ ids: ['one'], read: true })
    const mutation = batch.data?.results[0]
    assertType<Concrete<typeof mutation>>(true)
    if (
        mutation?.status === 'updated' &&
        mutation.notification.schemaStatus === 'current' &&
        mutation.notification.type === 'invoice'
    )
        mutation.notification.amount.toFixed()
    await typedClient.notification.deleteMany({ ids: ['one'] })
    // @ts-expect-error Recipient HTTP APIs cannot accept arbitrary users.
    await typedClient.notification.deleteMany({ ids: ['one'], userIds: 'all' })
    // @ts-expect-error Trusted server maintenance is absent from client inference.
    await typedClient.deleteUserNotifications({ userIds: 'all' })
    // @ts-expect-error Trusted server listing is absent from client inference.
    await typedClient.listUserNotifications({ query: { userIds: 'all' } })
    // @ts-expect-error Server maintenance requires an explicit target.
    await typedAuth.api.deleteUserNotifications({ body: {} })
    const reactItem = typedReact.useNotifications().data?.notifications[0]
    const vueItem = typedVue.useNotifications().value.data?.notifications[0]
    const atomItem = typedClient.useNotifications.get().data?.notifications[0]
    assertType<Concrete<typeof reactItem>>(true)
    assertType<Concrete<typeof vueItem>>(true)
    assertType<Concrete<typeof atomItem>>(true)
    if (reactItem?.schemaStatus === 'current' && reactItem.type === 'invoice') reactItem.amount.toFixed()
    if (vueItem?.schemaStatus === 'current' && vueItem.type === 'invoice') vueItem.amount.toFixed()
    if (atomItem?.schemaStatus === 'current' && atomItem.type === 'invoice') {
        atomItem.amount.toFixed()
        // @ts-expect-error Atom data has the transformed number type.
        atomItem.amount.toUpperCase()
    }
}

export function typeContracts() {
    assertType<Concrete<typeof auth.api.sendNotification>>(true)
    assertType<Concrete<typeof client.notification.list>>(true)
    assertType<Concrete<ReturnType<typeof client.notification.createQuery>>>(true)
    void auth.api.sendNotification({
        body: {
            recipients: ['one-user'],
            idempotencyKey: 'event',
            notification: { type: 'test' },
            filter: ({ user, accounts, sessions, context }) =>
                user.emailVerified &&
                accounts.length >= 0 &&
                sessions.length >= 0 &&
                context?.organizationIds.includes('org-1') === true,
        },
    })
    // @ts-expect-error Missing required idempotency key.
    void auth.api.sendNotification({ body: { recipients: 'all', notification: { type: 'test' } } })
    // @ts-expect-error Server-only delivery must not be inferred on the browser client.
    void client.sendNotification({ body: {} })
    void client.notification.list({ query: { read: 'unread', archived: 'unarchived', limit: 20 } })
    void client.notification.setRead({ id: 'notification', read: true })
    void client.notification.setArchived({ id: 'notification', archived: false })
    void client.notification.refetch({ read: 'all' })
    // @ts-expect-error State mutations require a boolean.
    void client.notification.setRead({ id: 'notification', read: 'yes' })
    // @ts-expect-error Only the supported filters are accepted.
    void client.notification.list({ query: { archived: 'deleted' } })
    const reactState = react.useNotifications()
    const vueState = vue.useNotifications()
    const reactFirst = reactState.data?.notifications[0]
    reactFirst?.type.toUpperCase()
    reactFirst?.createdAt.toISOString()
    // @ts-expect-error Headless notifications do not include built-in title.
    keep(reactFirst?.title)
    // @ts-expect-error Headless notifications do not include built-in actions.
    keep(reactFirst?.actions)
    vueState.value.data?.notifications[0]?.type.toUpperCase()
    return { reactState, vueState }
}

export function callbackTypeContracts() {
    notification({
        schema: { modelName: 'app_notifications', fields: { userId: { fieldName: 'user_id' } } },
        access: { create: () => true, setRead: async () => false, list: async () => ({ where: [] }) },
        hooks: { create: { before: () => {}, after: async () => {} } },
        onHookError: ({ operation, id, userId, hook, error }) => {
            assertType<Equal<typeof operation, NotificationOperation>>(true)
            assertType<Equal<typeof id, string | null>>(true)
            assertType<Equal<typeof userId, string>>(true)
            assertType<Equal<typeof hook, string>>(true)
            assertType<Equal<typeof error, unknown>>(true)
        },
    })
    // @ts-expect-error schema.fields only accepts built-in notification fields.
    notification({ schema: { fields: { unknown: { fieldName: 'unknown_col' } } } })
    // @ts-expect-error schema.fields only accepts fieldName overrides.
    notification({ schema: { fields: { userId: { type: 'number' } } } })
    // @ts-expect-error Access requires an explicit Boolean decision.
    notification({ access: { create: () => {} } })
    // @ts-expect-error Mutation access requires a Boolean, rather than an arbitrary value.
    notification({ access: { setRead: () => 'allow' } })
    // @ts-expect-error List access requires false or a declarative scope.
    notification({ access: { list: () => true } })
    // @ts-expect-error Lifecycle callbacks cannot return Boolean authorization decisions.
    notification({ hooks: { create: { before: () => false } } })
    // @ts-expect-error Async lifecycle callbacks cannot return Boolean authorization decisions.
    notification({ hooks: { setRead: { before: async () => false } } })
    // @ts-expect-error Native storage types remain explicit.
    notification({ types: { post: { fields: { postId: { validate: z.string() } } } } })
    // @ts-expect-error Undeclared title is not a built-in scope field.
    notification({ access: { list: () => ({ where: [{ field: 'title', value: 'x' }] }) } })
    notification({
        fields: { title: { type: 'string' } },
        access: { list: () => ({ where: [{ field: 'title', value: 'x' }] }) },
    })
}
