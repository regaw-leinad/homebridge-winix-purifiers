export interface WinixPluginAuth {
  username: string;
  password: string;
  userId: string;
}

export interface DeviceOverride {
  deviceId: string;
  serialNumber?: string;
  nameDevice?: string;
  nameAirQualitySensor?: string;
  nameAmbientLightSensor?: string;
  namePlasmawaveSwitch?: string;
  nameAutoSwitch?: string;
  nameSleepSwitch?: string;
  nameDisplayLight?: string;
  nameChildLock?: string;
}

export interface WinixPlatformConfig {
  auth?: WinixPluginAuth;
  exposeAirQuality?: boolean;
  exposeAmbientLight?: boolean;
  exposePlasmawave?: boolean;
  exposeAutoSwitch?: boolean;
  exposeSleepSwitch?: boolean;
  exposeDisplayLight?: boolean;
  exposeChildLock?: boolean;
  filterReplacementIndicatorPercentage?: number;
  liveUpdates?: boolean;
  liveReportIntervalSeconds?: number;
  pollIntervalSeconds?: number;
  deviceRefreshIntervalMinutes?: number;
  deviceOverrides?: DeviceOverride[];
}
