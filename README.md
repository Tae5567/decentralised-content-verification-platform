# Decentralised Publishing & Content Verification

An EVM publishing registry that records **who owns a piece of content, where it lives on IPFS, and when every version was published**, with an append-only history that cannot be rewritten. Anyone can drop a file into the web app and find out whether it was published, by whom, and whether it has since been superseded or retracted.


| | |
|---|---|
| **Contracts** | Solidity 0.8.28 · Foundry · OpenZeppelin 5 (`AccessControlDefaultAdminRules`, `Pausable`) |
| **Network** | Ethereum Sepolia (local: Anvil) |
| **Storage** | IPFS via Pinata (local: content-addressed disk store with real CIDv1s) |
| **Off-chain** | TypeScript · ethers v6 · Node/Express · PostgreSQL event indexer |
| **Frontend** | React 18 · Vite · ethers BrowserProvider |


---

## What it does

1. **Publish.** A writer's file is hashed (SHA-256) in the browser, pinned to IPFS with a JSON manifest (title, summary, tags, MIME type), and registered on-chain with `createPublication(hash, contentCid, metadataCid)`. The wallet becomes the owner.
2. **Version.** Corrections are new versions (`publishVersion`), never edits. Version *n* is immutable once written; each manifest links back to the version it supersedes.
3. **Verify.** Anyone hashes a file and calls `findByHash` on the contract. Four outcomes: *registered (current)*, *registered but outdated*, *registered then retracted*, *not registered*. The web app reads the contract directly, so verification doesn't depend on the project's own API being honest.
4. **Audit.** `auditVersion` re-downloads bytes from IPFS by the on-chain CID and re-hashes them, catching a gateway or pinning service that serves altered content.
5. **Collaborate & govern.** Owners add editors, hand over ownership in two steps, or retract. Moderators can take content down. Admins can pause in an emergency.

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    W[React app<br/>hashes files locally]
  end
  subgraph Chain[Ethereum Sepolia]
    R[(PublishingRegistry)]
  end
  subgraph Server
    A[API / upload proxy]
    I[Event indexer]
    P[(PostgreSQL<br/>read model)]
  end
  IPFS[(IPFS / Pinata)]

  W -- "verify: findByHash (direct RPC)" --> R
  W -- "publish: signed tx" --> R
  W -- "upload bytes" --> A -- "pin (JWT stays server-side)" --> IPFS
  R -- "events" --> I --> P
  I -- "fetch & validate manifests" --> IPFS
  W -- "search, history, activity" --> A --> P
```

## Smart contract

[`contracts/src/PublishingRegistry.sol`](contracts/src/PublishingRegistry.sol)

| Concern | How it's handled |
|---|---|
| **Ownership** | Per-publication owner; 2-step transfer (`transferPublicationOwnership` → `acceptPublicationOwnership`) so a typo can't lose a publication |
| **Access control** | `DEFAULT_ADMIN_ROLE` (with a time-delayed handover via `AccessControlDefaultAdminRules`), `PUBLISHER_ROLE`, `MODERATOR_ROLE`, `PAUSER_ROLE`; per-publication editors. Revoking `PUBLISHER_ROLE` also blocks new versions |
| **Integrity** | `contentHash` = SHA-256 of raw bytes. Each hash can be registered **once, globally**, so the first registration is proof of priority, and `findByHash` is O(1) |
| **Immutable history** | Versions are append-only (`mapping(id => mapping(version => Version))`); no function edits or deletes one. Retraction freezes a publication but keeps its history readable |
| **Safety** | Custom errors, CID length bounds, zero-hash rejection, `Pausable`, storage packed into 2 slots per publication |
| **Indexability** | Every state change emits an event with indexed `publicationId` / `version` / `contentHash` |

**Gas** (from `forge test --gas-report`): `createPublication` ≈ 307k, `publishVersion` ≈ 268k (both dominated by storing two CID strings), `setEditor` ≈ 53k, `retractPublication` ≈ 54k, `findByHash` / `verify` are free `view` calls.

**Tests** ([`contracts/test`](contracts/test)): 52 unit tests (every revert path and event), 5 fuzz tests (1,000 runs each; 5,000 in CI), and 5 stateful invariants (16k random calls each) that keep a ghost copy of the expected history and assert it's never rewritten, version counts match, no hash is ever registered twice, and the content index stays consistent.

```
| File                       | % Lines           | % Statements      | % Branches      | % Funcs         |
| src/PublishingRegistry.sol | 100.00% (106/106) | 100.00% (102/102) | 100.00% (16/16) | 100.00% (29/29) |
