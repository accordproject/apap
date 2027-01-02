# Accord Project Agreement Protocol

The Accord Project Agreement Protocol (APAP) defines the protocol used between a document generation engine or contract management platform and an agreement server that provides agreement features such as: template management, document generation, format conversion etc.

## What is the Agreement Protocol?

Adding features like document generation, data format conversion for a document generation template language takes significant effort. Traditionally this work had to be repeated for each template format, as each format provides different APIs for implementing the same feature.

The APAP Agreement Server provides the template-specific smarts and communicates with agreement tools over a protocol that enables inter-process communication.

The Agreement Protocol (APAP) standardizes the protocol for how such servers and agreement tools communicate. This way, a single Agreement Server can be re-used in multiple agreement tools, which in turn can support multiple templates with minimal effort.

APAP is a win for both template providers and agreement tooling vendors!

## How it Works

An agreement server runs as a separate process and agreement tools communicate with the server using the agreement protocol over REST. Below is an example for how a tool and an agreement server communicate during a routine document generation session:

```mermaid
sequenceDiagram
    participant T as Tool
    participant S as Agreement Server
    T->>S: Deploy Template
    S->>T: Template ID
    T->>S: Create Agreement with Data
    S->>T: Agreement ID
    T->>S: Convert Agreement to HTML
    S->>T: HTML String
    T->>S: Destroy Agreement
    S->>T: ACK
```
## Capabilities

Not every agreement server can support all features defined by the protocol. APAP therefore provides ‘capabilities’. A capability groups a set of agreement features. An agreement tool and the agreement server announce their supported features using capabilities.

Notice the actual integration of an agreement server into a particular tool is not defined by the agreement protocol and is left to the tool implementors.

## Libraries (SDKs) for APAP providers and consumers

To simplify the implementation of agreement servers and clients, there are libraries or SDKs:

Generated client code for various platforms is available in the [client](./client/) directory.

## Reference Implementation

A reference implementation of the protocol is available in the [server](./server) directory.

It is meant for development, demos and evaluation, and is not hardened for production. Read its [limitations and threat model](./server/docs/threat-model.md) before you deploy it.

## Quick Start

### Run locally with Docker

Install Docker with Compose and Node.js 22.12 or newer with npm.

> **Windows:** these examples use Bash syntax. In PowerShell, use
> `Invoke-RestMethod`, or run them in WSL or Git Bash.

```bash
git clone https://github.com/accordproject/apap.git
cd apap/server
cp .env_example .env
docker compose up
```

The server starts at `http://localhost:9000`. Once PostgreSQL is ready, open a
second terminal in `apap/server`. Drizzle Kit runs on your host, so install
the server dependencies there before initializing the database schema.

```bash
npm ci
npx drizzle-kit push
```

### Deploy on Railway

Click the button below to provision the server and a managed Postgres instance in one click:

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/apap-sample?referralCode=Gx6QTA&utm_medium=integration&utm_source=template&utm_campaign=generic)

Once deployed, your server is available at the Railway-assigned URL (e.g. `https://my-apap.up.railway.app`). Important note: this deployment is a sample implementation and not hardened for production. Unless you put authentication in front of it, anyone who has the URL can read and change its data and run code on the server through templates. The `AUTH_ADAPTER` setting below protects only `/a2a`. See the [limitations and threat model](./server/docs/threat-model.md).

If the Railway template does not pre-populate service commands or environment variables, set the following on the APAP service (leaving **Root Directory** empty):

- **Build Command:** `cd server && npm ci --include=dev && npm run build`
- **Pre-deploy Command:** `sh -c 'cd server && npx drizzle-kit push'`
- **Start Command:** `cd server && npm start`
- **Variables:**
  ```text
  NODE_ENV=production
  HOST=0.0.0.0
  TRUST_PROXY=1
  POSTGRES_URL=${{Postgres.DATABASE_URL}}
  AUTH_ADAPTER=hs256
  A2A_JWT_SECRET=<at-least-32-random-characters>
  A2A_JWT_ISSUER=https://<your-railway-domain>/
  A2A_JWT_AUDIENCE=apap-a2a
  PUBLIC_BASE_URL=https://<your-railway-domain>
  APAP_PUBLIC_BASE_URL=https://<your-railway-domain>
  ```

`--include=dev` is required when `NODE_ENV=production` is set because `typescript` (used by `npm run build` and `postinstall`) and `drizzle-kit` (used by the pre-deploy `npx drizzle-kit push`) are in `server/package.json` `devDependencies`. `server/db/postgresClient.ts` reads `POSTGRES_URL` (Railway's Postgres service exposes `DATABASE_URL`). `AUTH_ADAPTER=hs256` is demo-grade; register an asymmetric OIDC/JWKS adapter for production deployments. See [server/docs/a2a.md](./server/docs/a2a.md) for auth and proxy settings.

### Verify

```bash
curl http://localhost:9000/capabilities
# or https://my-apap.up.railway.app/capabilities
```

### Draft your first agreement

A new server starts with an empty database, so there is nothing to draft until a
template is loaded. The shortest way in is to point an agreement straight at a
Cicero Template Archive (`.cta`) hosted on
[templates.accordproject.org](https://templates.accordproject.org) — the server
fetches and caches the template for you, so there is no separate deploy step.
The shape of the request, with two placeholders to fill in:

```bash
curl --request POST \
  --url http://localhost:9000/agreements \
  --header 'Content-Type: application/json' \
  --data '{
	"uri": "apap://agreement-ldp",
	"template": "<URL of a .cta whose declared Cicero range this server supports>",
	"agreementStatus": "DRAFT",
	"data": { "<an instance of that template model, Concerto-serialized>": "" }
}'

curl http://localhost:9000/agreements/1/convert/html
```

`template` and `data` go together — `data` has to validate against the model in
the archive `template` points at — so the snippet above is a skeleton, not a
runnable command. A bare `http(s)` URL in `template` is stored as the Concerto
relationship `resource:org.accordproject.protocol@1.0.0.Template#` plus the
percent-encoded URL. See
[Using a Template from templates.accordproject.org](./server/README.md#using-a-template-from-templatesaccordprojectorg)
for a complete worked request, the Cicero version compatibility check, and
`POST /templates/archive` — the explicit upload path for custom archives or
servers without network egress.

For full API documentation see [docs.accordproject.org/docs/ref-apap](https://docs.accordproject.org/docs/ref-apap).
