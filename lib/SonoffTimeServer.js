'use strict';

const { BoundCluster } = require('zigbee-clusters');

/**
 * Answers the thermostat's requests for the current time (standard ZCL Time
 * cluster 0x000A; the TP-WGZBA lists it as output cluster, i.e. it reads the
 * time from the coordinator). The thermostat needs the time for its
 * do-not-disturb period and its weekly schedule. Zigbee2MQTT answers these
 * requests for every device; Homey leaves it to the app.
 *
 * Values as in zigbee-herdsman (src/utils/timeService.ts):
 * times are seconds since 2000-01-01 00:00 UTC, timeZone is the offset of the
 * local standard time, dstEnd is the last second of daylight saving time.
 */

const ZIGBEE_EPOCH_MS = Date.UTC(2000, 0, 1);
const NO_DST = 0xFFFFFFFF;
const DAY_MS = 24 * 60 * 60 * 1000;
// Master clock, master for time zone and DST, superseding (as zigbee-herdsman)
const TIME_STATUS = 0b1101;

const toZigbeeTime = ms => Math.round((ms - ZIGBEE_EPOCH_MS) / 1000);

/** Offset of `timeZone` from UTC at instant `ms`, in seconds. */
function offsetAt(ms, timeZone) {
  const parts = {};
  for (const { type, value } of new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(ms))) parts[type] = value;
  const wall = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day),
    Number(parts.hour), Number(parts.minute), Number(parts.second));
  return Math.round((wall - Math.floor(ms / 1000) * 1000) / 1000);
}

/** Instants (ms) in `year` at which the offset changes, with the offset after. */
function transitions(year, timeZone) {
  const result = [];
  let from = Date.UTC(year, 0, 1);
  let before = offsetAt(from, timeZone);
  for (let month = 1; month <= 12; month++) {
    const to = Date.UTC(year, month, 1);
    const after = offsetAt(to, timeZone);
    if (after !== before) {
      // First second with the new offset.
      let low = from;
      let high = to;
      while (high - low > 1000) {
        const middle = low + Math.floor((high - low) / 2000) * 1000;
        if (offsetAt(middle, timeZone) === before) low = middle;
        else high = middle;
      }
      result.push({ at: high, offset: after, change: after - before });
    }
    from = to;
    before = after;
  }
  return result;
}

/**
 * Time zone and daylight saving data for `now` in `timeZone` (IANA name).
 * A zone without regular DST (or an unknown zone) gets no DST.
 */
function timeZoneData(now, timeZone) {
  const plain = { timeZone: offsetAt(now, timeZone), dstStart: NO_DST, dstEnd: NO_DST, dstShift: 0 };
  const year = new Date(now).getUTCFullYear();
  const periods = [];
  for (const y of [year - 1, year, year + 1]) {
    const list = transitions(y, timeZone);
    if (list.length !== 2) continue;
    // Pair each start of DST (offset goes up) with the next end (offset goes down).
    periods.push(...list.filter(item => item.change > 0).map(start => ({ start, y })));
  }
  const all = [year - 1, year, year + 1].flatMap(y => transitions(y, timeZone));
  const ends = all.filter(item => item.change < 0);
  const intervals = periods.map(({ start }) => {
    const end = ends.find(item => item.at > start.at);
    return end ? { start: start.at, end: end.at, shift: start.change, standard: end.offset } : null;
  }).filter(Boolean);
  if (!intervals.length) return plain;

  // The DST period that contains now, else the next one.
  const current = intervals.find(item => now >= item.start && now < item.end)
    || intervals.find(item => item.start > now);
  if (!current) return { ...plain, timeZone: intervals[intervals.length - 1].standard };
  return {
    timeZone: current.standard,
    dstStart: toZigbeeTime(current.start),
    dstEnd: toZigbeeTime(current.end - 1000),
    dstShift: current.shift,
  };
}

/** All Time cluster attributes for instant `now` (ms) in `timeZone`. */
function timeAttributes(now, timeZone) {
  const zone = timeZoneData(now, timeZone);
  const time = toZigbeeTime(now);
  const standardTime = time + zone.timeZone;
  const inDst = zone.dstShift !== 0 && time >= zone.dstStart && time <= zone.dstEnd;
  return {
    time,
    timeStatus: TIME_STATUS,
    timeZone: zone.timeZone,
    dstStart: zone.dstStart,
    dstEnd: zone.dstEnd,
    dstShift: zone.dstShift,
    standardTime,
    localTime: standardTime + (inDst ? zone.dstShift : 0),
    lastSetTime: time,
    validUntilTime: toZigbeeTime(now + DAY_MS),
  };
}

class TimeServer extends BoundCluster {

  /**
   * @param {object} options
   * @param {() => (string|Promise<string>)} options.getTimeZone IANA time zone of the Homey
   * @param {(attributes: number[], values: object, timeZone: string) => void} [options.onRequest]
   */
  constructor({ getTimeZone, onRequest }) {
    super();
    this._getTimeZone = getTimeZone;
    this._onRequest = onRequest;
    this._snapshot = null;
  }

  async readAttributes(request) {
    // One consistent snapshot for all attributes of this request.
    let timeZone = 'UTC';
    try {
      timeZone = (await this._getTimeZone()) || 'UTC';
    } catch (err) {
      timeZone = 'UTC';
    }
    try {
      this._snapshot = timeAttributes(Date.now(), timeZone);
    } catch (err) {
      // Unknown time zone or no time zone data in this runtime.
      timeZone = 'UTC';
      this._snapshot = timeAttributes(Date.now(), timeZone);
    }
    try {
      if (this._onRequest) this._onRequest(request.attributes, this._snapshot, timeZone);
      return await super.readAttributes(request);
    } finally {
      this._snapshot = null;
    }
  }

  get time() { return this._snapshot && this._snapshot.time; }

  get timeStatus() { return this._snapshot && this._snapshot.timeStatus; }

  get timeZone() { return this._snapshot && this._snapshot.timeZone; }

  get dstStart() { return this._snapshot && this._snapshot.dstStart; }

  get dstEnd() { return this._snapshot && this._snapshot.dstEnd; }

  get dstShift() { return this._snapshot && this._snapshot.dstShift; }

  get standardTime() { return this._snapshot && this._snapshot.standardTime; }

  get localTime() { return this._snapshot && this._snapshot.localTime; }

  get lastSetTime() { return this._snapshot && this._snapshot.lastSetTime; }

  get validUntilTime() { return this._snapshot && this._snapshot.validUntilTime; }

}

module.exports = { TimeServer, timeAttributes };
