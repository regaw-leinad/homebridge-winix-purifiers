import { describe, it, expect } from 'vitest';
import { AirQuality } from 'winix-api';
import { airQualityLevel, AirQualityLevel, pm10Density } from '../src/air-quality';

describe('pm10Density', () => {
  it.each([
    ['0', 0], ['7', 7], ['45', 45], ['250', 250],
  ])('reads %s as a measurement', (raw, expected) => {
    expect(pm10Density(raw)).toBe(expected);
  });

  it.each([
    ['a level code', '01'], ['a level code', '03'], ['nothing', undefined], ['text', 'n/a'], ['an empty value', ''],
  ])('is unknown for %s', (_, raw) => {
    expect(pm10Density(raw)).toBeUndefined();
  });
});

const FOUR_LEVELS = ['01', '02', '03', '04'];

describe('airQualityLevel', () => {
  it('uses AQI over the gas sensor, as the purifier\'s light does', () => {
    const status = { attributes: { S07: '2.5', A05: '01' }, airQuality: AirQuality.Poor, aqi: '01' };
    expect(airQualityLevel(status, FOUR_LEVELS)).toBe(AirQualityLevel.Good);
  });

  it('uses the gas sensor when the purifier reports no AQI', () => {
    const status = { attributes: { S07: '2.5' }, airQuality: AirQuality.Poor };
    expect(airQualityLevel(status, FOUR_LEVELS)).toBe(AirQualityLevel.Poor);
  });

  it('names AQI by the model\'s number of levels', () => {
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
