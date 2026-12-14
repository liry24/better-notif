# better-notif

Typed user notifications for Better Auth with read/unread state, archiving, deletion, and delivery hooks.

```sh
npm install better-notif
```

Requires `better-auth ^1.7.0` and `Node.js >= 22`. SQLite is the tested database.

- **Typed per-notification fields** validated with any Standard Schema library (Zod, Valibot, etc.)
- **Server-only sending** with idempotency keys, recipient filtering, and cursor pagination
- **Reactive client state** for React, Vue, and vanilla JS via Nanostores
- **Composable `access` policies and `hooks`** for authorization and external delivery queues

## Quick Start

### 1. Register the plugin and migrate

```ts
import { betterAuth } from 'better-auth'
import { notification } from 'better-notif'
import * as z from 'zod'

export const auth = betterAuth({
  plugins: [
    notification({
      types: {
        'post.published': {
          fields: {
            postId: { type: 'string', validate: z.string().min(1) },
          },
        },
      },
      list: { filters: ['postId'] },
    }),
  ],
})
```

Generate and apply the schema with the [Better Auth CLI](https://better-auth.com/docs/concepts/cli) (keep the unique `(userId, idempotencyKey)` index for concurrent send safety):

```sh
npx auth@latest generate
npx auth@latest migrate # Built-in SQLite adapter
```

Put shared fields in root `fields`, or omit `types` to accept arbitrary type strings. Use `schema.modelName` and `schema.fields` to map the table name or built-in column names (for example `{ userId: { fieldName: 'user_id' } }`).

### 2. Send from your server

`sendNotification` is server-only (no HTTP route or browser method). Built-in fields include `type`, `title`, optional `body`, and optional `actions`.

```ts
const result = await auth.api.sendNotification({
  body: {
    recipients: ['user-1'], // Array of IDs (up to 10,000) or 'all'
    idempotencyKey: 'post:123:published',
    notification: {
      type: 'post.published',
      title: 'Your post is ready',
      body: 'Click below to view it.',
      postId: '123',
      actions: [{ id: 'view', label: 'View post', href: '/posts/123' }],
    },
  },
})
```

- Each call scans up to **100 recipients**; paginate with `limit` and `nextCursor`.
- Reusing an `idempotencyKey` with identical content returns `duplicate` without replaying hooks; different content returns `NOTIFICATION_IDEMPOTENCY_CONFLICT`.
- Optional `filter` and `loadContext` callbacks select recipients and attach server-only context.

### 3. Use in the browser

```ts
import { createAuthClient } from 'better-auth/react' // Also /vue or /client
import { notificationClient } from 'better-notif/client'
import type { auth } from './auth'

export const authClient = createAuthClient({
  plugins: [
    notificationClient<typeof auth>({
      defaultQuery: { limit: 20, read: 'all' },
    }),
  ],
})
```

Use reactive hooks (`useNotifications()`, `useUnreadNotificationCount()`) or call the session-scoped client methods directly:

```ts
const { data } = await authClient.notification.list({ query: { limit: 20 } })
const item = data?.notifications[0]
if (item?.schemaStatus === 'current' && item.type === 'post.published') {
  console.log(item.postId)
}

await authClient.notification.setRead({ id: 'notification-id', read: true })
await authClient.notification.setArchived({ id: 'notification-id', archived: true })
await authClient.notification.delete({ id: 'notification-id' })
// Bulk variants (up to 100 IDs): setReadMany, setArchivedMany, deleteMany
```

- Every browser route requires a session and scopes queries to the current user.
- Reactive hooks (`useNotifications()`, `useUnreadNotificationCount()`, `createQuery()`) wait for the Better Auth session and skip notification requests while unauthenticated or signed out, settling to `{ data: null, error: null, isPending: false }`.
- Pass `defaultQuery` to `notificationClient({ defaultQuery })` to customize the default `useNotifications()` / `useUnreadNotificationCount()` query.
- For independent filtered views, create a view with `authClient.notification.createQuery({ read: 'unread' })` and call `view.dispose()` on unmount.
- Proxies and CORS configs must preserve and expose `x-better-notif-date-paths` (date transport metadata is capped at 8 KiB) so the client can restore `Date` values.

## Access & Hooks

Use `access` for authorization and `hooks` (`before` / `after`) for side effects like enqueuing email or push delivery.

```ts
notification({
  access: {
    create: ({ recipient }) => recipient.user.emailVerified,
    list: () => ({ where: [{ field: 'type', value: 'post.published' }] }),
    delete: () => false,
  },
  hooks: {
    create: {
      after: async ({ record, recipient, idempotencyKey }) => {
        await enqueueDelivery(record, recipient.context, idempotencyKey)
      },
    },
  },
  onHookError: ({ operation, id, userId, hook, error }) => {
    reportError(error, { operation, id, userId, hook })
  },
})
```

- **`access.list`** returns `false` or `{ where: [...] }` (use `{ where: [] }` to allow all; returning `true` denies access). Other policies return a `boolean`. Policies that throw `APIError` rethrow it directly; any other error fails closed (`403 NOTIFICATION_ACCESS_DENIED`).
- **`hooks`** must not return a `boolean` (use `access` for authorization). `before` hooks rethrow `APIError` directly and map any other error or `boolean` return to `500 NOTIFICATION_HOOK_FAILED`.
- **`after` hook results** are reported on operations via `hooks: { status, failed }` (`NotificationHookResult`, where `status` is `'completed' | 'failed' | 'skipped'` (`NotificationHookStatus`) and `failed` lists failed hook names such as `'create.after'`). Failures never roll back saved writes and invoke `onHookError`.

## Trusted Server Management

Sessionless, server-only APIs for background jobs and cleanup (bypass `access` policies; deletion is physical):

- `auth.api.listUserNotifications({ query: { userIds, filter, limit, cursor } })`
- `auth.api.getUserUnreadNotificationCount({ query: { userIds, filter } })`
- `auth.api.setUserNotificationsRead` / `setUserNotificationsArchived` / `deleteUserNotifications`

## Development

```sh
vp install --frozen-lockfile
vp run check
```

## License

[MIT](LICENSE), Copyright (c) 2026 Liry24.
