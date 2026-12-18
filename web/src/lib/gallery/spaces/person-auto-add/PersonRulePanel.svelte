<script lang="ts">
  import PersonRuleMatches from '#lib/gallery/spaces/person-auto-add/PersonRuleMatches.svelte';
  import ProfilePicker from '#lib/gallery/spaces/person-auto-add/ProfilePicker.svelte';
  import {
    deleteRuleMutation,
    pauseRuleMutation,
    setRuleMutation,
    type RuleScope,
  } from '#lib/gallery/spaces/person-auto-add/rule.query.ts';
  import { queryClient } from '#lib/queries/client.ts';
  import { locale } from '#lib/stores/preferences.store.ts';
  import { createDateFormatter, createUrl } from '#lib/utils.ts';
  import {
    SpacePersonActiveState,
    SpacePersonMode,
    SpacePersonState,
    getPeopleThumbnailPath,
    type SpacePersonProfileDto,
    type SpacePersonRuleDto,
  } from '@immich/sdk';
  import { Button } from '@immich/ui';
  import { createMutation } from '@tanstack/svelte-query';
  import { t } from 'svelte-i18n';

  interface Props {
    scope: RuleScope;
    spaceName: string;
    hiddenFromMyTimeline: boolean;
    rule: SpacePersonRuleDto;
    recognitionEnabled: boolean;
  }

  let { scope, spaceName, hiddenFromMyTimeline, rule, recognitionEnabled }: Props = $props();

  const save = createMutation(
    () => setRuleMutation(scope),
    () => queryClient,
  );
  const pause = createMutation(
    () => pauseRuleMutation(scope),
    () => queryClient,
  );
  const remove = createMutation(
    () => deleteRuleMutation(scope),
    () => queryClient,
  );
  const busy = $derived(save.isPending || pause.isPending || remove.isPending);
  const needsProfile = $derived(!rule.profile);
  let editing = $state(false);
  let picking = $state(false);
  let confirmation = $state<'automatic' | 'delete'>();
  let profile = $state<SpacePersonProfileDto | null>(rule.profile);
  let mode = $state<SpacePersonRuleDto['mode']>(rule.profile ? rule.mode : SpacePersonMode.Review);
  const configuring = $derived(editing || needsProfile);
  const warning = $derived($t('space_auto_add_warning', { values: { name: spaceName } }));

  const cancel = () => {
    profile = rule.profile;
    mode = rule.profile ? rule.mode : SpacePersonMode.Review;
    editing = false;
    picking = false;
  };

  const activate = () => {
    if (!profile || busy || (mode === SpacePersonMode.Automatic && !recognitionEnabled)) {
      return;
    }
    const spacePersonRuleSetDto = {
      expectedRevision: rule.revision,
      personGroupId: profile.personGroupId,
      mode,
      state: SpacePersonActiveState.Active,
    } as const;

    save.mutate([{ spaceId: scope.spaceId, spacePersonRuleSetDto }], { onSuccess: cancel });
  };

  const enable = () => {
    if (mode === SpacePersonMode.Automatic) {
      confirmation = 'automatic';
    } else {
      activate();
    }
  };

  const confirm = (approved: boolean) => {
    if (approved && confirmation === 'automatic') {
      activate();
    } else if (approved && confirmation === 'delete' && rule.revision) {
      remove.mutate([{ spaceId: scope.spaceId, spacePersonRuleRevisionDto: { expectedRevision: rule.revision } }]);
    }
    confirmation = undefined;
  };
</script>

{#if confirmation}
  <div class="flex flex-col gap-3" role="alert">
    <h3 class="font-medium">{$t(confirmation === 'delete' ? 'space_auto_add_delete' : 'space_auto_add_automatic')}</h3>
    <p>{confirmation === 'delete' ? $t('space_auto_add_pause_hint') : warning}</p>
    <div class="flex flex-wrap justify-end gap-2">
      <Button color="secondary" onclick={() => confirm(false)}>{$t('cancel')}</Button>
      <Button
        color="danger"
        disabled={confirmation === 'automatic' && !recognitionEnabled}
        onclick={() => confirm(true)}>{$t('confirm')}</Button
      >
    </div>
  </div>
{:else}
  {#if !recognitionEnabled}
    <p class="rounded-xl bg-subtle p-3 text-sm">{$t('space_auto_add_disabled')}</p>
  {/if}

  {#if rule.state === SpacePersonState.NeedsSelection}
    <p role="status">{$t('space_auto_add_missing')}</p>
  {/if}

  {#if profile && !picking}
    <div class="flex items-center gap-3">
      <img
        class="size-14 rounded-full object-cover"
        alt=""
        src={createUrl(getPeopleThumbnailPath(profile.personGroupId))}
      />
      <div class="min-w-0 flex-1">
        <p class="truncate font-medium">{profile.name || $t('unknown')}</p>
        {#if !configuring}
          <p class="text-sm">
            {$t(rule.state === SpacePersonState.Active ? 'active' : 'paused')} · {$t(
              rule.mode === SpacePersonMode.Review ? 'space_auto_add_review' : 'space_auto_add_automatic',
            )}
          </p>
          {#if rule.enabledAt}
            <time class="text-xs" datetime={rule.enabledAt}
              >{createDateFormatter($locale).formatDateTime(new Date(rule.enabledAt))}</time
            >
          {/if}
        {/if}
      </div>
      <Button
        size="small"
        variant="ghost"
        disabled={busy}
        onclick={() => (configuring ? (picking = true) : (editing = true))}
      >
        {$t(configuring ? 'change' : 'edit')}
      </Button>
    </div>
  {/if}

  {#if configuring}
    {#if !profile || picking}
      <ProfilePicker
        {scope}
        revision={rule.revision}
        onPick={(person) => {
          profile = person;
          picking = false;
        }}
      />
    {/if}
    {#if profile && !picking}
      <p class="text-sm">{$t('space_auto_add_hint')}</p>
      <div class="flex flex-col gap-2">
        {#each [SpacePersonMode.Review, SpacePersonMode.Automatic] as const as option (option)}
          <label
            class="flex min-h-12 cursor-pointer items-center gap-3 rounded-xl border border-current/20 px-3 has-checked:border-primary has-checked:bg-primary/5"
          >
            <input
              type="radio"
              name="mode"
              bind:group={mode}
              value={option}
              disabled={busy || (option === SpacePersonMode.Automatic && !recognitionEnabled)}
            />
            {$t(option === SpacePersonMode.Review ? 'space_auto_add_review' : 'space_auto_add_automatic')}
          </label>
        {/each}
      </div>
      {#if mode === SpacePersonMode.Automatic}<p class="text-sm">{warning}</p>{/if}
    {/if}
    <div class="flex flex-wrap justify-end gap-2">
      {#if editing || picking}
        <Button color="secondary" disabled={busy} onclick={cancel}>{$t('cancel')}</Button>
      {/if}
      {#if profile && !picking}
        <Button disabled={busy || (mode === SpacePersonMode.Automatic && !recognitionEnabled)} onclick={enable}>
          {$t(rule.state === SpacePersonState.Active ? 'save' : 'enable')}
        </Button>
      {/if}
    </div>
  {/if}

  {#if rule.revision && !editing}
    {const revision = rule.revision}
    <div class="flex flex-wrap items-center justify-between gap-2">
      <Button variant="ghost" color="danger" size="small" disabled={busy} onclick={() => (confirmation = 'delete')}
        >{$t('space_auto_add_delete')}</Button
      >
      {#if rule.state === SpacePersonState.Active}
        <Button
          color="secondary"
          disabled={busy}
          onclick={() =>
            pause.mutate([{ spaceId: scope.spaceId, spacePersonRuleRevisionDto: { expectedRevision: revision } }])}
          >{$t('pause')}</Button
        >
      {:else if rule.state === SpacePersonState.Paused}
        <Button disabled={busy || (mode === SpacePersonMode.Automatic && !recognitionEnabled)} onclick={enable}
          >{$t('resume')}</Button
        >
      {/if}
    </div>
    <p class="text-sm">{$t('space_auto_add_pause_hint')}</p>
    {#if rule.state === SpacePersonState.Active}
      <PersonRuleMatches
        {scope}
        {revision}
        {hiddenFromMyTimeline}
        pendingCount={rule.pendingCount}
        automatic={rule.mode === SpacePersonMode.Automatic}
      />
    {/if}
  {/if}
{/if}
