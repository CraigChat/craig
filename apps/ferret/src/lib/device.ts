import { writable } from 'svelte/store';

import { browser } from '$app/environment';

import { canUseTempStorage } from './minizel/storage';

interface DeviceInfo {
  userAgent: string;
  platform: {
    windows: boolean;
    mac: boolean;
    unix: boolean;
    iphone: boolean;
    android: boolean;
    mobile: boolean;
    desktop: boolean;
  };
  prefers: {
    language: string;
    reducedMotion: boolean;
    reducedTransparency: boolean;
  };
  capabilities: {
    showSaveFilePicker: boolean;
    showDirectoryPicker: boolean;
    tempStorage: boolean;
    minizel: boolean;
  };
}

const defaultDevice: DeviceInfo = {
  userAgent: '(SvelteKit server render)',
  platform: {
    windows: false,
    mac: false,
    unix: false,
    iphone: false,
    android: false,
    mobile: false,
    desktop: true
  },
  prefers: {
    language: 'en',
    reducedMotion: false,
    reducedTransparency: false
  },
  capabilities: {
    showSaveFilePicker: false,
    showDirectoryPicker: false,
    tempStorage: false,
    minizel: false
  }
};

/** Reactive device store for use in Svelte components */
export const device = writable<DeviceInfo>({ ...defaultDevice });

export type DevicePlatform = keyof DeviceInfo['platform'];
export type DeviceCapability = keyof DeviceInfo['capabilities'];

export function processUserAgent(userAgent: string) {
  const ua = userAgent.toLowerCase();

  const iphone = ua.includes('iphone os');
  const android = ua.includes('android');
  const firefox = ua.includes('firefox');

  device.set({
    ...defaultDevice,
    userAgent,
    platform: {
      windows: ua.includes('windows nt'),
      mac: ua.includes('mac os x') && !iphone,
      unix: (ua.includes('linux') || ua.includes('bsd')) && !android,
      iphone,
      android,
      mobile: iphone || android,
      desktop: !(iphone || android)
    },
    capabilities: {
      showSaveFilePicker: !firefox,
      showDirectoryPicker: !firefox,
      tempStorage: true,
      minizel: true
    }
  });
}

/** Refresh device capabilities - call once after mount to ensure reactivity */
export async function refreshDeviceCapabilities() {
  if (!browser) return;

  device.update((d) => {
    const hasShowSaveFilePicker = typeof window.showSaveFilePicker === 'function';
    const hasShowDirectoryPicker = typeof window.showDirectoryPicker === 'function';

    return {
      ...d,
      prefers: {
        language: navigator.language.toLowerCase().slice(0, 2) || 'en',
        reducedMotion: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
        reducedTransparency: window.matchMedia('(prefers-reduced-transparency: reduce)').matches
      },
      capabilities: {
        showSaveFilePicker: hasShowSaveFilePicker,
        showDirectoryPicker: hasShowDirectoryPicker,
        tempStorage: d.capabilities.tempStorage,
        minizel: hasShowSaveFilePicker || hasShowDirectoryPicker || d.capabilities.tempStorage
      }
    };
  });

  const tempStorage = await canUseTempStorage();
  device.update((d) => ({
    ...d,
    capabilities: {
      ...d.capabilities,
      tempStorage,
      minizel: d.capabilities.showSaveFilePicker || d.capabilities.showDirectoryPicker || tempStorage
    }
  }));
}

if (browser) {
  processUserAgent(navigator.userAgent);
  refreshDeviceCapabilities();
}
