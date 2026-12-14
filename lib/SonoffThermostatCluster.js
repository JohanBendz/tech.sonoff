'use strict';

const { ThermostatCluster, ZCLDataTypes } = require('zigbee-clusters');

/**
 * Standard thermostat cluster (0x0201) plus the standard attribute
 * ThermostatRunningState (0x0029), which zigbee-clusters does not define.
 * Bit 0 = heating. A superset of ThermostatCluster, so registering it does
 * not change anything for other thermostat drivers.
 */
class SonoffThermostatCluster extends ThermostatCluster {

  static get ATTRIBUTES() {
    return {
      ...super.ATTRIBUTES,
      runningState: {
        id: 0x0029,
        type: ZCLDataTypes.map16('heat', 'cool', 'fan', 'heatStage2', 'coolStage2', 'fanStage2', 'fanStage3'),
      },
    };
  }

}

module.exports = SonoffThermostatCluster;
