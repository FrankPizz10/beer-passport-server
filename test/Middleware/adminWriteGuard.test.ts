import { isLegacyAdminWriteAllowed } from '../../src/Middleware/adminWriteGuard';

describe('legacy admin write allowlist', () => {
  it('allows safe methods and all collection management methods', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      expect(isLegacyAdminWriteAllowed(method, '/admin/beers')).toBe(true);
    }
    expect(isLegacyAdminWriteAllowed('POST', '/admin/collections')).toBe(true);
    expect(isLegacyAdminWriteAllowed('PUT', '/admin/collections/3')).toBe(true);
    expect(isLegacyAdminWriteAllowed('POST', '/admin/collections/addBeer')).toBe(true);
    expect(isLegacyAdminWriteAllowed('DELETE', '/admin/collections/deleteBeer')).toBe(true);
    expect(isLegacyAdminWriteAllowed('DELETE', '/admin/collections/3')).toBe(true);
  });

  it('keeps every other legacy admin write blocked', () => {
    expect(isLegacyAdminWriteAllowed('POST', '/admin/beers')).toBe(false);
    expect(isLegacyAdminWriteAllowed('DELETE', '/admin/users/uid')).toBe(false);
    expect(isLegacyAdminWriteAllowed('POST', '/admin/collections-unsafe')).toBe(false);
  });
});
