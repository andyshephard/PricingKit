import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AppleConnectCredentials } from '../types';
import { appleKeyConnection } from '../../key-token-source';
import { RequestBudget } from '@/lib/utils/request-budget';

const appleApiRequest = vi.fn();
vi.mock('../client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../client')>();
  return { ...actual, appleApiRequest: (...args: unknown[]) => appleApiRequest(...args) };
});

import { listTerritoryCurrencies } from '../territory-currencies';

const credentials: AppleConnectCredentials = {
  privateKey: 'unused',
  keyId: 'TESTKEY123',
  issuerId: '00000000-0000-0000-0000-000000000000',
  bundleId: 'com.example.test',
};
const connection = appleKeyConnection(credentials);

beforeEach(() => {
  appleApiRequest.mockReset();
});

describe('listTerritoryCurrencies', () => {
  it("reads every page of /territories with the caller's budget and maps alpha-3 -> currency", async () => {
    appleApiRequest
      .mockResolvedValueOnce({
        data: [
          { id: 'USA', type: 'territories', attributes: { currency: 'USD' } },
          { id: 'XXX', type: 'territories', attributes: {} },
        ],
        links: { self: 's', next: 'https://api.appstoreconnect.apple.com/v1/territories?cursor=2' },
      })
      .mockResolvedValueOnce({ data: [{ id: 'BGR', type: 'territories', attributes: { currency: 'EUR' } }], links: { self: 's' } });
    const budget = new RequestBudget({ limit: 10 });

    const currencies = await listTerritoryCurrencies(connection, { budget });

    expect([...currencies]).toEqual([['USA', 'USD'], ['BGR', 'EUR']]);
    expect(appleApiRequest).toHaveBeenCalledTimes(2);
    expect(appleApiRequest.mock.calls[0][1]).toBe('/territories');
    expect(appleApiRequest.mock.calls[0][2]).toMatchObject({ budget });
  });

  it('throws an ApiError when the read fails', async () => {
    appleApiRequest.mockRejectedValue({ status: 500, message: 'boom' });
    await expect(listTerritoryCurrencies(connection)).rejects.toMatchObject({ status: 500, platform: 'apple' });
  });
});
