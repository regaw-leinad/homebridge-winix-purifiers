import { Airflow, Mode, Plasmawave, Power } from 'winix-api';
import { Control, Controls } from './control-loop';

/** What a purifier changes on its own after a command, observed from device testing. */
export class SideEffects {
  // PlasmaWave as last seen running at a speed other than sleep. The purifier turns it off for sleep
  // and returns to this when it leaves sleep.
  private awakePlasmawave?: Plasmawave;

  /** Call with the purifier's settings whenever they change. */
  seen(settings: Partial<Controls>): void {
    if (settings.power === Power.On && settings.airflow !== Airflow.Sleep) {
      this.awakePlasmawave = settings.plasmawave;
    }
  }

  /** What else changes when the purifier, now at settings, takes this command. */
  of(control: Control, value: Controls[Control], settings: Partial<Controls>): Partial<Controls> {
    if (control === 'power') {
      return value === Power.Off ? { mode: Mode.Auto, plasmawave: Plasmawave.Off } : { plasmawave: Plasmawave.On };
    }
    if (control === 'mode' && value === Mode.Auto) {
      return { airflow: Airflow.Low, ...this.waking(settings) };
    }
    if (control === 'airflow' && value === Airflow.Sleep) {
      return { plasmawave: Plasmawave.Off };
    }
    if (control === 'airflow') {
      return this.waking(settings);
    }
    return {};
  }

  private waking(settings: Partial<Controls>): Partial<Controls> {
    if (settings.airflow !== Airflow.Sleep || this.awakePlasmawave === undefined) {
      return {};
    }
    return { plasmawave: this.awakePlasmawave };
  }
}
