import { SharedSpaceRole } from 'src/enum.js';
import { classifyClient } from 'src/gallery/utils/client-version.js';
import { memberRoleForClient } from 'src/gallery/utils/space-member-management.js';
import { factory } from 'test/small.factory.js';

describe('Space member responses for mobile clients', () => {
  it.each([
    [{ 'user-agent': 'immich-ios/5.11.1', 'x-gallery-app': '5.11.1' }, SharedSpaceRole.Editor],
    [{ 'user-agent': 'immich-ios/5.10.0' }, SharedSpaceRole.Editor],
    [{ devicetype: 'iOS', 'x-gallery-app': '5.11.1' }, SharedSpaceRole.Editor],
    [{ 'user-agent': 'Mozilla/5.0', 'x-gallery-app': '5.11.1' }, SharedSpaceRole.Contributor],
    [{ 'user-agent': 'immich-ios/5.12.0' }, SharedSpaceRole.Contributor],
  ] as const)('maps only the unsupported wire value for %j', (headers, expected) => {
    const { legacySpaceRoles } = classifyClient(headers, factory.auth());
    for (const role of Object.values(SharedSpaceRole)) {
      expect(memberRoleForClient(role, legacySpaceRoles)).toBe(role === SharedSpaceRole.Contributor ? expected : role);
    }
  });
});
