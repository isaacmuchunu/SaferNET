# SaferNET Security, Privacy & Compliance

## 1. Compliance Framework & Mandate

SaferNET is built to adhere to statutory and regulatory requirements for educational technology and child safeguarding in Kenya:
- **Kenya Data Protection Act (KDPA) 2019**: Processing of personal data concerning children, data minimization, lawful processing, and right to privacy.
- **Basic Education Act & Ministry of Education Guidelines**: Digital learning environment safety, child protection against harmful, violent, extremist, or sexually explicit material.
- **National Cybersecurity Strategy**: Endpoint security integrity, resilience against malware/C2 traffic, and tamper-resistant logging.

---

## 2. Child Privacy & Data Minimization Principles

### 2.1 Credential & PIN Security
- **No Plaintext Storage**: Learner PINs (4 digits) are never stored in plaintext. They are hashed using robust bcrypt cost factors (`pin_hash`).
- **Zero Log Leakage**: Authentication controllers and middleware strictly sanitize payloads. PINs are scrubbed before writing to `audit_logs` or application debug logs.
- **Brute-Force Lockout**: Dual-axis rate limiting prevents PIN guessing attacks:
  - Workstation rate limit: Maximum 5 attempts per workstation per window.
  - Learner rate limit: Prevents coordinated brute-forcing across multiple machines.

### 2.2 Telemetry Minimization
- The platform records minimized top-level navigational events (`domain`, `action`, `occurred_at`, `category`, `learner_id`).
- New browsing telemetry is reduced to the HTTP(S) origin and domain before being queued by the extension and again before database insertion. Paths, credentials, query strings, fragments, page titles, referrers and arbitrary event metadata are discarded. Previously retained database records must be reviewed and redacted under the institution’s approved retention and incident-evidence procedure; a software upgrade cannot retroactively erase every historical copy or backup.

---

## 3. Network & System Security

### 3.1 Cryptographic Transport
- Managed endpoint clients require HTTPS for remote APIs; negotiated TLS versions depend on the approved server configuration. Enforce the required protocol version at the reverse proxy and verify it in staging.
- Configure certificate-verified PostgreSQL TLS for remote database connections; deployment defaults alone do not establish verification.

### 3.2 Endpoint Privilege Separation
- The Windows Service runs under the local `NT AUTHORITY\SYSTEM` account.
- Configuration files (`appsettings.json`) holding API tokens are protected with restrictive Windows ACLs (`SYSTEM:F`, `Administrators:F`), preventing unprivileged student accounts from reading credentials.

### 3.3 Multi-Tenant Isolation
- Application query scopes and authorization are reinforced by composite database constraints. The optional non-owner request RLS role adds a database guard for operational learner/device records. Verify it in staging before enabling; it is not tenant-specific credentials or a substitute for authorization.
- County officers possess designated read/audit scopes with detailed audit logging for every policy change.
