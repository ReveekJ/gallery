import {
  AssetMediaStatus,
  getAssetInfo,
  getSpacePersonRule,
  listSpacePersonMatches,
  listSpacePersonProfiles,
  setUserOnboarding,
  SharedSpaceRole,
  SpacePersonMode,
  SpacePersonSource,
  SpacePersonState,
  updatePerson,
} from '@immich/sdk';
import { devices, expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { thumbnailUtils } from 'src/gallery-timeline.js';
import { asBearerAuth, baseUrl, utils } from 'src/utils.js';

const fixtures = process.env.GALLERY_FACE_FIXTURES;
const adminToken = process.env.GALLERY_E2E_ADMIN_TOKEN;

test.use({
  ...devices['iPhone 13'],
  browserName: 'webkit',
  locale: 'en-US',
  launchOptions: { executablePath: process.env.GALLERY_WEBKIT_EXECUTABLE },
});

test('real face recognition shares new photos only after the configured consent', async ({
  browser,
  context,
  page,
  request,
}) => {
  if (!fixtures || !adminToken) {
    return test.skip(true, 'Requires a disposable Gallery instance with ML and local face fixtures');
  }
  test.setTimeout(240_000);
  expect(new URL(baseUrl).hostname).toBe('127.0.0.1');
  utils.initSdk();
  const member = (name: string) =>
    utils.userSetup(adminToken, {
      name,
      email: `${randomUUID()}@e2e.test`,
      password: randomUUID(),
      shouldChangePassword: false,
    });
  const owner = await member('Uploader');
  const viewer = await member('Viewer');
  const auth = { headers: asBearerAuth(owner.accessToken) };
  const read = { headers: asBearerAuth(viewer.accessToken) };
  await setUserOnboarding({ onboardingDto: { isOnboarded: true } }, auth);
  await setUserOnboarding({ onboardingDto: { isOnboarded: true } }, read);
  const { id: spaceId } = await utils.createSpace(owner.accessToken, { name: 'Family ML' });
  await utils.addSpaceMember(owner.accessToken, spaceId, { userId: viewer.userId, role: SharedSpaceRole.Viewer });
  const rule = () => getSpacePersonRule({ spaceId }, auth);
  const matches = (source: SpacePersonSource) => listSpacePersonMatches({ source, spaceId }, auth);
  const viewerStatus = async (id: string) => {
    const response = await request.get(`/api/assets/${id}`, read);
    return response.status();
  };
  const upload = async (name: string) => {
    const filename = `${name}.jpg`;
    const asset = await utils.createAsset(
      owner.accessToken,
      {
        fileCreatedAt: '2015-03-10T00:00:00.000Z',
        assetData: { filename, bytes: await readFile(join(fixtures, filename)) },
      },
      { allowDuplicate: true },
    );
    expect(asset.status).toBe(AssetMediaStatus.Created);
    return asset.id;
  };
  const wait = { timeout: 60_000 };
  const button = (name: string) => page.getByRole('dialog').getByRole('button', { name, exact: true });
  const open = async () => {
    const loaded = page.waitForResponse((response) => response.url().includes('/timeline/buckets'));
    await page.goto(`/spaces/${spaceId}`);
    await loaded;
    await page.getByRole('button', { name: 'More', exact: true }).tap({ timeout: 25_000 });
    await page.getByRole('menuitem', { name: 'Auto-add by person' }).tap({ timeout: 10_000 });
    await expect(page.getByRole('dialog')).toBeVisible();
  };
  await utils.setAuthCookies(context, owner.accessToken);
  expect(await rule()).toMatchObject({ state: SpacePersonState.Off });
  await open();
  await expect(page.getByText('No matching people found')).toBeVisible();
  await page.goto('/photos');
  const seeds = await Promise.all(['obama', 'obama_small', 'obama-1080p'].map((name) => upload(name)));
  const profiles = async () => {
    const result = await listSpacePersonProfiles({ spaceId }, auth);
    return result.items;
  };
  await expect.poll(profiles, wait).toHaveLength(1);
  const [{ personGroupId }] = await profiles();
  await updatePerson({ id: personGroupId, personUpdateDto: { name: 'Test profile' } }, auth);
  await open();
  await page.getByText('Test profile', { exact: true }).click();
  await expect(page.getByRole('radio', { name: 'Review first' })).toBeChecked();
  await button('Enable').click();
  await expect.poll(rule).toMatchObject({ state: SpacePersonState.Active, mode: SpacePersonMode.Review });
  const preview = async () => {
    const { items } = await matches(SpacePersonSource.Preview);
    return new Set(items.map(({ assetId }) => assetId));
  };
  await expect.poll(preview, wait).toEqual(new Set(seeds));
  expect(await matches(SpacePersonSource.Pending)).toMatchObject({ items: [] });
  const review = await upload('obama-720p');
  await expect.poll(rule, wait).toMatchObject({ pendingCount: 1 });
  expect(await viewerStatus(review)).toBe(400);
  await open();
  await page.getByLabel('Image 1', { exact: true }).click();
  await button('Add to space').click();
  await expect.poll(() => viewerStatus(review)).toBe(200);
  await expect.poll(rule).toMatchObject({ pendingCount: 0 });
  await button('Edit').click();
  await page.getByRole('radio', { name: 'Add automatically' }).check();
  await button('Save').click();
  expect(await rule()).toMatchObject({ mode: SpacePersonMode.Review });
  await button('Confirm').click();
  await expect.poll(rule).toMatchObject({ mode: SpacePersonMode.Automatic });
  const auto = await upload('obama2');
  await expect.poll(() => viewerStatus(auto), wait).toBe(200);
  expect(await getAssetInfo({ id: auto }, auth)).toMatchObject({ ownerId: owner.userId });
  expect(await viewerStatus(seeds[0])).toBe(400);
  await button('Pause').click();
  await expect.poll(rule).toMatchObject({ state: SpacePersonState.Paused });
  const paused = await upload('obama-480p');
  await expect.poll(() => getAssetInfo({ id: paused }, auth), wait).toMatchObject({ people: [{ id: personGroupId }] });
  expect(await viewerStatus(paused)).toBe(400);
  expect(await viewerStatus(auto)).toBe(200);
  const second = await browser.newContext({ ...devices['iPhone 13'], baseURL: baseUrl, locale: 'en-US' });
  try {
    await utils.setAuthCookies(second, viewer.accessToken);
    const shared = await second.newPage();
    await shared.goto(`/spaces/${spaceId}`);
    await expect(thumbnailUtils.withAssetId(shared, review)).toBeVisible();
    await expect(thumbnailUtils.withAssetId(shared, auto)).toBeVisible();
    await expect(thumbnailUtils.locator(shared)).toHaveCount(2);
    await shared.getByRole('button', { name: 'More', exact: true }).click();
    await expect(shared.getByText('Auto-add by person', { exact: true })).toHaveCount(0);
  } finally {
    await second.close();
  }
});
