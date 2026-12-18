import { ConflictException, ForbiddenException } from '@nestjs/common';
import type { Kysely } from 'kysely';
import { AssetType, AssetVisibility, SharedSpaceRole } from 'src/enum.js';
import { SpacePersonDeliveryRepository } from 'src/gallery/repositories/space-person-delivery.repository.js';
import { SpacePersonRuleRepository } from 'src/gallery/repositories/space-person-rule.repository.js';
import { SpacePersonRuleService } from 'src/gallery/services/space-person-rule.service.js';
import { classifyClient } from 'src/gallery/utils/client-version.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { SharedSpaceRepository } from 'src/repositories/shared-space.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import type { DB } from 'src/schema/index.js';
import { SharedSpaceService } from 'src/services/shared-space.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let database: Kysely<DB>;
beforeAll(async () => {
  database = await getKyselyDB();
  vi.stubEnv('GALLERY_SPACE_PERSON_AUTO_ADD', 'true');
});
afterAll(() => vi.unstubAllEnvs());

async function setup(faceRecognitionEnabled = false) {
  const { ctx, sut } = newMediumService(SpacePersonRuleService, {
    database,
    real: [
      AccessRepository,
      SpacePersonRuleRepository,
      SpacePersonDeliveryRepository,
      SharedSpaceRepository,
      UserRepository,
      PersonRepository,
      AssetRepository,
      AlbumRepository,
      SystemMetadataRepository,
      ConfigRepository,
    ],
    mock: [JobRepository, LoggingRepository],
  });
  ctx.getMock(JobRepository).queueAll.mockResolvedValue();
  ctx.getMock(JobRepository).queue.mockResolvedValue();
  const { user } = await ctx.newUser();
  const userId = user.id;
  const auth = factory.auth({ user: { id: userId }, session: {} });
  const { space } = await ctx.newSharedSpace({ createdById: userId, faceRecognitionEnabled });
  const spaceId = space.id;
  const { person } = await ctx.newPerson({ ownerId: userId, name: 'Maria' });
  const { personGroupId } = person;
  const enable = (mode: 'review' | 'automatic' = 'review', expectedRevision: string | null = null) =>
    sut.set(auth, spaceId, { personGroupId, mode, expectedRevision, state: 'active' });
  const photo = async (overrides: Parameters<typeof ctx.newAsset>[0] = {}) => {
    const { asset } = await ctx.newAsset({
      ownerId: userId,
      type: AssetType.Image,
      fileCreatedAt: new Date('1991-04-04T00:00:00Z'),
      ...overrides,
    });
    const addFace = async () => {
      const { result: id } = await ctx.newAssetFace({ assetId: asset.id, isVisible: true });
      const { updateId } = await database
        .selectFrom('asset_face')
        .select('updateId')
        .where('id', '=', id)
        .executeTakeFirstOrThrow();
      const events = await ctx
        .get(SpacePersonDeliveryRepository)
        .assign({ id, updateId, ownerId: userId, personGroupId });
      return events ?? [];
    };
    return { assetId: asset.id, events: await addFace(), addFace };
  };
  const member = (role: SharedSpaceRole) => ctx.newSharedSpaceMember({ userId, spaceId, role });
  const links = () =>
    database.selectFrom('shared_space_asset').select(['assetId', 'addedById']).where('spaceId', '=', spaceId).execute();
  const activity = () =>
    database.selectFrom('shared_space_activity').select('data').where('spaceId', '=', spaceId).execute();
  const decisions = () =>
    database.selectFrom('space_person_decision').select('status').where('spaceId', '=', spaceId).execute();
  return { ctx, sut, spaceId, userId, auth, personGroupId, enable, photo, member, links, activity, decisions };
}

describe('Personal space rules', () => {
  it('enumerates private operations and publication rights for every role', async () => {
    const truth: Record<SharedSpaceRole | 'outside' | 'admin' | 'unknown', boolean> = {
      owner: true,
      contributor: true,
      editor: true,
      viewer: false,
      outside: false,
      admin: false,
      unknown: false,
    };
    const grid: Record<string, string[]> = {};
    for (const role of [...Object.values(SharedSpaceRole), 'outside', 'admin', 'unknown'] as const) {
      const { sut, spaceId, userId, personGroupId, auth, enable, photo, links, activity, decisions } = await setup();
      if (role !== 'outside' && role !== 'admin') {
        await database.insertInto('shared_space_member').values({ spaceId, userId, role }).execute();
      }
      if (role === 'admin') {
        auth.user.isAdmin = true;
      }
      const row: string[] = [];
      grid[role] = row;
      const check = async (call: Promise<unknown>) => {
        if (truth[role]) {
          await call;
          row.push('allow');
        } else {
          await expect(call).rejects.toBeInstanceOf(ForbiddenException);
          row.push('deny');
        }
      };
      await check(sut.get(auth, spaceId));
      await check(sut.profiles(auth, spaceId, {}));
      await check(enable());
      const rule = await database
        .selectFrom('space_person_rule')
        .select('revision')
        .where('spaceId', '=', spaceId)
        .executeTakeFirst();
      expect(!!rule).toBe(truth[role]);
      const expectedRevision = rule?.revision ?? factory.uuid();
      const { assetId, events } = await photo();
      const second = await photo();
      for (const id of [...events, ...second.events]) {
        await sut.evaluate(id);
      }
      await check(sut.matches(auth, spaceId, { source: 'preview' }));
      await check(sut.matches(auth, spaceId, { source: 'pending' }));
      const pending = truth[role] ? await sut.matches(auth, spaceId, { source: 'pending' }) : undefined;
      const items = pending?.items ?? [{ assetId, faceId: factory.uuid(), faceUpdateId: factory.uuid() }];
      for (const [index, action] of (['approve', 'reject'] as const).entries()) {
        await check(
          sut.decide(auth, spaceId, { expectedRevision, action, source: 'pending', items: [items[index] ?? items[0]] }),
        );
      }
      await check(sut.pause(auth, spaceId, { expectedRevision }));
      const paused = await database
        .selectFrom('space_person_rule')
        .selectAll()
        .where('spaceId', '=', spaceId)
        .executeTakeFirst();
      expect(paused?.personGroupId).toBe(truth[role] ? personGroupId : undefined);
      await check(sut.remove(auth, spaceId, { expectedRevision: paused?.revision ?? expectedRevision }));
      expect(await links()).toHaveLength(truth[role] ? 1 : 0);
      expect(await activity()).toHaveLength(truth[role] ? 1 : 0);
      expect(await decisions()).toHaveLength(truth[role] ? 2 : 0);
    }
    expect(grid).toMatchSnapshot();
  });

  it.each([false, true])('publishes once for two faces and a repeated job, with space recognition %s', async (flag) => {
    const { member, enable, photo, sut, links, activity, spaceId, userId, ctx } = await setup(flag);
    await member(SharedSpaceRole.Editor);
    await enable('automatic');
    const { assetId, events, addFace } = await photo();
    const more = await addFace();
    expect(events).toHaveLength(1);
    expect(more).toHaveLength(1);
    await Promise.all([...events, ...more, ...events].map((id) => sut.evaluate(id)));
    expect(await links()).toEqual([{ assetId, addedById: userId }]);
    expect(await activity()).toEqual([{ data: { count: 1, assetIds: [assetId] } }]);
    expect(
      await database
        .selectFrom('space_person_outbox')
        .select('kind')
        .where('spaceId', '=', spaceId)
        .where('kind', '=', 'matchSpace')
        .execute(),
    ).toHaveLength(flag ? 1 : 0);
    await ctx.get(SharedSpaceRepository).removeAssets(spaceId, [assetId]);
    for (const id of await addFace()) {
      await sut.evaluate(id);
    }
    expect(await links()).toEqual([]);
    expect(await activity()).toHaveLength(1);
  });

  it('requires a current pending face and separates old photos and manual assignments', async () => {
    const { ctx, member, enable, photo, sut, auth, spaceId, userId, personGroupId, links } = await setup();
    await member(SharedSpaceRole.Owner);
    const { revision } = await enable();
    const old = await photo({ createdAt: new Date('2000-01-01') });
    expect(old.events).toEqual([]);
    const { asset } = await ctx.newAsset({ ownerId: userId });
    await ctx.newAssetFace({ assetId: asset.id, personGroupId, isVisible: true });
    const first = await sut.matches(auth, spaceId, { source: 'preview', limit: 1 });
    expect(first.items.map((item) => item.assetId)).toEqual([asset.id]);
    const next = await sut.matches(auth, spaceId, { source: 'preview', limit: 1, cursor: first.nextCursor! });
    expect(next.items.map((item) => item.assetId)).toEqual([old.assetId]);
    const fresh = await photo();
    await sut.evaluate(fresh.events[0]);
    const { items } = await sut.matches(auth, spaceId, { source: 'pending' });
    expect(items.map((item) => item.assetId)).toEqual([fresh.assetId]);
    expect(await links()).toEqual([]);
    await database.updateTable('asset_face').set({ personGroupId: null }).where('id', '=', items[0].faceId).execute();
    const decide = (source: 'pending' | 'preview', selected: typeof items) =>
      sut.decide(auth, spaceId, { action: 'approve', expectedRevision: revision!, source, items: selected });
    await expect(decide('pending', items)).resolves.toMatchObject({ items: [{ result: 'unavailable' }] });
    expect(await links()).toEqual([]);
    await expect(decide('preview', next.items)).resolves.toMatchObject({ items: [{ result: 'published' }] });
    await expect(decide('preview', next.items)).resolves.toMatchObject({ items: [{ result: 'alreadyProcessed' }] });
  });

  it('invalidates in-flight work on pause and membership revocation', async () => {
    const { member, enable, photo, sut, auth, spaceId, userId, links, decisions, activity } = await setup();
    await member(SharedSpaceRole.Editor);
    const { revision } = await enable('automatic');
    const a = await photo();
    const paused = await sut.pause(auth, spaceId, { expectedRevision: revision! });
    await expect(enable('automatic', revision)).rejects.toBeInstanceOf(ConflictException);
    await enable('automatic', paused.revision);
    await sut.evaluate(a.events[0]);
    const b = await photo();
    const change = (role: SharedSpaceRole) =>
      database
        .updateTable('shared_space_member')
        .set({ role })
        .where('spaceId', '=', spaceId)
        .where('userId', '=', userId)
        .execute();
    await change(SharedSpaceRole.Viewer);
    await sut.evaluate(b.events[0]);
    await change(SharedSpaceRole.Owner);
    await expect(sut.get(auth, spaceId)).resolves.toMatchObject({ state: 'paused' });
    expect(await links()).toEqual([]);
    expect(await decisions()).toEqual([]);
    expect(await activity()).toEqual([]);
  });

  it('skips album grants even with the timeline hidden and shares only the live still', async () => {
    const { ctx, member, enable, photo, sut, spaceId, userId, links } = await setup();
    await member(SharedSpaceRole.Contributor);
    await enable('automatic');
    const fromAlbum = await photo();
    const { album } = await ctx.newAlbum({ ownerId: userId, albumName: 'Shared' }, [fromAlbum.assetId]);
    await ctx.newSharedSpaceAlbum({ spaceId, albumId: album.id, showInTimeline: false });
    await sut.evaluate(fromAlbum.events[0]);
    expect(await links()).toEqual([]);
    const { asset: video } = await ctx.newAsset({
      ownerId: userId,
      type: AssetType.Video,
      visibility: AssetVisibility.Hidden,
    });
    const live = await photo({ livePhotoVideoId: video.id });
    await sut.evaluate(live.events[0]);
    expect(await links()).toEqual([{ assetId: live.assetId, addedById: userId }]);
  });
});

describe('Personal sharing constraints', () => {
  it('excludes a new stack at confirmation and fails closed for a foreign profile, photo and credentials', async () => {
    const { ctx, member, enable, photo, sut, spaceId, userId, auth, links, decisions } = await setup();
    await member(SharedSpaceRole.Owner);
    const { user: other } = await ctx.newUser();
    const { person } = await ctx.newPerson({ ownerId: other.id });
    await expect(
      sut.set(auth, spaceId, {
        mode: 'review',
        state: 'active',
        personGroupId: person.personGroupId,
        expectedRevision: null,
      }),
    ).rejects.toThrow('Profile unavailable');
    const { revision } = await enable();
    const own = await photo();
    await sut.evaluate(own.events[0]);
    const { items } = await sut.matches(auth, spaceId, { source: 'pending' });
    const sibling = await photo();
    await ctx.newStack({ ownerId: userId }, [own.assetId, sibling.assetId]);
    const { asset } = await ctx.newAsset({ ownerId: other.id });
    const result = await sut.decide(auth, spaceId, {
      source: 'pending',
      action: 'approve',
      expectedRevision: revision!,
      items: [...items, { ...items[0], assetId: asset.id }],
    });
    expect(result.items.map((item) => item.result)).toEqual(['unavailable', 'unavailable']);
    const otherAuth = factory.auth({ user: { id: other.id }, session: {} });
    await ctx.newSharedSpaceMember({ userId: other.id, spaceId, role: SharedSpaceRole.Owner });
    await expect(sut.get(otherAuth, spaceId)).resolves.toMatchObject({ state: 'off', profile: null, pendingCount: 0 });
    await expect(sut.matches(otherAuth, spaceId, { source: 'pending' })).rejects.toBeInstanceOf(ConflictException);
    for (const creds of [{ apiKey: {} }, { sharedLink: {} }, {}]) {
      await expect(sut.get(factory.auth({ user: { id: userId }, ...creds }), spaceId)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    }
    expect(await links()).toEqual([]);
    expect(await decisions()).toEqual([{ status: 'pending' }]);
  });

  it('rolls back membership, activity, decision and event consumption when publication fails', async () => {
    const { ctx, member, enable, photo, sut, spaceId, links, activity, decisions } = await setup(true);
    await member(SharedSpaceRole.Editor);
    await enable('automatic');
    const { events } = await photo();
    const failure = vi
      .spyOn(ctx.get(SharedSpaceRepository), 'logActivity')
      .mockRejectedValueOnce(new Error('activity unavailable'));
    await expect(sut.evaluate(events[0])).rejects.toThrow('activity unavailable');
    failure.mockRestore();
    expect(await links()).toEqual([]);
    expect(await activity()).toEqual([]);
    expect(await decisions()).toEqual([]);
    expect(
      await database.selectFrom('space_person_outbox').select('kind').where('spaceId', '=', spaceId).execute(),
    ).toEqual([{ kind: 'evaluate' }]);
    await sut.evaluate(events[0]);
    expect(await links()).toHaveLength(1);
  });

  it('never promotes a rejection after toggling modes or replacing the rule', async () => {
    const { member, enable, photo, sut, spaceId, auth, links, activity, decisions } = await setup();
    await member(SharedSpaceRole.Owner);
    const { revision } = await enable();
    const { events, addFace } = await photo();
    await sut.evaluate(events[0]);
    const { items } = await sut.matches(auth, spaceId, { source: 'pending' });
    const command = { items, expectedRevision: revision!, source: 'pending', action: 'reject' } as const;
    await sut.decide(auth, spaceId, command);
    await expect(sut.decide(auth, spaceId, { ...command, action: 'approve' })).resolves.toMatchObject({
      items: [{ result: 'conflict' }],
    });
    await sut.remove(auth, spaceId, { expectedRevision: revision! });
    await enable('automatic');
    for (const id of await addFace()) {
      await sut.evaluate(id);
    }
    await expect(sut.matches(auth, spaceId, { source: 'preview' })).resolves.toMatchObject({ items: [] });
    expect(await decisions()).toEqual([{ status: 'rejected' }]);
    expect(await links()).toEqual([]);
    expect(await activity()).toEqual([]);
  });

  it('serializes competing approvals and rejections per photo', async () => {
    const { member, enable, photo, sut, spaceId, auth, links, activity, decisions } = await setup();
    await member(SharedSpaceRole.Editor);
    const { revision } = await enable();
    const { events } = await photo();
    await sut.evaluate(events[0]);
    const { items } = await sut.matches(auth, spaceId, { source: 'pending' });
    const results = await Promise.all(
      (['approve', 'reject'] as const).map((action) =>
        sut.decide(auth, spaceId, { source: 'pending', expectedRevision: revision!, action, items }),
      ),
    );
    const statuses = results.map((result) => result.items[0].result);
    expect(statuses.filter((status) => status === 'conflict')).toHaveLength(1);
    const published = statuses.includes('published');
    expect(await decisions()).toEqual([{ status: published ? 'published' : 'rejected' }]);
    expect(await links()).toHaveLength(published ? 1 : 0);
    expect(await activity()).toHaveLength(published ? 1 : 0);
  });
});

describe('Concurrent shared space writes', () => {
  it('projects Contributor only for older mobile REST readers, including another member', async () => {
    const { ctx, member, auth, spaceId, userId } = await setup();
    await member(SharedSpaceRole.Contributor);
    const { user } = await ctx.newUser();
    await ctx.newSharedSpaceMember({ userId: user.id, spaceId, role: SharedSpaceRole.Viewer });
    const viewer = factory.auth({ user: { id: user.id }, session: {} });
    const service = ctx.getService(SharedSpaceService);
    for (const actor of [auth, viewer]) {
      const ios = classifyClient({ 'user-agent': 'immich-ios/5.11.1', 'x-gallery-app': '5.11.1' }, actor);
      const members = await service.getMembers(ios, spaceId);
      expect(members.find((row) => row.userId === userId)?.role).toBe(SharedSpaceRole.Editor);
      const current = await service.getMembers(actor, spaceId);
      expect(current.find((row) => row.userId === userId)?.role).toBe(SharedSpaceRole.Contributor);
    }
  });
  it('serializes manual publication, automatic publication and removal without duplicate activity', async () => {
    const { ctx, member, enable, photo, sut, spaceId, auth, links, activity } = await setup();
    await member(SharedSpaceRole.Editor);
    await enable('automatic');
    const manual = ctx.getService(SharedSpaceService);
    const one = await photo();
    const selection = { assetIds: [one.assetId] };
    await Promise.all([manual.addAssets(auth, spaceId, selection), sut.evaluate(one.events[0])]);
    await manual.addAssets(auth, spaceId, selection);
    expect(await activity()).toHaveLength(1);
    const two = await photo();
    await sut.evaluate(two.events[0]);
    const repeat = await two.addFace();
    const [removed] = await Promise.all([
      manual.removeAssets(auth, spaceId, { assetIds: [two.assetId] }),
      sut.evaluate(repeat[0]),
    ]);
    expect(removed).toEqual([two.assetId]);
    expect(await links()).toEqual([expect.objectContaining({ assetId: one.assetId })]);
    expect(await activity()).toHaveLength(3);
  });

  it('does not publish after a concurrent demotion owns the lock', async () => {
    const { member, enable, photo, sut, spaceId, userId, links, decisions } = await setup();
    await member(SharedSpaceRole.Editor);
    await enable('automatic');
    const pending = await photo();
    let work: Promise<void> | undefined;
    await database.transaction().execute(async (trx) => {
      await trx
        .updateTable('shared_space_member')
        .set({ role: SharedSpaceRole.Viewer })
        .where('spaceId', '=', spaceId)
        .where('userId', '=', userId)
        .execute();
      work = sut.evaluate(pending.events[0]);
    });
    await work;
    expect(await links()).toEqual([]);
    expect(await decisions()).toEqual([]);
  });

  it('disables the API and invalidates queued work across a disabled server restart', async () => {
    const { member, enable, photo, sut, auth, spaceId, links } = await setup();
    await member(SharedSpaceRole.Editor);
    await enable('automatic');
    const pending = await photo();
    vi.stubEnv('GALLERY_SPACE_PERSON_AUTO_ADD', 'false');
    try {
      await expect(sut.get(auth, spaceId)).rejects.toThrow('Not Found');
      await sut.onBootstrap();
    } finally {
      vi.stubEnv('GALLERY_SPACE_PERSON_AUTO_ADD', 'true');
    }
    await sut.evaluate(pending.events[0]);
    await expect(sut.get(auth, spaceId)).resolves.toMatchObject({ state: 'paused' });
    expect(await links()).toEqual([]);
  });
});
