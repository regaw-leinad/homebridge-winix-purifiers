import { Airflow } from 'winix-api';

// winix-api has no name for this speed.
const SUPER = '08' as Airflow;
const SLOWEST_FIRST = [Airflow.Low, Airflow.Medium, Airflow.High, Airflow.Turbo, SUPER];
const SLEEP_ROTATION_SPEED = 1;

/**
 * The fan speeds a purifier model has, as positions on HomeKit's 0 to 100 slider.
 */
export class FanSpeeds {
  constructor(
    readonly speeds: Airflow[],
    readonly hasSleep: boolean,
  ) {
  }

  rotationSpeed(airflow: Airflow): number {
    if (airflow === Airflow.Sleep) {
      return SLEEP_ROTATION_SPEED;
    }
    const position = this.speeds.indexOf(this.nearest(airflow)) + 1;
    return Math.round(position * 100 / this.speeds.length);
  }

  /**
   * The bottom of the slider is Sleep, or the lowest speed on a model without it.
   */
  airflow(rotationSpeed: number): Airflow {
    const position = Math.round(rotationSpeed * this.speeds.length / 100);
    if (position < 1) {
      return this.hasSleep ? Airflow.Sleep : this.speeds[0];
    }
    return this.speeds[Math.min(position, this.speeds.length) - 1];
  }

  private nearest(airflow: Airflow): Airflow {
    const rank = SLOWEST_FIRST.indexOf(airflow);
    const notFaster = this.speeds.filter(speed => SLOWEST_FIRST.indexOf(speed) <= rank);
    return notFaster.at(-1) ?? this.speeds[0];
  }
}

export const WITHOUT_CATALOG = new FanSpeeds([Airflow.Low, Airflow.Medium, Airflow.High, Airflow.Turbo], true);

export function fanSpeeds(airflowValues: string[] | undefined): FanSpeeds {
  const listed = airflowValues ?? [];
  const speeds = SLOWEST_FIRST.filter(speed => listed.includes(speed));
  if (speeds.length === 0) {
    return WITHOUT_CATALOG;
  }
  return new FanSpeeds(speeds, listed.includes(Airflow.Sleep));
}
