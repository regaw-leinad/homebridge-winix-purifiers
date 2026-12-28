import { AirQuality, DeviceStatus } from 'winix-api';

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
 * PM10 in µg/m³, from S06. Some models send their PM10 level there ("01" to "03"); measurements aren't zero-padded.
 */
export function pm10Density(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^\d+$/.test(raw) || (raw.length > 1 && raw.startsWith('0'))) {
    return undefined;
  }
  return Number(raw);
}

/**
 * The purifier's air quality, from the AQI (A05) its light shows, else from its gas sensor (S07).
 * aqiValues are the model's AQI values from Winix's catalog, best first.
 */
export function airQualityLevel(
  status: Pick<DeviceStatus, 'airQuality' | 'aqi'>,
  aqiValues?: string[],
): AirQualityLevel | undefined {
  if (status.aqi === undefined) {
    return status.airQuality && LEVEL_BY_AIR_QUALITY[status.airQuality];
  }

  const scale = aqiValues && SCALE_BY_LEVEL_COUNT[aqiValues.length];
  if (aqiValues && scale) {
    return scale[aqiValues.indexOf(status.aqi)];
  }
  return SCALE_WITHOUT_CATALOG[parseInt(status.aqi, 10) - 1];
}
