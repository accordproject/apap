# Limitations and threat model

The APAP server is a **reference implementation**. It shows how the protocol
works and is meant for local development, demos and evaluation. It is not
hardened for production, and the Accord Project doesn't host any public
instances of it.

**Don't expose it to the internet or to untrusted users as it is.** Anyone who
can reach its REST endpoints can read and change its data, and can run their own
code on the server. MCP callers can read data and trigger agreements.

To report a vulnerability, email security@accordproject.org instead of opening a
public issue.

## What the server trusts

| Input | Trusted? | Why it matters |
|---|---|---|
| Templates | **Yes, fully** | Their logic and formulas are code that the server runs |
| REST and MCP callers | **Yes, fully** | Requests aren't authenticated |
| A2A callers | No, except in development mode | See [auth.md](auth.md) |
| Environment and database | Yes | They hold the server's credentials and all its data |
| Remote template and model URLs | No | Only some Accord Project locations are allowed |

## Known limitations

### Templates run code

Triggering an agreement runs its template's TypeScript logic. Converting an
agreement, or reading its `/terms`, runs the formulas in the template's text.
This code isn't sandboxed. Treat permission to create a template as permission
to run code on the server, with access to its environment variables, files,
network and database credentials. A slow or endless loop can also stop the
server from answering anyone.

### REST and MCP have no authentication

`/templates`, `/agreements`, `/sharedmodels` and `/mcp` accept every request, in
production mode too. `AUTH_ADAPTER` protects **only** `/a2a`; setting it doesn't
secure the other endpoints. The built-in `hs256` adapter is for demonstration.

The MCP `Origin` check protects against DNS rebinding from a browser. It isn't
authentication, because clients that send no `Origin` header are accepted.

### Tenants aren't separated

All callers share one set of templates and agreements. The server carries an
organization ID for A2A callers but doesn't filter data by it.

### Few limits on resource use

| Limit | Value |
|---|---|
| REST request body, uploaded archive | 10 MB |
| Uncompressed archive | 50 MB |
| A2A request body | 1 MB |
| A2A requests | 120 per minute per IP address (`A2A_RATE_LIMIT_*`) |
| MCP sessions | 1,000 (`MCP_MAX_SESSIONS`) |

REST and MCP requests have no rate limit. Compiling and running templates is
expensive and has no time limit.

### The example deployments are starting points

- `compose.yaml` is for local development. It publishes the server and PostgreSQL
  on all network interfaces, with a database password that is public in this
  repository.
- `compose-aws.yaml` puts nginx basic authentication in front of the server, but
  over plain HTTP, so passwords and data can be read in transit.
- A Railway deployment has a public URL. Unless you put authentication in front,
  such as the basic authentication proxy in [`proxy/`](../../proxy), anyone who
  has the URL can use it.

## Won't fix

These follow from the trust table above. Issues and pull requests that need one of
them are closed as `wontfix`, and reports of them aren't treated as vulnerabilities:

- Anything that needs an untrusted template author: running code, reading files,
  environment variables or the network, or using up CPU or memory from template
  logic or formulas.
- Anything that needs an untrusted REST or MCP caller: reading or changing data,
  uploading templates, triggering agreements, or sending enough requests to slow
  the server.
- Hardening for direct internet exposure: authentication beyond what A2A and MCP
  need to work, rate limits, request timeouts, separating tenants, and
  production-ready example deployments.

The reference implementation isn't meant to become production-ready one fix at a
time. A production service would need some parts designed differently, such as how
template code runs, authentication and tenancy, and a gateway or container in front
of this server doesn't make up for that. [If you deploy it
anyway](#if-you-deploy-it-anyway) lists ways to reduce risk, not a path to
production. Bugs in the protections the server does have are in scope: the A2A
authentication adapters, the allowlist for remote template and model URLs, and the
limits listed above. So are guardrails that stop people making easy mistakes, such
as putting secrets in settings that end up published or logged.

## If you deploy it anyway

This is a minimum, not a guarantee:

1. Put a gateway in front that authenticates **every** route and uses HTTPS. If
   you need the Legal Context Protocol documents to be public, open only those
   paths. `/terms` runs template code each time it is read.
2. Let only people you trust create or change templates (`/templates`).
3. Limit request rates and request times at the gateway. Set `TRUST_PROXY` so the
   A2A limit sees real client addresses.
4. Run the server in a container with memory and CPU limits, as a non-root user,
   and restrict its outbound network access.
5. Give it only the secrets it needs, and a database account and database of its
   own. Keep PostgreSQL off public networks and change the default password.
6. Run a separate instance for each organization.
