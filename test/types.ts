function keep(..._values: unknown[]) {}
import type { InferDBValueType } from '@better-auth/core/db'
import { betterAuth } from 'better-auth'
import { createAuthClient } from 'better-auth/client'
import { createAuthClient as reactClient } from 'better-auth/react'
import { createAuthClient as vueClient } from 'better-auth/vue'
import * as v from 'valibot'
import * as z from 'zod'

import {
    isCurrentNotification as clientIsCurrentNotification,
    matchNotification as clientMatchNotification,
    notificationClient,
    notificationDateHeader as clientDateHeader,
} from '../packages/better-notif/src/client'
import type {
    CurrentNotification as ClientCurrentNotification,
    InferCurrentNotification as ClientInferCurrentNotification,
    InferLegacyNotification as ClientInferLegacyNotification,
    InferNotification as ClientInferNotification,
    InferNotificationInput as ClientInferNotificationInput,
    LegacyNotification as ClientLegacyNotification,
} from '../packages/better-notif/src/client'
import {
    allowAllScope,
    drainSendNotification,
    isCurrentNotification,
    iterateSendNotification,
    matchNotification,
    notification,
    notificationDateHeader,
    scopeIn,
} from '../packages/better-notif/src/index'
import type {
    CurrentNotification,
    DrainSendSummary,
    InferCurrentNotification,
    InferLegacyNotification,
    InferNotification,
    InferNotificationInput,
    LegacyNotification,
    Notification,
    NotificationAfterHook,
    NotificationField,
    NotificationFieldFilters,
    NotificationFields,
    NotificationFilter,
    NotificationHookResult,
    NotificationInput,
    NotificationListQuery,
    NotificationOperation,
    NotificationTypes,
    UserNotificationQuery,
} from '../packages/better-notif/src/index'
import {
    inboxActionField,
    inboxFields,
    isSafeNotificationHref,
    safeHrefSchema,
    type NotificationAction,
} from '../packages/better-notif/src/presets'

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
            assertType<Equal<typeof hook, NotificationAfterHook>>(true)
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
    notification({
        recipient: { accounts: false, sessions: false },
        access: { list: () => allowAllScope },
    })
    notification({
        fields: { category: { type: 'string' } },
        access: { list: () => scopeIn('category', ['a', 'b']) },
    })
}

export async function typeExtractionAndUxContracts() {
    const typedPlugin = notification({ fields, types })
    const typedClientPlugin = notificationClient<typeof typedAuth>()
    const openPlugin = notification({
        fields: { ...inboxFields(), ...inboxActionField() },
    })
    const openAuth = betterAuth({ plugins: [openPlugin] })

    assertType<Equal<typeof notificationDateHeader, 'x-better-notif-date-paths'>>(true)
    assertType<Equal<typeof clientDateHeader, 'x-better-notif-date-paths'>>(true)

    assertType<Equal<InferNotification<typeof typedAuth>, Notification<typeof fields, typeof types>>>(true)
    assertType<Equal<InferNotification<typeof typedPlugin>, Notification<typeof fields, typeof types>>>(true)
    assertType<Equal<InferNotification<typeof typedClientPlugin>, Notification<typeof fields, typeof types>>>(true)
    assertType<Equal<InferNotification<typeof typedClient>, Notification<typeof fields, typeof types>>>(true)
    assertType<Equal<InferNotification<typeof typedReact>, Notification<typeof fields, typeof types>>>(true)
    assertType<Equal<InferNotification<typeof typedVue>, Notification<typeof fields, typeof types>>>(true)
    assertType<Equal<ClientInferNotification<typeof typedClient>, Notification<typeof fields, typeof types>>>(true)

    assertType<Equal<InferCurrentNotification<typeof typedAuth>, CurrentNotification<typeof fields, typeof types>>>(
        true,
    )
    assertType<
        Equal<
            InferCurrentNotification<typeof typedAuth, 'invoice'>,
            Extract<CurrentNotification<typeof fields, typeof types>, { type: 'invoice' }>
        >
    >(true)
    assertType<
        Equal<
            ClientInferCurrentNotification<typeof typedClient, 'post'>,
            Extract<CurrentNotification<typeof fields, typeof types>, { type: 'post' }>
        >
    >(true)
    assertType<Equal<InferLegacyNotification<typeof typedAuth>, LegacyNotification<typeof fields, typeof types>>>(true)
    assertType<
        Equal<ClientInferLegacyNotification<typeof typedClient>, LegacyNotification<typeof fields, typeof types>>
    >(true)
    assertType<Equal<InferNotificationInput<typeof typedAuth>, NotificationInput<typeof fields, typeof types>>>(true)
    assertType<Equal<InferNotificationInput<typeof typedPlugin>, NotificationInput<typeof fields, typeof types>>>(true)
    assertType<Equal<InferNotificationInput<typeof typedClient>, NotificationInput<typeof fields, typeof types>>>(true)
    assertType<Equal<InferNotificationInput<typeof typedReact>, NotificationInput<typeof fields, typeof types>>>(true)
    assertType<Equal<InferNotificationInput<typeof typedVue>, NotificationInput<typeof fields, typeof types>>>(true)
    assertType<
        Equal<ClientInferNotificationInput<typeof typedClientPlugin>, NotificationInput<typeof fields, typeof types>>
    >(true)
    assertType<Equal<ClientInferNotificationInput<typeof typedClient>, NotificationInput<typeof fields, typeof types>>>(
        true,
    )

    // Clean fallbacks for minimal plugin markers
    assertType<Equal<InferNotification<{ id: 'notification' }>, Notification>>(true)
    assertType<Equal<InferNotification<{ $InferServerPlugin: { id: 'notification' } }>, Notification>>(true)
    assertType<Equal<InferNotification<{ options: { plugins: [] } }>, Notification>>(true)
    assertType<Equal<InferNotificationInput<{ id: 'notification' }>, NotificationInput>>(true)

    // Preset types & required:false null passthrough
    const presetInput: InferNotificationInput<typeof openAuth> = {
        type: 'announcement',
        title: 'Hello',
        body: null,
        href: null,
        actions: [{ label: 'Open', href: '/home' }],
    }
    const nullableInput: Input = {
        type: 'post',
        slug: 'ok',
        source: 'app',
        nativeAmount: null,
        summary: null,
    }
    const actionCheck: NotificationAction = { label: 'Go', href: '/go' }
    const hrefFieldCheck = { type: 'string', validate: safeHrefSchema } satisfies NotificationField
    const hrefAuth = betterAuth({ plugins: [notification({ fields: { href: hrefFieldCheck } })] })
    type HrefNotif = InferCurrentNotification<typeof hrefAuth>
    assertType<Equal<HrefNotif['href'], string>>(true)
    keep(presetInput, nullableInput, actionCheck, isSafeNotificationHref('/ok'))

    // 2-arg isCurrentNotification & matchNotification
    const sample = {} as InferNotification<typeof typedAuth>
    if (isCurrentNotification(sample, 'invoice')) {
        assertType<Equal<typeof sample.amount, number>>(true)
        sample.amount.toFixed()
    }
    // @ts-expect-error Invalid closed notification type literal.
    isCurrentNotification(sample, 'unknown')
    // @ts-expect-error Direct numeric argument is rejected.
    isCurrentNotification(sample, 0)

    const matchedClosed = matchNotification(sample, {
        invoice: (item) => item.amount,
        post: (item) => item.slug.length,
        legacy: (item) => item.type.length,
    })
    assertType<Equal<typeof matchedClosed, number>>(true)
    clientMatchNotification(sample, {
        invoice: (item) => item.amount,
        post: (item) => item.slug,
        legacy: () => null,
    })
    // @ts-expect-error Exhaustive closed match requires every declared type.
    matchNotification(sample, { invoice: () => 1, legacy: () => 0 })
    // @ts-expect-error Exhaustive closed match requires legacy handler.
    matchNotification(sample, { invoice: () => 1, post: () => 2 })

    const openItem = {} as InferNotification<typeof openAuth>
    if (isCurrentNotification(openItem, 'announcement')) {
        assertType<Equal<typeof openItem.type, 'announcement'>>(true)
        assertType<Equal<typeof openItem.title, string>>(true)
        assertType<Equal<typeof openItem.actions, NotificationAction[]>>(true)
    }
    const matchedOpen = matchNotification(openItem, {
        announcement: (item) => {
            assertType<Equal<typeof item.type, 'announcement'>>(true)
            return item.title
        },
        legacy: (item) => item.type,
    })
    assertType<Equal<typeof matchedOpen, string>>(true)
    // @ts-expect-error Open notification match requires legacy handler.
    matchNotification(openItem, { announcement: (item) => item.title })

    // exactOptionalPropertyTypes compatibility on public query/filter types
    const listQuery: NotificationListQuery<typeof fields> = {
        cursor: undefined,
        type: undefined,
        limit: undefined,
        read: undefined,
        archived: undefined,
        fields: undefined,
    }
    const filterFields: NotificationFieldFilters<typeof fields> = {
        source: undefined,
        priority: undefined,
    }
    const mgmtFilter: NotificationFilter<typeof fields> = {
        type: undefined,
        read: undefined,
        archived: undefined,
        createdBefore: undefined,
        fields: undefined,
    }
    const mgmtQuery: UserNotificationQuery<typeof fields> = {
        userIds: 'all',
        ids: undefined,
        cursor: undefined,
        limit: undefined,
        filter: undefined,
    }
    keep(listQuery, filterFields, mgmtFilter, mgmtQuery)

    // Delivery helpers with typedAuth.api.sendNotification
    for await (const page of iterateSendNotification(typedAuth.api.sendNotification, {
        recipients: ['u1', 'u2'],
        idempotencyKey: 'iter',
        notification: { type: 'invoice', amount: '12', source: 'app' },
        limit: undefined,
        cursor: undefined,
        filter: ({ context }) => context?.organizationId === 'org',
    })) {
        assertType<Concrete<typeof page>>(true)
    }
    const summary = await drainSendNotification(typedAuth.api.sendNotification, {
        recipients: 'all',
        idempotencyKey: 'drain',
        notification: { type: 'post', slug: 'hi', source: 'app' },
    })
    assertType<Equal<typeof summary, DrainSendSummary>>(true)

    // Standalone transform: { input, output } inference without contravariance + undefined defaultValue check
    const transformAuth = betterAuth({
        plugins: [
            notification({
                fields: {
                    narrowInputOnly: {
                        type: 'string',
                        transform: {
                            input: (value: number) => String(value),
                        },
                    },
                    standaloneBoth: {
                        type: 'string',
                        transform: {
                            input: (value: number) => String(value),
                            output: (value: string) => Number(value),
                        },
                    },
                    jsonStringOutput: {
                        type: 'json',
                        transform: {
                            output: (value: unknown) => JSON.stringify(value),
                        },
                    },
                    dateStringOutput: {
                        type: 'date',
                        transform: {
                            output: (value: unknown) => String(value),
                        },
                    },
                    booleanNumericOutput: {
                        type: 'boolean',
                        transform: {
                            output: (value: unknown): number => (value ? 1 : 0),
                        },
                    },
                    asyncDateOutput: {
                        type: 'date',
                        transform: {
                            output: async (value: unknown) => ({ raw: String(value) }),
                        },
                    },
                    optionalTransformed: {
                        type: 'string',
                        required: false,
                        transform: {
                            input: (value: { code: number }) => String(value.code),
                            output: (value: string) => Number(value),
                        },
                    },
                    undefinedDefault: {
                        type: 'string',
                        defaultValue: undefined,
                    },
                },
            }),
        ],
    })
    const transformClient = createAuthClient({ plugins: [notificationClient<typeof transformAuth>()] })
    const sentTransformed = await transformAuth.api.sendNotification({
        body: {
            recipients: ['u1'],
            idempotencyKey: 'standalone',
            notification: {
                type: 'event',
                narrowInputOnly: 123,
                standaloneBoth: 456,
                jsonStringOutput: { ok: true },
                dateStringOutput: new Date(),
                booleanNumericOutput: true,
                asyncDateOutput: new Date(),
                optionalTransformed: { code: 7 },
                undefinedDefault: 'required',
            },
        },
    })
    const firstTransformed = sentTransformed.results[0]
    if (firstTransformed?.status === 'created' && isCurrentNotification(firstTransformed.notification)) {
        const rec = firstTransformed.notification
        assertType<Equal<typeof rec.narrowInputOnly, string>>(true)
        assertType<Equal<typeof rec.standaloneBoth, number>>(true)
        assertType<Equal<typeof rec.jsonStringOutput, string | InferDBValueType<'json'>>>(true)
        assertType<Equal<typeof rec.dateStringOutput, string | Date>>(true)
        assertType<Equal<typeof rec.booleanNumericOutput, number | boolean>>(true)
        assertType<Equal<typeof rec.asyncDateOutput, { raw: string }>>(true)
        assertType<Equal<typeof rec.optionalTransformed, number | null>>(true)
    }
    const clientTransformed = await transformClient.notification.list({ query: {} })
    const clientRec = clientTransformed.data?.notifications[0]
    if (clientRec && clientIsCurrentNotification(clientRec)) {
        assertType<Equal<typeof clientRec.standaloneBoth, number>>(true)
        assertType<Equal<typeof clientRec.asyncDateOutput, { raw: string }>>(true)
    }
    await transformAuth.api.sendNotification({
        body: {
            recipients: ['u1'],
            idempotencyKey: 'bad-narrow',
            notification: {
                type: 'event',
                // @ts-expect-error -- narrowed transform.input rejects mismatched string type
                narrowInputOnly: 'wrong-type',
                standaloneBoth: 1,
                jsonStringOutput: { ok: true },
                dateStringOutput: new Date(),
                booleanNumericOutput: true,
                asyncDateOutput: new Date(),
                undefinedDefault: 'present',
            },
        },
    })
    await transformAuth.api.sendNotification({
        body: {
            recipients: ['u1'],
            idempotencyKey: 'missing-undef-default',
            // @ts-expect-error -- { defaultValue: undefined } does not make required field optional
            notification: {
                type: 'event',
                narrowInputOnly: 1,
                standaloneBoth: 1,
                jsonStringOutput: { ok: true },
                dateStringOutput: new Date(),
                booleanNumericOutput: true,
                asyncDateOutput: new Date(),
            },
        },
    })
}
