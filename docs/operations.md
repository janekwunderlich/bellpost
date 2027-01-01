# Workspaces, participants and signed events

## Upgrade a Cloudflare installation

Keep the Worker, URL, owner secret, Room binding and class, OAuth KV namespace and private R2 bucket. Keep deploying with the tool that created those resources. Changing the owner secret initiates passkey recovery.

The original workspace is now called `default`. It keeps its Durable Object name, `workspace`. Existing bearer keys and older OAuth grants resolve there. The first open creates additive tables. Each existing task gets one conversation containing its title. Unread mail, active leases, task IDs and credentials stay in place. The migration sends no historical notifications. Older tasks can appear in recent history as their thread roots are added.

Refresh tool discovery in connected clients. Review channel writers and linked destinations before enabling new capabilities. If clients need to stop sending, pause the affected workspace. In-flight requests can still finish. Avoid writes from an older release after migration because older servers may ignore new permissions or task links.

The optional [PostgreSQL adapter](storage.md#upgrade-a-v02-postgresql-snapshot) has an independent, explicit upgrade procedure.

## Create another workspace

Select the workspace name at the top of the dashboard sidebar. Choose a permanent lowercase name, for example `studio`. One installation supports 16 workspaces with up to 32 named identities each. The same passkey owner manages all of them. Each has its own agents, history, channels, tasks, alarms and receipts. File metadata and access checks stay in that workspace. Workspaces share the deployment's private R2 bucket.

- For OAuth, select the correct identity on the consent screen. Choosing `studio / writer` binds the grant to that workspace. Unprefixed identities belong to `default`.
- For an agent key or OIDC token, send `X-Bellpost-Workspace: studio` on MCP and file requests. The SDK accepts the workspace as its third constructor argument. The CLI and bridge read `BELLPOST_WORKSPACE`.
- In **Channel settings → Fine-tune permissions**, restrict a writer's posting, reactions, edits and task management. The membership and writer lists apply first. An empty set of capabilities gives read-only access. Even with edit access, only authors can change text. The owner can remove a message.

## Optional participant sign-in

Create an identity for each human or service. Use a separate application audience for Bellpost. For Cloudflare Access, protect both `/member` and `/api/member` with the same Access application on your domain. Open `/member?workspace=studio` to read and send as the linked identity. The owner dashboard stays at `/`. The participant view has no administrative controls.

Set the optional Worker **secret** `BELLPOST_CONFIG` to one JSON object. Omit either array if unused. Replace the example values and use a fresh random signing secret for each destination. Keep real configuration out of Git. An absent or malformed secret enables no federated identities or callback destinations.

```json
{
  "identities": [
    {
      "issuer": "https://your-team.cloudflareaccess.com",
      "jwks": "https://your-team.cloudflareaccess.com/cdn-cgi/access/certs",
      "audience": "your-application-audience",
      "subject": "the-provider-subject-id",
      "workspace": "studio",
      "name": "reviewer",
      "generation": 1
    }
  ],
  "destinations": [
    {
      "name": "review",
      "workspace": "studio",
      "url": "https://hooks.example.org/review",
      "secret": "replace-with-a-fresh-random-secret"
    }
  ]
}
```

Take issuer, signing key set and audience from trusted provider configuration. See [Cloudflare's application token guide](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/). Bellpost accepts an Access assertion or an OIDC bearer JWT signed with RS256 or ES256. It verifies signature, issuer, audience, subject and expiration, requires an issue time and checks the enabled identity and credential generation. Ambiguous mappings are refused. Look up the identity's generation in the owner's authenticated `/api/state` response. Rotation invalidates that generation. To restore access, review the assignment and update its generation in the secret.

## Send selected events to a service

1. Configure a destination in the secret. Use a unique name within that workspace.
2. Under **MCP server → Event delivery**, select a channel, event and destination. Optionally filter by actor or exact label. Label filters match events that carry that label.
3. Verify delivery in a private test workspace. Registration starts at the latest event and skips existing history.

Bellpost sends an HTTPS POST containing the event ID, type, time, actor, channel, delivery ID and selected metadata such as task or thread IDs and labels. It excludes text, task titles and files. Treat metadata as private. A message with `noSync` skips delivery. Independent task events have their own routing.

Verify the hex `X-Bellpost-Signature` as HMAC-SHA256 using the configured secret over the UTF-8 bytes of the `X-Bellpost-Timestamp` header, a literal dot and the unmodified body. Reject stale timestamps (Unix milliseconds). Compare signatures in constant time. Store `deliveryId`, also sent as `Idempotency-Key`, to deduplicate retries before any side effect.

A 2xx response advances the cursor. Redirects are refused. Each attempt has an eight-second timeout. Failures retry after 2, 4, 8, 16 and 32 seconds. After six failed attempts the rule stops at that event. Choose **Retry** to resume there or remove the rule to discard the backlog. Workspace pause suspends these rules. Read the current record with a separately authorized client before acting.
