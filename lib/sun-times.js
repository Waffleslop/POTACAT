'use strict';
// Sunrise and sunset at a place, to about a quarter of an hour: enough to pick
// the day band or the night band. Pure.

/** { sunrise, sunset } in UTC hours for a date. */
function getSunTimes(lat, lon, date) {
  const dayOfYear = Math.floor((date - new Date(date.getFullYear(), 0, 0)) / 86400000);
  const declination = -23.45 * Math.cos(2 * Math.PI / 365 * (dayOfYear + 10));
  const decRad = declination * Math.PI / 180;
  const latRad = lat * Math.PI / 180;
  const cosHA = -(Math.sin(latRad) * Math.sin(decRad)) / (Math.cos(latRad) * Math.cos(decRad));
  if (cosHA > 1) return { sunrise: 12, sunset: 12 };   // polar night
  if (cosHA < -1) return { sunrise: 0, sunset: 24 };   // midnight sun
  const ha = Math.acos(cosHA) * 180 / Math.PI;
  const noon = 12 - lon / 15;
  return { sunrise: noon - ha / 15, sunset: noon + ha / 15 };
}

/** Is it day at pos ({ lat, lon }) now? A station with no position: day. */
function isDaytimeAt(pos, now) {
  if (!pos) return true;
  const utcH = now.getUTCHours() + now.getUTCMinutes() / 60;
  const sun = getSunTimes(pos.lat, pos.lon, now);
  return utcH >= sun.sunrise && utcH < sun.sunset;
}

module.exports = { getSunTimes, isDaytimeAt };
