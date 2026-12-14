'use strict';

const { TimeCluster, ZCLDataTypes, ZCLDataType } = require('zigbee-clusters');

// UTCTime (0xE2): seconds since 2000-01-01 00:00 UTC as uint32. Missing in
// older versions of @athombv/data-types.
const UTC = ZCLDataTypes.UTC || new ZCLDataType(
  0xE2,
  'UTC',
  4,
  ZCLDataTypes.uint32.toBuffer,
  ZCLDataTypes.uint32.fromBuffer,
);

/**
 * Standard Time cluster (0x000A) with its attributes. zigbee-clusters 2.x
 * defines the cluster without attributes, so a bound Time cluster could not
 * answer read requests. Definitions as in zigbee-clusters 3.x.
 */
class SonoffTimeCluster extends TimeCluster {

  static get ATTRIBUTES() {
    return {
      ...super.ATTRIBUTES,
      time: { id: 0, type: UTC },
      timeStatus: { id: 1, type: ZCLDataTypes.map8('master', 'synchronized', 'masterZoneDst', 'superseding') },
      timeZone: { id: 2, type: ZCLDataTypes.int32 },
      dstStart: { id: 3, type: ZCLDataTypes.uint32 },
      dstEnd: { id: 4, type: ZCLDataTypes.uint32 },
      dstShift: { id: 5, type: ZCLDataTypes.int32 },
      standardTime: { id: 6, type: ZCLDataTypes.uint32 },
      localTime: { id: 7, type: ZCLDataTypes.uint32 },
      lastSetTime: { id: 8, type: UTC },
      validUntilTime: { id: 9, type: UTC },
    };
  }

}

module.exports = SonoffTimeCluster;
