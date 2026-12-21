import { AirQuality, Attribute, DeviceStatus } from 'winix-api';

export enum AirQualityLevel {
  Good = 'good',
  Fair = 'fair',
  Inferior = 'inferior',
  Poor = 'poor',
}

const { Good, Fair, Inferior, Poor } = AirQualityLevel;

const SCALE_BY_LEVEL_COUNT: Record<number, AirQualityLevel[]> = {
  3: [Good, Fair, Poor],
  4: [Good, Fair, Inferior, Poor],
};
const SCALE_WITHOUT_CATALOG = [Good, Fair, Poor, Poor];

const LEVEL_BY_AIR_QUALITY: Record<AirQuality, AirQualityLevel> = {
  [AirQuality.Good]: Good,
  [AirQuality.Fair]: Fair,
  [AirQuality.Poor]: Poor,
};

/**
 * The purifier's air quality, from its gas sensor (S07) when it has one, else from its AQI (A05).
 * aqiValues are the model's AQI values from Winix's catalog, best first.
 */
export function airQualityLevel(
  status: Pick<DeviceStatus, 'airQuality' | 'aqi' | 'attributes'>,
  aqiValues?: string[],
): AirQualityLevel | undefined {
  if (Attribute.AirQuality in status.attributes) {
    return status.airQuality && LEVEL_BY_AIR_QUALITY[status.airQuality];
  }
  if (status.aqi === undefined) {
    return undefined;
  }

  const scale = aqiValues && SCALE_BY_LEVEL_COUNT[aqiValues.length];
  if (aqiValues && scale) {
    return scale[aqiValues.indexOf(status.aqi)];
  }
  return SCALE_WITHOUT_CATALOG[parseInt(status.aqi, 10) - 1];
}
