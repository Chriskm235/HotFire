/**
 * Failure modes an operator should keep in mind at each part of the stand.
 *
 * The inspector lists them under "Failures that start or show up here". This is
 * HotFire's own catalogue: what can go wrong on a pressure-fed hypergolic stand,
 * written for the person reading the telemetry. The Game Master can simulate each
 * of them (a test checks that the two lists name the same failures), but HotFire
 * does not depend on the Game Master to describe them.
 */
export const FAILURE_MODES = {
  'sensor-open': { name: "Sensor open circuit", summary: "A broken wire or failed transducer. The channel pins to one end of the ADC range." },
  'sensor-stuck': { name: "Frozen sensor", summary: "The channel holds the value it had when the fault started, e.g. a hung signal conditioner." },
  'sensor-drift': { name: "Sensor drift", summary: "The reading creeps away from the truth at a steady rate, e.g. a thermal zero shift in a pressure transducer." },
  'sensor-bias': { name: "Calibration error", summary: "Wrong calibration coefficients were loaded: a gain error and an offset." },
  'sensor-noise': { name: "Ground loop / EMI pickup", summary: "A ground loop or a nearby power cable puts mains hum and broadband noise on the channel." },
  'sensor-intermittent': { name: "Intermittent connector", summary: "A loose connector makes and breaks contact, so the channel glitches to a rail for a few milliseconds at a time." },
  'leak': { name: "Propellant leak", summary: "Propellant escapes into the vacuum cell, either from the feed line (always) or from the injector manifold (only while the valve is open)." },
  'clog': { name: "Clog / partial blockage", summary: "Debris or frozen propellant restricts one side. The location decides which pressures move." },
  'cavitation': { name: "Cavitation", summary: "Pressure at a venturi or valve falls to the propellant’s vapour pressure. Vapour bubbles form and collapse." },
  'gas-ingestion': { name: "Helium ingestion", summary: "Helium pressurant gets into one propellant line. Bubbly: helium dissolved in the propellant comes out of solution as fine bubbles. Slugs: pockets of ullage gas are drawn into the outlet (a failed diaphragm or a sloshing tank) and pass through in bursts." },
  'regulator': { name: "Pressurant regulator failure", summary: "The helium regulator fails open (tank pressure creeps up) or droops (tank pressure sags)." },
  'valve': { name: "Main valve malfunction", summary: "The main propellant valve sticks part-open, actuates slowly, or fails to close on cutoff." },
  'hard-start': { name: "Hard start", summary: "Ignition is late, propellant pools in the chamber, then lights all at once." },
  'chug': { name: "Chugging (low-frequency instability)", summary: "The feed system and chamber couple and oscillate together, typically at 100–300 Hz." },
  'acoustic': { name: "Acoustic combustion instability", summary: "A high-frequency chamber acoustic mode (e.g. first tangential) locks in with the combustion. It scrubs the wall and can burn through in seconds." },
  'no-light': { name: "Ignition failure (no light)", summary: "Propellants flow but do not burn, e.g. frozen oxidiser or contaminated fuel." },
  'throat-erosion': { name: "Throat erosion", summary: "The nozzle throat ablates and gets wider while the engine fires." },
  'cooling-loss': { name: "Loss of film cooling", summary: "A blocked film-cooling orifice lets a hot streak reach the chamber wall." },
  'loose-mount': { name: "Loose thrust-stand mount", summary: "A loose bolt in the thrust-stand flexure lowers its stiffness and damping." },
  'vibration': { name: "Mysterious vibration", summary: "An unexplained tone on the injector accelerometers: a loose fitting, a facility pump, or a cracked bracket." },
  'vacuum-pump': { name: "Vacuum pump trip", summary: "The cell’s vacuum pumps stop. Exhaust and outgassing accumulate in the cell." },
} as const;

export type FailureModeId = keyof typeof FAILURE_MODES;
