const R_KM = 6371;
const toRad = (d) => (d * Math.PI) / 180;
export const CITY_SPEED_KMH = 20;
export const HANDOFF_MIN = 5;
export const UNKNOWN_TRAVEL_MIN = 15;
export function haversineKm(a, b) {
  const dLat = toRad(b.lat - a.lat),
    dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R_KM * Math.asin(Math.sqrt(h));
}
export const travelMinutes = (km) => Math.round((km / CITY_SPEED_KMH) * 60);
const okPos = (p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lng);
export function etaMinutes(prepMinutesList, restaurantPos, userPos) {
  const prep = Math.max(0, ...prepMinutesList.filter(Number.isFinite));
  const travel =
    okPos(userPos) && okPos(restaurantPos)
      ? travelMinutes(haversineKm(restaurantPos, userPos))
      : UNKNOWN_TRAVEL_MIN;
  return prep + HANDOFF_MIN + travel;
}
