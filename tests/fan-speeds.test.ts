import { describe, it, expect } from 'vitest';
import { Airflow } from 'winix-api';
import { fanSpeeds, WITHOUT_CATALOG } from '../src/fan-speeds';
import catalogFixture from './fixtures/winix-catalog.json';

const MODELS = catalogFixture as Record<string, { attributes: Record<string, string> }>;
const PURIFIERS = Object.entries(MODELS)
  .filter(([, model]) => 'A05' in model.attributes)
  .map(([modelId, model]) => [modelId, model.attributes.A04.split('/').map(label => label.split(':')[0])] as const);
const airflowOf = (modelId: string) => PURIFIERS.find(([id]) => id === modelId)![1];

const { Low, Medium, High, Turbo, Sleep } = Airflow;
const SUPER = '08' as Airflow;

describe('fan speeds', () => {
  describe.each(PURIFIERS)('catalog model %s', (_modelId, listed) => {
    const speeds = fanSpeeds(listed);

    it('offers exactly the speeds Winix lists for it', () => {
      const offered = [...speeds.speeds, ...(speeds.hasSleep ? [Sleep] : [])];
      expect([...offered].sort()).toEqual([...listed].sort());
    });

    it('gets every speed back from where the slider shows it', () => {
      expect(speeds.speeds.map(speed => speeds.airflow(speeds.rotationSpeed(speed)))).toEqual(speeds.speeds);
      expect(speeds.rotationSpeed(speeds.speeds.at(-1)!)).toBe(100);
    });

    it('never sends a speed it does not list', () => {
      for (let rotationSpeed = 1; rotationSpeed <= 100; rotationSpeed++) {
        expect(listed).toContain(speeds.airflow(rotationSpeed));
      }
    });
  });

  it.each([
    ['C545', [Low, Medium, High, Turbo], true],
    ['T500_US', [Low, Medium, High], true],
    ['T1000_AU', [Low, Medium, High, Turbo, SUPER], true],
    ['T1000_PPS', [Low, Medium, High, Turbo], false],
  ] as const)('%s has its own speeds', (modelId, expected, hasSleep) => {
    const speeds = fanSpeeds(airflowOf(modelId));

    expect(speeds.speeds).toEqual(expected);
    expect(speeds.hasSleep).toBe(hasSleep);
  });

  it.each([[undefined], [[]], [['06']], [['99']]])('is four speeds and Sleep without usable catalog values (%j)', listed => {
    expect(fanSpeeds(listed)).toBe(WITHOUT_CATALOG);
    expect(WITHOUT_CATALOG.speeds).toEqual([Low, Medium, High, Turbo]);
    expect(WITHOUT_CATALOG.hasSleep).toBe(true);
  });

  it('keeps the slider where it has always been for four speeds', () => {
    expect([Sleep, Low, Medium, High, Turbo].map(speed => WITHOUT_CATALOG.rotationSpeed(speed))).toEqual([1, 25, 50, 75, 100]);
    expect([1, 12, 13, 25, 50, 75, 88, 100].map(at => WITHOUT_CATALOG.airflow(at)))
      .toEqual([Sleep, Sleep, Low, Low, Medium, High, Turbo, Turbo]);
  });

  it('spreads three and five speeds over the slider', () => {
    const three = fanSpeeds(airflowOf('T500_US'));
    const five = fanSpeeds(airflowOf('T1000_AU'));

    expect(three.speeds.map(speed => three.rotationSpeed(speed))).toEqual([33, 67, 100]);
    expect(five.speeds.map(speed => five.rotationSpeed(speed))).toEqual([20, 40, 60, 80, 100]);
  });

  it('puts the bottom of the slider at the lowest speed on a model without Sleep', () => {
    expect(fanSpeeds(airflowOf('T1000_PPS')).airflow(1)).toBe(Low);
  });

  it('shows a speed the model does not list as the nearest one below', () => {
    expect(fanSpeeds(airflowOf('T500_US')).rotationSpeed(Turbo)).toBe(100);
    expect(WITHOUT_CATALOG.rotationSpeed(SUPER)).toBe(100);
  });
});
