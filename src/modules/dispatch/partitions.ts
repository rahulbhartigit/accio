import { latLngToCell } from 'h3-js';
import { config } from '../../common/config.js';

export function zoneFor(lat:number, lng:number) {
  // Fold the H3 digits, excluding the constant unused low bits.
  const cell = latLngToCell(lat,lng,8);
  return Number((BigInt('0x'+cell) >> 21n) % BigInt(config.DISPATCH_ZONES));
}

export function queueName(zone:number) {
  return config.DISPATCH_ZONES === 1 && config.H3_CITY === 'default'
    ? 'dispatch-order' : `dispatch-order-${config.H3_CITY}-${zone}`;
}

export function allZones() {
  return Array.from({length:config.DISPATCH_ZONES},(_,i) => i);
}
