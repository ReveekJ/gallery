import PersonRuleModal from '#lib/gallery/spaces/person-auto-add/PersonRuleModal.svelte';
import PersonRuleOption from '#lib/gallery/spaces/person-auto-add/PersonRuleOption.svelte';
import { authManager } from '#lib/managers/auth-manager.svelte.ts';
import { featureFlagsManager } from '#lib/managers/feature-flags-manager.svelte.ts';
import { canWriteSpace } from '#lib/utils/space-utils.ts';
import type { MockData } from '#test/common/data.ts';
import { test } from '#test/unit/fixtures.ts';
import { SpacePersonMode, SpacePersonResult, SpacePersonState, type SpacePersonRuleDto } from '@immich/sdk';
import { expect, vi } from 'vitest';
import { render } from 'vitest-browser-svelte';
import { page } from 'vitest/browser';

const space = { spaceId: 'space', spaceName: 'Family', hiddenFromMyTimeline: false, canEdit: () => true };
const profile = { personGroupId: 'profile', name: 'Maria' };
const active: SpacePersonRuleDto = {
  state: SpacePersonState.Active,
  revision: 'v1',
  mode: SpacePersonMode.Review,
  profile,
  enabledAt: '2026-01-02T03:04:05.000Z',
  pendingCount: 2,
};
const items = ['first', 'second'].map((assetId) => ({
  assetId,
  faceId: 'face-' + assetId,
  faceUpdateId: 'update-' + assetId,
}));
const button = (name: string) => page.getByRole('button', { name, exact: true });

const open = async (data: MockData, recognition = true) => {
  authManager.setUser(data.user);
  authManager.setPreferences(data.getPreferences());
  data.serverFeatures.spacePersonAutoAdd = true;
  data.serverFeatures.facialRecognition = recognition;
  await featureFlagsManager.init();
  const onClose = vi.fn();
  await render(PersonRuleModal, {
    scope: { userId: data.user.id, spaceId: space.spaceId },
    spaceName: space.spaceName,
    hiddenFromMyTimeline: false,
    canEdit: space.canEdit,
    onClose,
  });
  return onClose;
};

test('hides the action on older servers and for viewers', async ({ api, data }) => {
  const component = await render(PersonRuleOption, space);
  await expect.element(page.getByRole('menuitem')).not.toBeInTheDocument();
  data.serverFeatures.spacePersonAutoAdd = true;
  await featureFlagsManager.init();
  for (const role of ['viewer', 'unknown', undefined]) {
    await component.rerender({ ...space, canEdit: () => canWriteSpace(role) });
    await expect.element(page.getByRole('menuitem')).not.toBeInTheDocument();
  }
  for (const role of ['owner', 'editor', 'contributor']) {
    await component.rerender({ ...space, canEdit: () => canWriteSpace(role) });
    await expect.element(page.getByRole('menuitem')).toHaveTextContent('space_auto_add');
  }
  expect(api.getSpacePersonRule.calls).toHaveLength(0);
});

test('saves only the chosen personal profile and defaults to private review', async ({ api, data, settle }) => {
  let rule: SpacePersonRuleDto = {
    ...active,
    state: SpacePersonState.Off,
    profile: null,
    revision: null,
    enabledAt: null,
    pendingCount: 0,
  };
  api.on({
    getSpacePersonRule: () => ({ json: rule }),
    listSpacePersonProfiles: () => ({ json: { items: [profile], nextCursor: null } }),
    setSpacePersonRule: () => {
      rule = active;
      return { json: rule };
    },
    listSpacePersonMatches: () => ({ json: { revision: 'v1', items, nextCursor: null } }),
  });

  await open(data);
  await button(profile.name).click();
  await expect.element(page.getByRole('radio', { name: 'space_auto_add_review' })).toBeChecked();
  await button('enable').click();
  await settle();
  expect(api.setSpacePersonRule).toHaveBeenCalledWith({
    params: { spaceId: 'space' },
    body: { expectedRevision: null, state: 'active', mode: 'review', personGroupId: 'profile' },
  });
  await expect.element(button('add_to_space')).toBeDisabled();
});

test('clears selection on switching lists and reports individual failures', async ({ api, data, settle }) => {
  api.on({
    getSpacePersonRule: () => ({ json: active }),
    listSpacePersonMatches: () => ({ json: { revision: 'v1', items, nextCursor: null } }),
    decideSpacePersonMatches: () => ({
      json: {
        items: [
          { assetId: 'first', result: SpacePersonResult.Published },
          { assetId: 'second', result: SpacePersonResult.Stale },
        ],
      },
    }),
  });

  await open(data);
  await button('image 1').click();
  await button('space_auto_add_preview').click();
  await expect.element(button('add_to_space')).toBeDisabled();
  await button('image 1').click();
  await button('image 2').click();
  await button('add_to_space').click();
  await settle();
  expect(api.decideSpacePersonMatches).toHaveBeenCalledWith({
    params: { spaceId: 'space' },
    body: { expectedRevision: 'v1', source: 'preview', action: 'approve', items },
  });
  await expect.element(page.getByRole('alert')).toHaveTextContent('space_auto_add_partial');
  await expect.element(button('add_to_space')).toBeDisabled();
});

test('drops stale selections on a conflicting revision and shows the new paused state', async ({
  api,
  data,
  settle,
}) => {
  let rule = active;
  api.on({
    getSpacePersonRule: () => ({ json: rule }),
    listSpacePersonMatches: () => ({ json: { revision: 'v1', items, nextCursor: null } }),
    decideSpacePersonMatches: () => {
      rule = { ...active, state: SpacePersonState.Paused, revision: 'v2' };
      return { status: 409, json: { message: 'Changed' } };
    },
  });
  await open(data);
  await button('image 2').click();
  await button('decline').click();
  await settle();
  expect(api.decideSpacePersonMatches).toHaveBeenCalledWith({
    params: { spaceId: 'space' },
    body: { expectedRevision: 'v1', source: 'pending', action: 'reject', items: [items[1]] },
  });
  await expect.element(button('resume')).toBeVisible();
  await expect.element(button('image 2')).not.toBeInTheDocument();
});

test('keeps existing matches visible but disallows automatic activation without recognition', async ({ api, data }) => {
  api.on({
    getSpacePersonRule: () => ({ json: active }),
    listSpacePersonMatches: () => ({ json: { revision: 'v1', items, nextCursor: null } }),
  });
  const close = await open(data, false);
  await expect.element(button('image 1')).toBeVisible();
  await expect.element(button('pause')).toBeEnabled();
  await button('edit').click();
  await expect.element(page.getByRole('radio', { name: 'space_auto_add_automatic' })).toBeDisabled();
  authManager.reset();
  await expect.poll(() => close.mock.calls.length).toBe(1);
});

test('hides private cards immediately when the account changes', async ({ api, data }) => {
  api.on({
    getSpacePersonRule: () => ({ json: active }),
    listSpacePersonMatches: () => ({ json: { revision: 'v1', items, nextCursor: null } }),
  });

  const close = await open(data);
  await button('image 1').click();
  authManager.setUser({ ...data.user, id: 'other' });
  await expect.element(button('image 1')).not.toBeInTheDocument();
  await expect.element(page.getByText(profile.name)).not.toBeInTheDocument();
  expect(close).toHaveBeenCalledOnce();
  expect(api.decideSpacePersonMatches.calls).toHaveLength(0);
});

test('keeps approval and rejection reachable on a narrow phone', async ({ api, data }) => {
  await page.viewport(375, 667);
  try {
    api.on({
      getSpacePersonRule: () => ({ json: active }),
      listSpacePersonMatches: () => ({ json: { revision: 'v1', items, nextCursor: null } }),
    });
    await open(data);
    await button('image 1').click();
    for (const action of ['decline', 'add_to_space']) {
      const control = button(action);
      await expect.element(control).toBeEnabled();
      const bounds = control.element().getBoundingClientRect();
      expect(bounds.left).toBeGreaterThanOrEqual(0);
      expect(bounds.right).toBeLessThanOrEqual(375);
    }
  } finally {
    await page.viewport(1280, 720);
  }
});

test('requires explicit consent before resuming automatic sharing and invalidates cards on pause', async ({
  api,
  data,
  settle,
}) => {
  let rule = { ...active, mode: SpacePersonMode.Automatic, state: SpacePersonState.Paused };
  api.on({
    getSpacePersonRule: () => ({ json: rule }),
    setSpacePersonRule: () => {
      rule = { ...rule, revision: 'v2', state: SpacePersonState.Active };
      return { json: rule };
    },
    pauseSpacePersonRule: () => {
      rule = { ...rule, revision: 'v3', state: SpacePersonState.Paused };
      return { json: rule };
    },
    listSpacePersonMatches: () => ({ json: { revision: 'v2', items, nextCursor: null } }),
  });

  await open(data);
  await button('resume').click();
  await button('cancel').click();
  await settle();
  expect(api.setSpacePersonRule.calls).toHaveLength(0);
  await button('resume').click();
  await button('confirm').click();
  await settle();
  expect(api.setSpacePersonRule).toHaveBeenCalledWith({
    params: { spaceId: 'space' },
    body: { expectedRevision: 'v1', state: 'active', mode: 'automatic', personGroupId: 'profile' },
  });
  await button('image 1').click();
  await button('pause').click();
  await settle();
  expect(api.pauseSpacePersonRule).toHaveBeenCalledWith({
    params: { spaceId: 'space' },
    body: { expectedRevision: 'v2' },
  });
  await expect.element(button('image 1')).not.toBeInTheDocument();
  await expect.element(button('resume')).toBeVisible();
});

test('removes private cards after the server revokes membership', async ({ api, data, settle }) => {
  api.on({
    getSpacePersonRule: () => ({ json: active }),
    listSpacePersonMatches: () => ({ json: { revision: 'v1', items, nextCursor: null } }),
  });
  await open(data);
  await button('image 1').click();
  api.on({
    getSpacePersonRule: () => ({ status: 403, json: { message: 'Access denied' } }),
    listSpacePersonMatches: () => ({ status: 403, json: { message: 'Access denied' } }),
  });
  await button('refresh').click();
  await settle();
  await expect.element(button('add_to_space')).not.toBeInTheDocument();
  await expect.element(page.getByText(profile.name)).not.toBeInTheDocument();
  expect(api.decideSpacePersonMatches.calls).toHaveLength(0);
});
