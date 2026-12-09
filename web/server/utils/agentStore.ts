import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";

// S1: enrolled agents live in the `agents` storage mount (./data/agents),
// keyed by agentId. Tokens are stored as SHA-256 digests; the plaintext token
// is shown to the agent exactly once at enrollment/approval time.

export type AgentRecord = {
  agentId: string;
  system: string;
  /** SHA-256 of the bearer token, hex. Tokens are 256 random bits, so a fast digest is enough. */
  tokenDigest?: string;
  /** Legacy salted scrypt hash ("saltHex:derivedHex"); replaced by tokenDigest on first use. */
  tokenHash?: string;
  logEnrollment?: string;
  fingerprint: string;
  createdAt: number;
  lastSeenAt: number | null;
};

export type PublicAgent = Omit<AgentRecord, "tokenHash" | "tokenDigest">;

export type AgentEnrollment = { agentId: string; system: string; enrollment: string };

/** Older enrollments already use their agent ID for stored log state. */
export function logEnrollmentOf(agent: Pick<AgentRecord, "agentId" | "logEnrollment">): string {
  return agent.logEnrollment ?? agent.agentId;
}

// Approvals and revocations must not race registry writes or system erasure.
let registryWrites: Promise<void> = Promise.resolve();
export function withAgentRegistryLock<T>(work: () => Promise<T>): Promise<T> {
  const run = registryWrites.then(work);
  registryWrites = run.then(() => {}, () => {});
  return run;
}

function storage() {
  return useStorage<AgentRecord>("agents");
}

export function newAgentId(): string {
  return `agent-${randomBytes(8).toString("hex")}`;
}

export function newAgentToken(): string {
  return randomBytes(32).toString("base64url");
}

// Enrollment stores and authentication compares this digest; keep them in lockstep.
function digestToken(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

function verifyTokenHash(token: string, stored: string): boolean {
  const sep = stored.indexOf(":");
  if (sep <= 0) return false;
  const salt = Buffer.from(stored.slice(0, sep), "hex");
  const expected = Buffer.from(stored.slice(sep + 1), "hex");
  if (salt.length !== 16 || expected.length !== 32) return false;
  const derived = scryptSync(token, salt, 32);
  return timingSafeEqual(derived, expected);
}

export async function saveAgent(record: Omit<AgentRecord, "lastSeenAt">): Promise<void> {
  await storage().setItem(record.agentId, { ...record, lastSeenAt: null });
}

export async function getAgent(agentId: string): Promise<AgentRecord | null> {
  return (await storage().getItem(agentId)) ?? null;
}

function matchesEnrollment(record: AgentRecord | null, agent: AgentEnrollment): record is AgentRecord {
  return record !== null && record.system === agent.system && logEnrollmentOf(record) === agent.enrollment;
}

export async function isCurrentEnrollment(agent: AgentEnrollment): Promise<boolean> {
  return matchesEnrollment(await getAgent(agent.agentId), agent);
}

export async function listAgents(): Promise<PublicAgent[]> {
  const keys = await storage().getKeys();
  const agents: PublicAgent[] = [];
  for (const key of keys) {
    const record = await storage().getItem(key);
    if (!record) continue;
    const { tokenHash: _tokenHash, tokenDigest: _tokenDigest, ...pub } = record;
    agents.push(pub);
  }
  return agents.sort((a, b) => a.createdAt - b.createdAt);
}

export async function removeAgent(agentId: string): Promise<void> {
  await storage().removeItem(agentId);
}

export async function findAgentBySystem(system: string): Promise<AgentRecord | null> {
  const keys = await storage().getKeys();
  for (const key of keys) {
    const record = await storage().getItem(key);
    if (record && record.system === system) return record;
  }
  return null;
}

export async function touchAgent(agent: AgentEnrollment): Promise<void> {
  await withAgentRegistryLock(async () => {
    const record = await getAgent(agent.agentId);
    if (!matchesEnrollment(record, agent)) return;
    await storage().setItem(agent.agentId, { ...record, lastSeenAt: Date.now() });
  });
}

// Every agent request (metrics, log sync, a log batch per second while
// capturing) authenticates here, so it must stay cheap: one digest, then a
// constant-time compare per record. Only records enrolled before tokenDigest
// need scrypt, which blocks the event loop; the first request that proves
// such a token upgrades its record, so unknown tokens stop paying for it.
export async function findAgentByToken(token: string): Promise<AgentRecord | null> {
  const digest = digestToken(token);
  const legacy: [string, AgentRecord][] = [];
  for (const key of await storage().getKeys()) {
    const record = await storage().getItem(key);
    if (!record) continue;
    if (record.tokenDigest) {
      if (timingSafeEqual(Buffer.from(record.tokenDigest, "hex"), digest)) return record;
    } else if (record.tokenHash) {
      legacy.push([key, record]);
    }
  }
  for (const [key, record] of legacy) {
    if (verifyTokenHash(token, record.tokenHash!)) return upgradeTokenHash(key, record.tokenHash!, digest.toString("hex"));
  }
  return null;
}

// Under the registry lock, so an upgrade cannot resurrect a removed agent or
// overwrite a re-enrollment that happened since the scrypt check.
function upgradeTokenHash(key: string, tokenHash: string, tokenDigest: string): Promise<AgentRecord | null> {
  return withAgentRegistryLock(async () => {
    const current = await storage().getItem(key);
    // A concurrent request with the same token may have upgraded it first.
    if (current?.tokenDigest === tokenDigest) return current;
    if (current?.tokenHash !== tokenHash) return null;
    const { tokenHash: _tokenHash, ...rest } = current;
    const upgraded = { ...rest, tokenDigest };
    await storage().setItem(key, upgraded);
    return upgraded;
  });
}

export async function isSystemTaken(system: string): Promise<boolean> {
  const keys = await storage().getKeys();
  for (const key of keys) {
    const record = await storage().getItem(key);
    if (record && record.system === system) return true;
  }
  return false;
}

export function createAgentRecord(system: string, fingerprint: string): { record: Omit<AgentRecord, "lastSeenAt">; token: string } {
  const token = newAgentToken();
  return {
    record: {
      agentId: newAgentId(),
      system,
      tokenDigest: digestToken(token).toString("hex"),
      logEnrollment: `enrollment/${randomUUID()}`,
      fingerprint,
      createdAt: Date.now(),
    },
    token,
  };
}
