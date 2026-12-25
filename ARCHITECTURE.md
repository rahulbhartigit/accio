# Tomato Live architecture

[Run a delivery](docs/EVALUATION.md) · [API contract](docs/API_CONTRACT.md) · [Dispatch settings](#dispatch-settings) · [Operations](docs/OPERATIONS.md)

## Deployment boundaries

Caddy routes by hostname on one EC2 instance. Each stack has its own JWT signing key, PostgreSQL database, Redis instance, queue and volumes. The shared host and proxy are a common failure domain. CPU, memory and disk pressure can affect both stacks.

```mermaid
flowchart TB
    Clients[HTTPS clients] --> Caddy
    subgraph EC2
      Caddy -->|eval hostname| E
      Caddy -->|production hostname| A
      subgraph Evaluator
        E[Fastify API and BullMQ worker] --> ED[(PostgreSQL)]
        E <--> ER[(Redis)]
      end
      subgraph Production
        A[Fastify API] --> D[(PostgreSQL)]
        W[BullMQ worker] --> D
        A <--> R[(Redis)]
        W <--> R
      end
    end
```

| Decision | [Evaluator](evaluation/compose.yml) | [Production demo](docs/DEPLOYMENT_PLAN.md) |
|---|---|---|
| Dispatch | Nearest eligible rider, batching off | Weighted matching, adaptive batching |
| Execution | One process, asynchronous queue consumer | Separate API and worker processes |
| Access | Synthetic actor generator and public mock payment key | Actor generator disabled and private payment key |
| Release | [Separate evaluator rollout](evaluation/enable.sh) | [GitHub Actions on relevant pushes to main](docs/CONTINUOUS_DEPLOYMENT.md) |
| Storage | Dedicated Docker PostgreSQL and Redis | Private Docker PostgreSQL and Redis on EC2, optional Neon override |

[Local evaluation](scripts/evaluate.sh) starts disposable services. [Configuration defaults](src/common/config.ts) apply unless overridden by a script or Compose. Keep the public mock payment key confined to evaluation.

## Data model

The [SQL migrations](migrations/) define the schema. Each restaurant or rider profile shares its ID with a user. The diagram shows the main relationships. An offer reserves capacity before the order receives an assigned rider.

```mermaid
erDiagram
    USERS ||--o| RIDERS : has
    USERS ||--o| RESTAURANTS : operates
    USERS ||--o{ ORDERS : places
    RESTAURANTS ||--o{ ORDERS : prepares
    ORDERS ||--o{ ORDER_ITEMS : contains
    ORDERS ||--o{ ORDER_STATUS_HISTORY : records
    ORDERS ||--o{ OFFERS : generates
    RIDERS ||--o{ OFFERS : receives
    RIDERS o|--o{ ORDERS : delivers
    ORDERS ||--o| PAYMENTS : settles
    ORDERS ||--o{ ORDER_OUTBOX : emits
    ORDERS ||--o{ DELAY_CLASSIFICATIONS : explains
    RIDERS ||--o{ RIDER_LOCATION_HISTORY : reports
```

- **Creation and payment.** Idempotency records bind requests to the actor and payload. A unique payment per order and the `payment_events.event_id` primary key protect against repeated payment effects.
- **Assignment.** `orders.assigned_rider_id` is nullable. Offers carry a rider, status and deadline. `riders.active_load` counts reservations and assignments against capacity.
- **Events and location.** Order state and outbox rows commit together. Redis stores the latest GPS fixes and short-lived tracking streams. PostgreSQL stores sampled location history.

## Design trade-offs

| Decision | Benefit | Cost or limit |
|---|---|---|
| Redis for spatial search, PostgreSQL for ownership | Frequent GPS writes avoid a SQL history insert for every fix | A candidate can become unavailable between search and reservation. The worker checks capacity under lock |
| Queue plus transactional outbox | HTTP requests can finish before dispatch, and a crash leaves a durable event | Delivery can repeat. Workers must check state and deadlines on retries |
| Nearest eligible rider for evaluation | Predictable distance ordering | A farther rider can have a shorter driving time. The weighted strategy can account for travel time and load |
| SSE for tracking | Browsers can reconnect with an event ID | Replay is bounded and one-way. Rider commands use HTTP |
| Shared EC2 host | Lower operating cost for the demo | Both environments share host outages and resource contention |

## Order and offer lifecycle

Order status, payment status and dispatch state are separate. A successful webhook makes the order eligible for restaurant acceptance. Rider acceptance sets the assigned rider while order status remains READY.

```mermaid
sequenceDiagram
    participant C as Customer
    participant A as API
    participant P as PostgreSQL
    participant Q as Outbox relay and BullMQ
    participant W as Worker
    participant R as Rider
    C->>A: POST orders with Idempotency-Key
    A->>P: Record PLACED and idempotency result
    A-->>C: Order ID and total
    Note over A,P: Verify signed webhook and record payment once
    Note over A,P: Restaurant marks ACCEPTED then READY
    A->>P: Commit READY and outbox event together
    P-->>Q: Relay reads committed event
    Q->>W: dispatch-order
    W->>W: Rank nearby eligible riders using Redis positions
    W->>P: Lock order and eligible rider, reserve slot, insert offer
    P-->>Q: Offer event schedules timeout
    R->>A: Read inbox and accept offer
    A->>P: Lock order, rider and offer, check database clock
    alt Still valid
        P-->>A: Assign rider and retain reserved load
        A-->>R: Accepted
        R->>A: PICKED_UP then DELIVERED
        A->>P: Release slot on delivery
    else Deadline passed
        A-->>R: 409 OFFER_EXPIRED
        Note over P,Q: Expiry releases reservation and triggers redispatch
    end
```

The [order state machine](src/modules/orders/state-machine.ts) checks both the transition and the actor. A customer cannot cancel a READY order after assignment. Only an admin can cancel after pickup. DELIVERED and CANCELLED are terminal.

### Why a race cannot allocate twice

1. **One order.** The [dispatch service](src/modules/dispatch/service.ts) locks the order and checks its current state and offers. Partial unique indexes constrain open and accepted offers per order.
2. **One capacity slot.** Candidate ranking is advisory. PostgreSQL checks load under a rider lock using `FOR UPDATE OF r SKIP LOCKED`. The transaction increments load and creates an offer together. The database bounds load between zero and capacity. An acceptance consumes the existing reservation.
3. **One decision.** The accept path checks `expires_at` against `clock_timestamp()` after acquiring locks. An accept that began before the deadline can still expire while waiting. Decline and expiry release the reservation once. The next attempt checks eligibility again.

See the [race regressions](tests/integration/dispatch-race.test.ts) and the [timeout smoke test](scripts/smoke.sh).

## Live location and tracking

```mermaid
flowchart LR
    Rider -->|GPS every 5 s| API[Location handler]
    API --> Validate{Fresh and plausible?}
    Validate -->|No| Reject[Reject fix]
    Validate -->|Yes| Redis[(Latest position, GEO, H3 and heartbeat)]
    Redis --> Search[Dispatch search]
    Redis --> ETA[Active order ETA]
    ETA --> Bus[Redis Streams and Pub/Sub]
    Outbox[Status, payment and offer relay] --> Bus
    Bus --> Hub[API tracking hub]
    Hub -->|Authorized SSE| Owner[Customer or admin]
    API -->|Sample accepted fixes| History[Redis history stream]
    History -->|Worker flush| DB[(PostgreSQL history)]
```

- [Spatial ingestion](src/modules/locations/spatial.ts) checks timestamps, sequence and implied speed and updates indexes atomically in Redis. A rider silent for 60 seconds is ineligible. The worker widens the search when necessary. [History](src/modules/locations/history.ts) is sampled at 30-second intervals by default. Active trips can also cause sampled ETA writes.
- [Tracking](src/modules/tracking/routes.ts) authorizes the order owner or admin, subscribes before reading state and buffers live events during catch-up. A reconnect supplies the last Redis stream ID in `Last-Event-ID`. The API replays available missed events or sends a snapshot when there is no replay. It checks the rider assignment before forwarding positions. The [hub](src/modules/tracking/hub.ts) shares Redis subscriptions across clients.
- [Support](src/modules/support-ai/service.ts) reads order facts through tools. The evaluator uses deterministic answers. Admins can inspect delay evidence and [operations metrics](src/modules/operations/routes.ts).

## Recovery paths

| Interruption | Response |
|---|---|
| Commit succeeds before queue publication | The [outbox](src/modules/tracking/outbox.ts) retries pending events in order per order ID. Redis deduplicates publications. Workers recheck state on retry. |
| Worker stops or a timeout job is delayed | PostgreSQL retains deadlines. The [worker](src/modules/dispatch/worker-runtime.ts) sweeps overdue offers and stranded READY orders every five seconds by default. |
| Rider disappears | [Recovery](src/modules/dispatch/recovery.ts) reassigns before pickup and raises a delivery alert after pickup. |
| Redis loses positions | Fresh pings repopulate location indexes. Dispatch and live updates depend on Redis availability. |
| Optional road routing is unavailable | [Routing](src/modules/dispatch/routing.ts) uses distance estimates. |
| EC2 or database failure | Follow the [backup and restore runbook](docs/OPERATIONS.md). The public evaluator is disposable. |

## Dispatch settings

The evaluator orders eligible candidates by distance. The weighted worker considers ETA, load, detour, idle time, acceptance and location freshness. It can group competing orders in a short window and checks combined trips against capacity, detour and food-wait limits. See [scoring](src/modules/dispatch/scoring.ts), [trip checks](src/modules/dispatch/itinerary.ts) and [defaults](src/common/config.ts).

Use `DISPATCH_STRATEGY=nearest_available` and `DISPATCH_BATCH_ENABLED=false` for evaluator behavior. Keep one queue unless workers cover all configured zones. The default worker zone of `-1` covers all zones. The admin dashboard at `/ops` shows capacity, metrics and allocation history.

### Optional road routing

From the repository root, prepare a regional OpenStreetMap extract in a fresh directory. The worker uses the OSRM service on the Compose network.

```sh
export OSRM_DATA_DIR="$PWD/.osrm/region"
sh scripts/prepare-osrm.sh /path/to/region.osm.pbf
docker compose -f docker-compose.yml -f compose/compose.osrm.yml -f compose/compose.routing.yml up -d --build --wait
```

For the standalone Monaco integration test, prepare a Monaco extract instead and set `OSRM_DATA_DIR` to its directory. Stop any other service on port 5001 first.

```sh
docker compose --project-directory . -p tomato-osrm -f compose/compose.osrm.yml up -d
npm run test:osrm
docker compose --project-directory . -p tomato-osrm -f compose/compose.osrm.yml down
```
