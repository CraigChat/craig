<script lang="ts">
  import Icon from '@iconify/svelte';
  import alertIcon from '@iconify-icons/mdi/alert-circle';
  import lockIcon from '@iconify-icons/mdi/lock';
  import warnIcon from '@iconify-icons/mdi/warning';
  import { onMount } from 'svelte';
  import { fade, fly } from 'svelte/transition';
  import { t } from 'svelte-i18n';
  import Portal from 'svelte-portal';

  import FormatButton from '$components/FormatButton.svelte';
  import RequiresTier from '$components/RequiresTier.svelte';
  import { device, refreshDeviceCapabilities } from '$lib/device';
  import { type MinizelFormat, removeStaleRuns } from '$lib/minizel';
  import { jobOpen } from '$lib/recording/data';
  import { audioButtons, type FocusedButton, type SectionButton, transcriptionButtons } from '$lib/recording/sections';
  import type { MinimalRecordingInfo, RecordingPageEmitter } from '$lib/types';
  import { convertT, type Translatable } from '$lib/util';

  import AvatarOverlaysButton from './AvatarOverlaysButton.svelte';
  import DownloadAvatarsButton from './DownloadAvatarsButton.svelte';
  import DownloadModal from './DownloadModal.svelte';
  import MinizelModal from './MinizelModal.svelte';
  import WhichDoIUse from './WhichDoIUse.svelte';

  interface Props {
    emitter: RecordingPageEmitter;
    features: MinimalRecordingInfo['features'];
    noUsers?: boolean;
    live?: boolean;
  }

  let { emitter, features, noUsers, live }: Props = $props();

  function onButtonClick(button: SectionButton, section: Translatable) {
    focusedButton = { ...button, section };
  }

  let audioShowHidden = $state(false);
  let showWDIU = $state(false);

  let focusedButton: FocusedButton | null = $state(null);
  let minizelModal: { format: MinizelFormat; mix: boolean } | null = $state(null);
  let minizelProcessing = $state(false);

  function onModalClick(this: any, e: any) {
    if (e.target === this) {
      focusedButton = null;
      showWDIU = false;
      if (!minizelProcessing) minizelModal = null;
    }
  }

  function isMinizelButtonAvailable(button: SectionButton) {
    if (!button.minizel) return false;
    if (!$device.capabilities.minizel) return false;
    if ($device.capabilities.tempStorage) return true;
    if (button.minizel.mix) return $device.capabilities.showSaveFilePicker;
    return $device.capabilities.showDirectoryPicker;
  }

  onMount(() => {
    refreshDeviceCapabilities();
    removeStaleRuns();
  });
</script>

{#if noUsers}
  <div class="z-1 inline-flex flex-col justify-start rounded-2xl bg-zinc-900 shadow-sm">
    <div class="self-stretch p-6">
      <h2 class="font-display text-xl font-bold text-neutral-100 sm:text-2xl">{$t('download.no_users')}</h2>
      <span class="text-sm sm:text-base">
        <Icon icon={warnIcon} inline class="inline" />
        {$t('download.no_users_description')}
      </span>
    </div>
  </div>
{:else if !$jobOpen}
  <div class="shadow-section z-[1] inline-flex flex-col justify-start rounded-2xl bg-zinc-900">
    <div class="self-stretch px-6 pt-6 pb-3">
      <h2 class="font-display text-xl font-bold text-neutral-100 sm:text-2xl">{$t('download.sections.downloads')}</h2>
      <button class="text-sm font-medium transition-colors hover:text-neutral-200" onclick={() => (showWDIU = true)}>
        {$t('download.wdiu.name')}
      </button>
    </div>
    {#if live}
      <div class="mx-6 flex items-start gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-amber-200">
        <Icon icon={alertIcon} class="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
        <div class="flex flex-col gap-1">
          <span class="text-sm font-semibold text-amber-300 sm:text-base">{$t('recording.live_warning.title')}</span>
          <span class="text-sm text-amber-200/90">{$t('recording.live_warning.description')}</span>
        </div>
      </div>
    {/if}
    <div class="flex flex-col items-start justify-start gap-3 p-6">
      <div class="inline-flex items-center justify-between self-stretch">
        <h3 class="font-display text-xl font-semibold text-neutral-100">{$t('download.sections.audio')}</h3>
        <button class="text-xs text-neutral-500" onclick={() => (audioShowHidden = !audioShowHidden)}>
          {$t(audioShowHidden ? 'common.show_less' : 'download.show_all_formats')}
        </button>
      </div>
      {#each audioButtons as section}
        {@const sectionAvailable =
          (!section.features || !section.features.map((f) => features.includes(f)).includes(false)) &&
          (!section.showFor || audioShowHidden || section.showFor.map((f) => $device.platform[f]).includes(true)) &&
          (!section.capabilities || section.capabilities.map((f) => $device.capabilities[f]).includes(true))}
        {@const sectionHasMinizel = section.buttons.some((b) => b.minizel)}
        {@const minizelSectionAvailable = sectionHasMinizel && $device.capabilities.minizel}
        {#if sectionAvailable || minizelSectionAvailable}
          <div class="inline-flex flex-col items-start justify-start gap-2">
            <div class="text-base font-medium text-neutral-400">
              {convertT(section.title, $t)}
              {#if section.beta}
                <span class="rounded-full bg-purple-400 px-2 py-1 text-xs font-bold text-black uppercase">{$t('common.beta')}</span>
              {/if}
            </div>
            <div class="inline-flex flex-wrap items-start justify-start gap-3 self-stretch">
              {#each section.buttons as button}
                {@const featureAvailable = !button.features || !button.features.map((f) => features.includes(f)).includes(false)}
                {@const available = !button.showFor || button.showFor.map((f) => $device.platform[f]).includes(true)}
                {#if featureAvailable && (button.minizel ? isMinizelButtonAvailable(button) : true) && (available || audioShowHidden)}
                  <FormatButton
                    ennuizel={!!button.ennuizel}
                    minizel={!!button.minizel}
                    suffix={button.suffix ? convertT(button.suffix, $t) : undefined}
                    suffixParentheses={button.suffixParentheses}
                    icon={button.icon}
                    onclick={() => {
                      if (button.minizel) {
                        minizelModal = { format: button.minizel.format, mix: button.minizel.mix ?? false };
                        window.plausible('minizel', {
                          u: `${location.origin}/rec/:id`,
                          props: { format: button.minizel.format, mix: button.minizel.mix ?? false }
                        });
                      } else onButtonClick(button, section.title);
                    }}
                  >
                    {convertT(button.text, $t)}
                  </FormatButton>
                {/if}
              {/each}
            </div>
          </div>
        {/if}
      {/each}
    </div>

    <div class="flex flex-col items-stretch justify-start gap-3 p-6">
      <div class="inline-flex items-center gap-1 self-stretch">
        <h3 class="font-display text-xl font-semibold text-neutral-100">{$t('download.sections.transcription')}</h3>
      </div>
      {#if features.includes('transcription')}
        <div class="inline-flex flex-wrap items-start justify-start gap-3 self-stretch">
          {#each transcriptionButtons as button}
            {@const featureAvailable = !button.features || !button.features.map((f) => features.includes(f)).includes(false)}
            {@const available = !button.showFor || button.showFor.map((f) => $device.platform[f]).includes(true)}
            {#if featureAvailable && (available || audioShowHidden)}
              <FormatButton
                suffix={button.suffix ? convertT(button.suffix, $t) : undefined}
                suffixParentheses={button.suffixParentheses}
                icon={button.icon}
                onclick={() => onButtonClick({ ...button, jobType: 'transcription' }, $t('download.sections.transcription'))}
              >
                {convertT(button.text, $t)}
              </FormatButton>
            {/if}
          {/each}
        </div>
      {:else}
        <RequiresTier minTier={30} />
      {/if}
    </div>

    <div class="flex flex-col items-stretch justify-start gap-3 p-6">
      <div class="inline-flex items-center justify-between self-stretch">
        <h3 class="font-display text-xl font-semibold text-neutral-100">{$t('download.sections.avatars')}</h3>
      </div>
      <DownloadAvatarsButton />
      {#if features.includes('glowers')}
        <AvatarOverlaysButton {emitter} />
      {/if}
    </div>
  </div>
{:else}
  <div class="z-1 inline-flex flex-col justify-start rounded-2xl bg-zinc-900 shadow-sm">
    <div class="self-stretch p-6">
      <h2 class="font-display text-xl font-bold text-neutral-100 sm:text-2xl">{$t('download.sections.downloads')}</h2>
      <span class="text-sm sm:text-base">
        <Icon icon={lockIcon} inline class="inline" />
        {$t('download.active_download_description')}
      </span>
    </div>
  </div>
{/if}

{#if showWDIU}
  <Portal target="body">
    <div
      transition:fade={{ duration: 100 }}
      class="fixed top-0 right-0 bottom-0 left-0 z-30 flex items-end justify-center bg-black/40 backdrop-blur-xs select-none md:items-center md:px-8"
      aria-hidden="true"
      onclick={onModalClick}
    >
      <div
        transition:fly={{ duration: 250, y: 32 }}
        class="relative inline-flex max-h-[calc(100svh-6rem)] w-5xl flex-col items-start justify-start overflow-hidden rounded-t-lg bg-zinc-900 text-neutral-300 shadow-lg ring-2 ring-black/50 md:rounded-b-lg"
      >
        <WhichDoIUse onclose={() => (showWDIU = false)} />
      </div>
    </div>
  </Portal>
{/if}

{#if focusedButton}
  <Portal target="body">
    <div
      transition:fade={{ duration: 100 }}
      class="fixed top-0 right-0 bottom-0 left-0 z-30 flex items-end justify-center bg-black/40 backdrop-blur-xs select-none md:items-center md:px-8"
      aria-hidden="true"
      onclick={onModalClick}
    >
      <div
        transition:fly={{ duration: 250, y: 32 }}
        class={`relative inline-flex max-h-[calc(100svh-6rem)] w-5xl flex-col items-start justify-start overflow-hidden rounded-t-lg bg-zinc-900 text-neutral-300 shadow-lg ring-2 ${!focusedButton.ennuizel ? 'ring-black/50' : 'ring-red-950/25'} md:rounded-b-lg`}
      >
        {#if !!focusedButton.ennuizel}
          <div class="absolute top-0 right-0 left-0 z-0 h-40 max-h-[75%] bg-linear-to-b from-red-600 to-transparent opacity-25"></div>
        {/if}
        <DownloadModal {emitter} button={focusedButton} onclose={() => (focusedButton = null)} />
      </div>
    </div>
  </Portal>
{/if}

{#if minizelModal}
  <Portal target="body">
    <div
      transition:fade={{ duration: 100 }}
      class="fixed top-0 right-0 bottom-0 left-0 z-30 flex items-end justify-center bg-black/40 backdrop-blur-xs select-none md:items-center md:px-8"
      aria-hidden="true"
      onclick={onModalClick}
    >
      <div
        transition:fly={{ duration: 250, y: 32 }}
        class="relative inline-flex max-h-[calc(100svh-6rem)] w-5xl flex-col items-start justify-start overflow-hidden rounded-t-lg bg-zinc-900 text-neutral-300 shadow-lg ring-2 ring-purple-950/25 md:rounded-b-lg"
      >
        <div class="absolute top-0 right-0 left-0 z-0 h-40 max-h-[75%] bg-linear-to-b from-purple-600 to-transparent opacity-25"></div>
        <MinizelModal
          format={minizelModal.format}
          mix={minizelModal.mix}
          onclose={() => (minizelModal = null)}
          onprocessingchange={(v) => (minizelProcessing = v)}
        />
      </div>
    </div>
  </Portal>
{/if}
