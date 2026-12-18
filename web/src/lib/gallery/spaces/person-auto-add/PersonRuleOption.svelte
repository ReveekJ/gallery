<script lang="ts">
  import MenuOption from '#lib/components/shared-components/context-menu/MenuOption.svelte';
  import PersonRuleModal from '#lib/gallery/spaces/person-auto-add/PersonRuleModal.svelte';
  import { authManager } from '#lib/managers/auth-manager.svelte.ts';
  import { featureFlagsManager } from '#lib/managers/feature-flags-manager.svelte.ts';
  import { modalManager } from '@immich/ui';
  import { mdiAccountArrowRightOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';

  interface Props {
    spaceId: string;
    spaceName: string;
    hiddenFromMyTimeline: boolean;
    canEdit: () => boolean;
  }

  let { spaceId, spaceName, hiddenFromMyTimeline, canEdit }: Props = $props();

  const open = () =>
    modalManager.show(PersonRuleModal, {
      scope: { userId: authManager.user.id, spaceId },
      spaceName,
      hiddenFromMyTimeline,
      canEdit,
    });
</script>

{#if featureFlagsManager.valueOrUndefined?.spacePersonAutoAdd === true && canEdit()}
  <MenuOption text={$t('space_auto_add')} icon={mdiAccountArrowRightOutline} onClick={open} />
{/if}
