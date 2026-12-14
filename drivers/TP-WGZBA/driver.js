'use strict';

const { ZigBeeDriver } = require('homey-zigbeedriver');

class TPWGZBADriver extends ZigBeeDriver {

  async onInit() {
    this.homey.flow.getConditionCard('tpwgzba_is_heating')
      .registerRunListener(async args => args.device.getCapabilityValue('tpwgzba_heating') === true);

    this.homey.flow.getConditionCard('tpwgzba_window_is_open')
      .registerRunListener(async args => args.device.getCapabilityValue('tpwgzba_window_open') === true);

    this.homey.flow.getActionCard('tpwgzba_set_radar')
      .registerRunListener(async args => {
        const values = {
          radar_detection: args.detection === 'on',
          radar_sensitivity: args.sensitivity,
          radar_do_not_disturb: args.do_not_disturb === 'on',
        };
        await args.device.writeConfig(values);
        await args.device.verifyConfig(values);
        args.device.syncSettings().catch(() => {});
        return true;
      });

    if (super.onInit) await super.onInit();
  }

}

module.exports = TPWGZBADriver;
