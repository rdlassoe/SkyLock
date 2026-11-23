import { describe, expect, it } from 'vitest';
import { loadBillingConfig } from '../../packages/billing/src/config.js';
import { loadBookingConfig } from '../../packages/booking/src/config.js';
import { loadPricingConfig } from '../../packages/pricing/src/config.js';
import { loadSeatLockConfig } from '../../packages/seat-lock/src/config.js';

const base = { NODE_ID: '1', CHAOS_TOKEN: 'chaos-token', ADMIN_TOKEN: 'admin-token' };

const seatLockEnv = {
  ...base,
  SERVICE_NAME: 'seat-lock',
  PORT: '7001',
  SELF_URL: 'http://seat-lock-1:7001',
  PEERS: '2=http://toxiproxy:17012,3=http://toxiproxy:17013',
  CLUSTER_URLS: '1=http://seat-lock-1:7001,2=http://seat-lock-2:7002,3=http://seat-lock-3:7003',
  DATABASE_URL: 'postgres://u:p@postgres:5432/db_seatlock_1',
};

describe('validación de configuración al arranque (§5.6, fail fast)', () => {
  it('seat-lock: defaults del §16 del prompt maestro', () => {
    const c = loadSeatLockConfig(seatLockEnv);
    expect(c).toMatchObject({
      HEARTBEAT_INTERVAL_MS: 200,
      ELECTION_TIMEOUT_MIN_MS: 300,
      ELECTION_TIMEOUT_MAX_MS: 600,
      LOCK_TTL_MS: 10000,
      QUORUM_SIZE: 2,
      REPLICATION_MODE: 'sync',
      BULLY_PREEMPT: true,
    });
    expect(c.PEERS).toEqual({ '2': 'http://toxiproxy:17012', '3': 'http://toxiproxy:17013' });
  });

  it('seat-lock: rechaza un lease del líder ≥ ventana de sospecha (ADR-0003 §3)', () => {
    expect(() => loadSeatLockConfig({ ...seatLockEnv, LEADER_LEASE_MS: '1000' })).toThrow(/LEADER_LEASE_MS/);
  });

  it('seat-lock: rechaza timeouts de elección invertidos, NODE_ID ajeno y quórum imposible', () => {
    expect(() => loadSeatLockConfig({ ...seatLockEnv, ELECTION_TIMEOUT_MIN_MS: '700' })).toThrow(
      /ELECTION_TIMEOUT_MIN_MS/,
    );
    expect(() => loadSeatLockConfig({ ...seatLockEnv, NODE_ID: '9' })).toThrow(/NODE_ID/);
    expect(() => loadSeatLockConfig({ ...seatLockEnv, QUORUM_SIZE: '4' })).toThrow(/QUORUM_SIZE/);
    expect(() => loadSeatLockConfig({ ...seatLockEnv, PEERS: '2=http://toxiproxy:17012' })).toThrow(/PEERS/);
  });

  it('booking: majority_of_participants bloqueado en producción', () => {
    const env = {
      ...base,
      SERVICE_NAME: 'booking',
      PORT: '7300',
      DATABASE_URL: 'postgres://u:p@postgres:5432/db_booking',
      SEATLOCK_URLS: 'http://seat-lock-1:7001',
      PRICING_URLS: 'http://pricing-1:7201',
      BILLING_URL: 'http://billing:7400',
    };
    expect(loadBookingConfig(env).QUORUM_MODE).toBe('all');
    expect(loadBookingConfig({ ...env, QUORUM_MODE: 'majority_of_participants' }).QUORUM_MODE).toBe(
      'majority_of_participants',
    );
    expect(() =>
      loadBookingConfig({ ...env, QUORUM_MODE: 'majority_of_participants', NODE_ENV: 'production' }),
    ).toThrow(/QUORUM_MODE/);
  });

  it('pricing y billing: tipos y enums', () => {
    const p = loadPricingConfig({
      ...base,
      SERVICE_NAME: 'pricing',
      PORT: '7201',
      PEERS: '2=http://toxiproxy:17212',
      DATABASE_URL: 'postgres://u:p@postgres:5432/db_pricing_1',
      OCCUPANCY_SOURCE_URLS: 'http://seat-lock-1:7001',
    });
    expect(p).toMatchObject({ GOSSIP_INTERVAL_MS: 500, GOSSIP_FANOUT: 2, GOSSIP_JITTER: 0.2, SURGE_CAP: 2.5 });
    const billingEnv = {
      ...base,
      SERVICE_NAME: 'billing',
      PORT: '7400',
      PEER_URL: 'http://toxiproxy:17412',
      DATABASE_URL: 'postgres://u:p@postgres:5432/db_billing_1',
    };
    expect(() => loadBillingConfig(billingEnv)).toThrow(/INITIAL_ROLE/);
    expect(loadBillingConfig({ ...billingEnv, INITIAL_ROLE: 'PRIMARY' }).SYNC_REPLICATION).toBe(true);
  });
});
