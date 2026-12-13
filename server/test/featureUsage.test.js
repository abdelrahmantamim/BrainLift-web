import { beforeEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.fn();
vi.mock('../config/services.config.js', () => ({ getDb: () => ({ rpc }) }));
const { reserveFeatureUsage, finalizeFeatureUsage, releaseFeatureUsage } = await import('../services/featureUsage.service.js');

beforeEach(() => rpc.mockReset());

describe('feature usage reservation lifecycle', () => {
  it('reserves atomically through the admission RPC', async () => {
    rpc.mockResolvedValue({ data: [{ allowed: true, current_usage: 3 }], error: null });
    const result = await reserveFeatureUsage({ userId: 'u1', feature: 'quiz', period: 'daily', limit: 3, operationId: 'op1' });
    expect(result).toEqual(expect.objectContaining({ allowed: true, currentUsage: 3, operationId: 'op1' }));
    expect(rpc).toHaveBeenCalledWith('reserve_feature_usage', expect.objectContaining({ p_operation_id: 'op1', p_user_id: 'u1', p_feature: 'quiz' }));
  });

  it('reports denied reservations without committing usage', async () => {
    rpc.mockResolvedValue({ data: [{ allowed: false, current_usage: 3 }], error: null });
    await expect(reserveFeatureUsage({ userId: 'u1', feature: 'quiz', period: 'daily', limit: 3, operationId: 'op2' })).resolves.toMatchObject({ allowed: false });
  });

  it('uses idempotent terminal RPCs', async () => {
    rpc.mockResolvedValue({ data: true, error: null });
    await finalizeFeatureUsage('op1');
    await finalizeFeatureUsage('op1');
    await releaseFeatureUsage('op2');
    await releaseFeatureUsage('op2');
    expect(rpc.mock.calls.filter(([name]) => name === 'finalize_feature_usage')).toHaveLength(2);
    expect(rpc.mock.calls.filter(([name]) => name === 'release_feature_usage')).toHaveLength(2);
  });

  it('reserves unlimited usage so successful operations remain visible in analytics', async () => {
    rpc.mockResolvedValue({ data: [{ allowed: true, current_usage: 101 }], error: null });
    await expect(reserveFeatureUsage({ userId: 'u1', feature: 'chat', period: 'daily', limit: -1, operationId: 'op3' })).resolves.toMatchObject({ allowed: true, operationId: 'op3' });
    expect(rpc).toHaveBeenCalledWith('reserve_feature_usage', expect.objectContaining({ p_limit: -1 }));
  });
});

// The SQL behind these calls (one winner for the last slot, idempotent finalize/release)
// is exercised against a real database in test/integration/migrationFunctions.itest.js.
