export function dischargeMinutes(energyWh: number | null, batteryPowerW: number | null) {
  if (energyWh === null || !Number.isFinite(energyWh) || energyWh < 0 ||
      batteryPowerW === null || !Number.isFinite(batteryPowerW) || batteryPowerW >= 0) return null;

  const minutes = energyWh / -batteryPowerW * 60;
  return Number.isFinite(minutes) ? minutes : null;
}

export function chargeMinutes(energyWh: number | null, socPct: number | null, batteryPowerW: number | null) {
  if (energyWh === null || !Number.isFinite(energyWh) || energyWh < 0 ||
      socPct === null || !Number.isFinite(socPct) || socPct <= 0 || socPct > 100 ||
      batteryPowerW === null || !Number.isFinite(batteryPowerW) || batteryPowerW <= 0) return null;

  const minutes = energyWh / socPct * (100 - socPct) / batteryPowerW * 60;
  return Number.isFinite(minutes) ? minutes : null;
}

export function formatDischargeTime(minutes: number) {
  if (minutes === 0) return "0 хв";
  if (minutes < 1) return "< 1 хв";

  const rounded = Math.round(minutes);
  const hours = Math.floor(rounded / 60);
  const remainingMinutes = rounded % 60;
  if (hours >= 24) return `≈ ${Math.floor(hours / 24)} дн ${hours % 24} год`;
  if (hours > 0) return `≈ ${hours} год ${remainingMinutes} хв`;
  return `≈ ${remainingMinutes} хв`;
}

export function batteryTimeDisplay({ energyWh, socPct, batteryPowerW, inverterState, stale }: {
  energyWh: number | null;
  socPct: number | null;
  batteryPowerW: number | null;
  inverterState: number | null;
  stale: boolean;
}) {
  const charging = !stale && inverterState !== 6 && batteryPowerW !== null && batteryPowerW > 0;
  const full = !stale && inverterState !== 6 && socPct === 100 && (batteryPowerW === null || batteryPowerW >= 0);
  const label = charging || full ? "До повного заряду" : "Час роботи";
  if (stale) return { label, value: "Потрібні свіжі дані", estimated: false };
  if (inverterState === 6) return { label, value: "Байпас", estimated: false };
  if (full) return { label, value: "Повністю заряджено", estimated: false };

  const minutes = charging
    ? chargeMinutes(energyWh, socPct, batteryPowerW)
    : dischargeMinutes(energyWh, batteryPowerW);
  if (minutes !== null) return { label, value: formatDischargeTime(minutes), estimated: true };
  return { label, value: !charging && batteryPowerW !== null && batteryPowerW >= 0 ? "Без розряду" : "Бракує даних", estimated: false };
}
