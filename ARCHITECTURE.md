# Architecture

`hl` is a command-line executor for Hyperliquid perpetuals, built for people and coding agents. Each invocation is a short-lived Node process (or a long-lived MCP stdio server) that signs with one wallet key and calls the Hyperliquid HTTP API. There is no backend; the only thing it stores is a small local state file. Install and usage are in the [README](README.md).

## Topology

```mermaid
flowchart LR
    caller["Person or agent"] -->|"argv or MCP stdio"| router["incur router"]
    router -->|"validated args"| commands["Commands"]
    commands -->|"reads and writes"| state[("state.json")]
    commands -->|"queries"| client["Client and helpers"]
    commands -->|"orders, cancels, leverage"| client
    env["HYPERLIQUID_PRIVATE_KEY"] -->|"signing key"| client
    client -->|"InfoClient and ExchangeClient"| hl["Hyperliquid mainnet API"]
```

- **incur router** ([src/index.ts](src/index.ts)): registers the commands. incur supplies argument parsing, output formats, schemas and MCP mode.
- **Commands** ([src/commands/](src/commands/)): one trading or query operation per file.
- **Client and helpers** ([src/lib/](src/lib/)): lazy SDK clients, coin lookup, trigger orders and slippage price.
- **State file** (`~/.hyperliquid-cli/state.json`, [src/lib/state.ts](src/lib/state.ts)): per coin, the direction, entry, size and order IDs of the last position opened on this machine.

## Main flow

Opening a position, then moving its stop.

```mermaid
sequenceDiagram
    participant C as Caller
    participant H as hl
    participant X as Hyperliquid
    participant S as state.json
    C->>H: open long 0.01 BTC
    H->>X: meta and allMids
    X-->>H: asset index and mid price
    H->>X: FrontendMarket order at mid plus slippage
    X-->>H: filled
    H->>S: replace the BTC entry
    H-->>C: fill result
    C->>H: move-sl BTC price
    H->>S: read direction, size and slOid
    H->>X: list open reduce-only stops, as open tracks no slOid
    H->>X: place the new stop
    X-->>H: resting with oid, or waitingForTrigger
    H->>X: cancel the listed stops
    H->>S: save the new slOid
    H-->>C: moved
```

`move-sl` places before it cancels, so a rejected placement leaves the old stop in place. With no tracked `slOid`, it cancels the coin's reduce-only stop orders that were open before the placement (see below). With no state entry, it takes direction and size from the exchange position.

## Boundaries and constraints

### Exchange

- **Mainnet only.** `HttpTransport` is built with no testnet option, so every order uses real funds.
- **Main perp universe only.** Coin names resolve against `meta()` with no DEX argument. Resolve them through `getRealCoinName`: names such as `kPEPE` are case-sensitive on the exchange.
- **The SDK throws on rejection.** `ExchangeClient` raises `ApiRequestError` when a response holds an error status, so the `"error" in status` branches in the commands are not reached against the real SDK. Errors returned as data, such as an oversized partial close, are successful results to the caller.
- **Market orders are limit orders.** They are sent as `FrontendMarket` with a price 3% through the mid ([src/lib/pricing.ts](src/lib/pricing.ts)).

### Stops and state

- **A full `close` keeps the stop until the position is closed.** It cancels entry orders, sends the closing order, and cancels the reduce-only orders only after a complete fill. If the order is rejected or partly fills, the stop and state entry stay; a partial fill returns `partially_closed`. A partial close cancels nothing.
- **`move-sl` must list the old stops before it places the new one.** With no tracked `slOid` it cancels every open reduce-only stop it listed for the coin, so listing them afterwards would cancel the new stop and leave the position unprotected. The `slOid` is missing when there is no state entry, after `open` until a stop is placed through `hl`, or when the exchange answered `waitingForTrigger`, which carries no order ID.
- **State is a cache that can drift.** The exchange holds the truth, but `move-sl` prefers the state file for direction and size. `open` records the requested size of that one order, replacing any earlier entry; partial closes, `cancel-all`, triggered stops and trades made elsewhere do not update it. A tracked `slOid` can therefore point at a dead order: `move-sl` then places the new stop, throws on the cancel and keeps the old ID, so each retry adds another stop.
- **One writer at a time.** The mutex in `state.ts` covers one process. Parallel `hl` processes share the state file and its temporary file, and can lose an update or fail the rename.
- **State is keyed by coin, not wallet.** Changing the private key keeps the old entries.

### Configuration and release

- **The key comes from the process environment.** The code does not load `.env` files.
- **The git tag sets the published version.** Publishing runs only on a GitHub release, and the [workflow](.github/workflows/ci.yml) overwrites the version in `package.json` from the tag. Pushes to `main` only lint and test.

## Key decisions

- **CLI only, published to npm.** The earlier embedded HTTP server and Docker deployment were removed when the package was prepared for public release ([design](docs/superpowers/specs/2026-05-03-extract-cli-to-root-design.md)). Agents integrate through MCP mode or by running the binary.
