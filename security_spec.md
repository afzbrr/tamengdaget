# TAMENG DAGET — Security Specification (Phase 0)

## 1. Data Invariants
1. No plaintext DANA Kaget URL is ever stored in `/dagets/{code}` or returned on Claim page load. Only an AES-256-GCM encrypted envelope (`v1.<iv>.<tag>.<ciphertext>`) is stored in `/dagets/{code}/vault/target`.
2. Collection listing (`allow list`) is strictly forbidden across every collection to prevent scraping or enumeration.
3. No raw IP addresses, emails, phone numbers, or user credentials are stored in Firestore. Only SHA-256 device hashes and server-salted HMAC-SHA256 IP hashes are persisted.
4. `remainingSlots` starts equal to `totalSlots` (`1..1000`) and may ONLY decrease by exactly `1` per atomic transaction while `status == 'active'`, `remainingSlots > 0`, and `request.time.toMillis() < expiresAtMs`.
5. Every claim update on `/dagets/{code}` MUST atomically create one brand-new `/dagets/{code}/claims/{deviceHash}` AND one brand-new `/dagets/{code}/ip_claims/{ipHash}` document (`!exists(...) && existsAfter(...)`).
6. Once `status` becomes `'empty'`, no further updates are permitted (terminal state lock).
7. All `create` timestamps and `update` timestamps must equal `request.time`.
8. Documents in `dagets`, `vault`, `claims`, and `ip_claims` cannot be deleted.

## 2. The "Dirty Dozen" Adversarial Payloads (Must All Be Denied)
1. **Collection Scrape**: `LIST /dagets` -> Denied (no `allow list`).
2. **Oversized ID Poisoning**: `CREATE /dagets/{200-char-id}` -> Denied (`isValidCode`).
3. **Plaintext URL Leak**: `CREATE /dagets/abc123/vault/target` with `sealedUrl: "https://link.dana.id/kaget?c=..."` -> Denied (`sealedUrl` regex rejects `:`, `/`, `?`).
4. **Shadow Field Injection**: `CREATE /dagets/abc123` with extra `isAdmin: true` -> Denied (`keys().hasOnly(...)`).
5. **Initial Slot Manipulation**: `CREATE /dagets/abc123` with `totalSlots: 5, remainingSlots: 100` -> Denied (`remainingSlots == totalSlots`).
6. **Multi-Slot Drain**: `UPDATE /dagets/abc123` decrementing `remainingSlots` from `10` to `0` in one write -> Denied (`remainingSlots == existing().remainingSlots - 1`).
7. **Orphaned Slot Decrement**: `UPDATE /dagets/abc123` without creating `claims/{deviceHash}` and `ip_claims/{ipHash}` -> Denied (`existsAfter`).
8. **Duplicate Device Claim**: `CREATE /dagets/abc123/claims/{sameDeviceHash}` twice -> Denied (`create` fails on existing doc + `!exists`).
9. **Duplicate IP Claim**: `CREATE /dagets/abc123/ip_claims/{sameIpHash}` twice -> Denied (`create` fails on existing doc + `!exists`).
10. **Expired Claim Bypass**: `UPDATE /dagets/abc123` when `request.time.toMillis() >= expiresAtMs` -> Denied.
11. **Terminal State Resurrection**: `UPDATE /dagets/abc123` when `existing().status == 'empty'` -> Denied.
12. **Timestamp Spoofing / Vault Tampering**: `CREATE /dagets/abc123` with backdated `createdAt`, or `UPDATE /dagets/abc123/vault/target` -> Denied.
