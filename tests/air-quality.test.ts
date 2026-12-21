import { describe, it, expect } from 'vitest';
import { AirQuality } from 'winix-api';
import { airQualityLevel, AirQualityLevel } from '../src/air-quality';

const FOUR_LEVELS = ['01', '02', '03', '04'];

describe('airQualityLevel', () => {
  it('uses the gas sensor when the purifier reports one', () => {
    const status = { attributes: { S07: '2.5', A05: '01' }, airQuality: AirQuality.Poor, aqi: '01' };
    expect(airQualityLevel(status, FOUR_LEVELS)).toBe(AirQualityLevel.Poor);
  });

  it('uses AQI when there is no gas sensor', () => {
    const status = { attributes: { A05: '03' }, aqi: '03' };
    expect(airQualityLevel(status, FOUR_LEVELS)).toBe(AirQualityLevel.Inferior);
    expect(airQualityLevel(status, ['01', '02', '03'])).toBe(AirQualityLevel.Poor);
    expect(airQualityLevel(status)).toBe(AirQualityLevel.Poor);
  });

  it('is unknown when the purifier reports neither', () => {
    expect(airQualityLevel({ attributes: { A02: '1' } })).toBeUndefined();
  });

  it('is unknown for an AQI value outside the scale', () => {
    expect(airQualityLevel({ attributes: { A05: '07' }, aqi: '07' }, FOUR_LEVELS)).toBeUndefined();
    expect(airQualityLevel({ attributes: { A05: '07' }, aqi: '07' })).toBeUndefined();
  });

  it('falls back to position when the catalog scale has an unexpected size', () => {
    const status = { attributes: { A05: '02' }, aqi: '02' };
    expect(airQualityLevel(status, ['01', '02', '03', '04', '05', '06'])).toBe(AirQualityLevel.Fair);
  });
});
