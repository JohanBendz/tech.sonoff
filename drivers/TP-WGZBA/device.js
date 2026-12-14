'use strict';

const { ZigBeeDevice } = require('homey-zigbeedriver');
const { Cluster, CLUSTER } = require('zigbee-clusters');
const SonoffSpecificCluster = require('../../lib/SonoffSpecificCluster');
const SonoffThermostatCluster = require('../../lib/SonoffThermostatCluster');
const SonoffTimeCluster = require('../../lib/SonoffTimeCluster');
const { ELEMENT, parseWindowNotification } = require('../../lib/SonoffZclTypes');
const { TimeServer } = require('../../lib/SonoffTimeServer');

Cluster.addCluster(SonoffSpecificCluster);
Cluster.addCluster(SonoffThermostatCluster);
Cluster.addCluster(SonoffTimeCluster);

const DRIVER_ID = 'TP-WGZBA';
const SETPOINT_POLL_INTERVAL_MS = 5 * 60 * 1000;
const HEATING_POLL_INTERVAL_MS = 60 * 1000;
const SETTINGS_SYNC_INTERVAL_MS = 30 * 60 * 1000;
const READ_TIMEOUT_MS = 8000;
const SETUP_DONE = 'tpwgzba_setup_done';

const CAPABILITY_HEATING = 'tpwgzba_heating';
const CAPABILITY_WINDOW = 'tpwgzba_window_open';
// Reads of the open-window state that may stay unanswered before the driver stops asking.
const WINDOW_READ_ATTEMPTS = 3;

// Device settings that map 1:1 to a value of writeConfig()/readConfig().
const DIRECT_SETTINGS = ['radar_detection', 'radar_sensitivity', 'radar_do_not_disturb', 'active_brightness', 'standby_brightness', 'open_window'];
const THRESHOLD_SETTINGS = ['hysteresis_low', 'hysteresis_high'];

const SENSITIVITY = { low: 0, medium: 1, high: 2 };
const BRIGHTNESS_RANGE = { min: 0, max: 8 };
// Heating start/stop thresholds relative to the target temperature (°C), as shipped.
const FACTORY_THRESHOLDS = { hysteresis_low: -2, hysteresis_high: 2 };
// Limits as published by zigbee-herdsman-converters for this device.
const HYSTERESIS_LOW = { min: -2.6, max: -0.2 };
const HYSTERESIS_HIGH = { min: 0, max: 2.6 };
const HYSTERESIS_STEP = 0.2;

// OTA identity of the TP-WGZBA (Zigbee OTA header fields).
const OTA_MANUFACTURER_CODE = 0x1286;
const OTA_IMAGE_TYPE = 0x200E;

const pad = value => String(value).padStart(2, '0');
const minutesToTime = minutes => `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
const sensitivityName = level => Object.keys(SENSITIVITY).find(name => SENSITIVITY[name] === level);
// Dropdown ids of the threshold settings: "-0.4", "0", "1.2"
const thresholdId = value => String(Math.round(value * 10) / 10);
// "22:07" -> "22:00", the nearest entry of the time dropdowns
const toQuarterHour = time => {
  const [hours, minutes] = time.split(':').map(Number);
  const total = (Math.round((hours * 60 + minutes) / 15) * 15) % 1440;
  return `${pad(Math.floor(total / 60))}:${pad(total % 60)}`;
};

/** OTA file version 0x00001005 -> "1.0.5" */
const versionString = fileVersion => `${(fileVersion >> 12) & 0xF}.${(fileVersion >> 8) & 0xF}.${fileVersion & 0xFF}`;

/** "1.0.5" -> 0x1005; null if the string is not a version of this form */
function parseVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version || '').trim());
  if (!match) return null;
  return (Number(match[1]) << 12) | (Number(match[2]) << 8) | Number(match[3]);
}

/** Zigbee date code "20261012" -> "2026-10-12" */
function formatDateCode(dateCode) {
  const match = /^(\d{4})(\d{2})(\d{2})/.exec(String(dateCode || ''));
  return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
}

function parseTime(value, key) {
  const match = /^([01][0-9]|2[0-3]):([0-5][0-9])$/.exec(String(value).trim());
  if (!match) throw new Error(`Invalid ${key}: expected HH:mm between 00:00 and 23:59`);
  return Number(match[1]) * 60 + Number(match[2]);
}

/** "HH:mm-HH:mm" -> [startMinutes, endMinutes] */
function parsePeriod(value, key) {
  const parts = String(value).split('-');
  if (parts.length !== 2) throw new Error(`Invalid ${key}: expected HH:mm-HH:mm`);
  return [parseTime(parts[0], `${key} start`), parseTime(parts[1], `${key} end`)];
}

function assertHysteresis(key, value, range) {
  const steps = (value - range.min) / HYSTERESIS_STEP;
  if (typeof value !== 'number' || value < range.min - 1e-9 || value > range.max + 1e-9 || Math.abs(steps - Math.round(steps)) > 1e-6) {
    throw new Error(`Invalid ${key}: expected ${range.min} to ${range.max} in steps of ${HYSTERESIS_STEP}`);
  }
}

/**
 * SONOFF Thermostat Core (TP-WGZBA), a wall thermostat with relay output.
 * Temperature and setpoint use the standard thermostat cluster (0x0201);
 * radar, display, heating thresholds and open-window detection the SONOFF
 * cluster 0xFC11. Attribute ids and types as in zigbee-herdsman-converters,
 * src/devices/sonoff.ts (device "TP-WGZBA").
 */
class TPWGZBADevice extends ZigBeeDevice {

  async onNodeInit({ zclNode }) {
    this.log('Initializing TP-WGZBA device');
    const thermostat = zclNode.endpoints[1].clusters[CLUSTER.THERMOSTAT.NAME];

    // The thermostat reads the current time from the coordinator (do-not-disturb
    // period, weekly schedule). Without an answer its clock is wrong.
    zclNode.endpoints[1].bind(CLUSTER.TIME.NAME, new TimeServer({
      getTimeZone: () => this.homey.clock.getTimezone(),
    }));

    for (const capability of [CAPABILITY_HEATING, CAPABILITY_WINDOW]) {
      if (!this.hasCapability(capability)) await this.addCapability(capability);
    }
    if (this.getCapabilityValue(CAPABILITY_WINDOW) === null) {
      await this.setCapabilityValue(CAPABILITY_WINDOW, false).catch(this.error);
    }

    // The thermostat reports when its open-window detection stops the heating
    // ("OP" on its display) and when it ends.
    this._windowReadsLeft = WINDOW_READ_ATTEMPTS;
    try {
      this._custom.on('attr.hvac_message_notification', value => {
        this._onWindowNotification(value, 'report').catch(err => this.error('window notification failed', err.message));
      });
    } catch (err) {
      this.error('Could not listen for open-window reports', err.message);
    }

    this.registerCapability('measure_temperature', CLUSTER.THERMOSTAT, {
      get: 'localTemperature',
      report: 'localTemperature',
      reportParser: value => Math.round(value / 10) / 10,
      getOpts: { getOnStart: true },
    });

    // The device does not report its setpoint, so it is polled.
    this.registerCapability('target_temperature', CLUSTER.THERMOSTAT, {
      get: 'occupiedHeatingSetpoint',
      report: 'occupiedHeatingSetpoint',
      reportParser: value => Math.round(value / 50) / 2,
      getOpts: { getOnStart: true, pollInterval: SETPOINT_POLL_INTERVAL_MS },
    });

    this.registerCapabilityListener('target_temperature', async value => {
      await thermostat.writeAttributes({ occupiedHeatingSetpoint: Math.round(value * 100) });
      // A new target can switch the heating on or off right away.
      this.homey.setTimeout(() => this._pollHeating().catch(() => {}), 5000);
    });

    if (this.getStoreValue(SETUP_DONE) !== true) {
      await this.configureAttributeReporting([{
        endpointId: 1,
        cluster: CLUSTER.THERMOSTAT,
        attributeName: 'localTemperature',
        minInterval: 30,
        maxInterval: 1800,
        minChange: 10,
      }]).catch(err => this.error('Could not configure temperature reporting', err));

      // Not awaited: pairing should not wait for (or fail on) these extra steps.
      this._setupNewDevice()
        .then(() => this.setStoreValue(SETUP_DONE, true))
        .catch(err => this.error('Setup of new thermostat failed', err));
    }

    // Heating state (relay) for the "Heating" sensor, Flows and Insights.
    this._heatingTimer = this.homey.setInterval(() => this._pollHeating().catch(() => {}), HEATING_POLL_INTERVAL_MS);
    this._syncTimer = this.homey.setInterval(() => this.syncSettings().catch(() => {}), SETTINGS_SYNC_INTERVAL_MS);
    this.homey.setTimeout(() => {
      this._pollHeating().catch(() => {});
      this.syncSettings().catch(err => this.error('Initial settings sync failed', err.message));
    }, 4000);
  }

  onDeleted() {
    this.log('TP-WGZBA device removed');
    this.homey.clearInterval(this._heatingTimer);
    this.homey.clearInterval(this._syncTimer);
    if (super.onDeleted) super.onDeleted();
  }

  /* ------------------------------------------------------------------ *
   * Heating and open-window state
   * ------------------------------------------------------------------ */

  async _pollHeating() {
    const cluster = this.zclNode.endpoints[1].clusters[CLUSTER.THERMOSTAT.NAME];
    const { runningState } = await cluster.readAttributes(['runningState'], { timeout: READ_TIMEOUT_MS });
    if (!runningState || typeof runningState.getBits !== 'function') return;
    const heating = runningState.getBits().includes('heat');
    if (this.getCapabilityValue(CAPABILITY_HEATING) !== heating) {
      await this.setCapabilityValue(CAPABILITY_HEATING, heating);
    }
    await this._pollWindow(heating).catch(err => this.error('open-window check failed', err.message));
  }

  /**
   * Open-window state. The thermostat reports it by itself; in addition the
   * state is read as long as the thermostat answers that read. A missed "window
   * closed" report is corrected once the thermostat heats again, which it
   * never does while its open-window stop is active.
   */
  async _pollWindow(heating) {
    if (this._windowReadsLeft > 0) {
      const values = await this._custom.readAttributes(['hvac_message_notification'], { timeout: READ_TIMEOUT_MS }).catch(() => ({}));
      if (parseWindowNotification(values.hvac_message_notification) === null) {
        this._windowReadsLeft -= 1;
        if (this._windowReadsLeft === 0) this.log('open-window state cannot be read; waiting for reports of the thermostat');
      } else {
        this._windowReadsLeft = WINDOW_READ_ATTEMPTS;
        await this._onWindowNotification(values.hvac_message_notification, 'read');
        return;
      }
    }
    if (heating && this.getCapabilityValue(CAPABILITY_WINDOW) === true) {
      this.log('heating again: open-window stop has ended');
      await this._setWindowOpen(false, 'heating');
    }
  }

  async _onWindowNotification(value, source) {
    const open = parseWindowNotification(value);
    if (source === 'report') this.log(`open-window report ${JSON.stringify(value)} -> ${open}`);
    if (open === null) return;
    await this._setWindowOpen(open, source);
  }

  async _setWindowOpen(open, source) {
    if (this.getCapabilityValue(CAPABILITY_WINDOW) === open) return;
    this.log(`open window detected: ${open} (${source})`);
    await this.setCapabilityValue(CAPABILITY_WINDOW, open);
  }

  /* ------------------------------------------------------------------ *
   * Device settings
   * ------------------------------------------------------------------ */

  /** Newest firmware shipped with this driver, from the app manifest. */
  _bundledFirmware() {
    const driver = ((this.homey.manifest && this.homey.manifest.drivers) || []).find(item => item.id === DRIVER_ID);
    const updates = (driver && driver.firmwareUpdates && driver.firmwareUpdates.updates) || [];
    let best = null;
    for (const update of updates) {
      for (const file of update.files || []) {
        if (file.manufacturerCode !== OTA_MANUFACTURER_CODE || file.imageType !== OTA_IMAGE_TYPE) continue;
        if (!best || file.fileVersion > best.fileVersion) best = { fileVersion: file.fileVersion, version: versionString(file.fileVersion) };
      }
    }
    return best;
  }

  /** Show the values stored in the thermostat in the device settings. */
  async syncSettings() {
    const config = await this.readConfig();
    const settings = {};
    for (const key of DIRECT_SETTINGS) if (config[key] !== undefined) settings[key] = config[key];
    for (const key of THRESHOLD_SETTINGS) if (typeof config[key] === 'number') settings[key] = thresholdId(config[key]);
    if (config.radar_do_not_disturb_period) {
      // The device settings offer quarter hours; other times are shown rounded.
      [settings.radar_dnd_start, settings.radar_dnd_end] = config.radar_do_not_disturb_period.split('-').map(toQuarterHour);
    }
    if (config.firmware) {
      const date = formatDateCode(config.firmware_date_code);
      settings.firmware_info = date ? `${config.firmware} (${date})` : config.firmware;
      const bundled = this._bundledFirmware();
      const installed = parseVersion(config.firmware);
      settings.firmware_update = bundled && installed !== null && installed < bundled.fileVersion
        ? this.homey.__('tpwgzba.firmware_available', { version: bundled.version })
        : this.homey.__('tpwgzba.firmware_current');
    }
    Object.assign(settings, this._summaries(config));
    if (Object.keys(settings).length) await this.setSettings(settings);
    return config;
  }

  /**
   * Read-only lines that show the current values in the device settings,
   * where Homey's app does not show what a dropdown is set to.
   */
  _summaries(config) {
    const text = (key, tokens) => this.homey.__(`tpwgzba.summary.${key}`, tokens);
    const summaries = {};

    if (typeof config.radar_detection === 'boolean' && config.radar_sensitivity) {
      const parts = [config.radar_detection ? text(`sensitivity_${config.radar_sensitivity}`) : text('radar_off')];
      if (config.radar_do_not_disturb && config.radar_do_not_disturb_period) {
        const [start, end] = config.radar_do_not_disturb_period.split('-');
        parts.push(text('dnd_on', { start, end }));
      } else {
        parts.push(text('dnd_off'));
      }
      summaries.radar_info = parts.join(' · ');
    }

    if (typeof config.hysteresis_low === 'number' && typeof config.hysteresis_high === 'number') {
      const comma = this.homey.i18n.getLanguage() === 'de';
      const degrees = value => {
        const number = Math.abs(value).toFixed(1);
        return `${value < 0 ? '−' : '+'}${comma ? number.replace('.', ',') : number}`;
      };
      summaries.hysteresis_info = text('thresholds', { low: degrees(config.hysteresis_low), high: degrees(config.hysteresis_high) });
      if (typeof config.open_window === 'boolean') {
        summaries.hysteresis_info += ` · ${text(config.open_window ? 'window_on' : 'window_off')}`;
      }
    }
    return summaries;
  }

  async onSettings({ newSettings, changedKeys }) {
    const values = {};
    for (const key of changedKeys) {
      if (DIRECT_SETTINGS.includes(key)) values[key] = newSettings[key];
      if (THRESHOLD_SETTINGS.includes(key)) values[key] = Number(newSettings[key]);
    }
    if (changedKeys.includes('radar_dnd_start') || changedKeys.includes('radar_dnd_end')) {
      values.radar_do_not_disturb_period = `${newSettings.radar_dnd_start}-${newSettings.radar_dnd_end}`;
    }

    if (Object.keys(values).length) {
      await this.writeConfig(values);
      await this.verifyConfig(values);
    }

    // Refresh the read-only summary lines once the new settings are stored.
    this.homey.setTimeout(() => {
      this.syncSettings().catch(err => this.error('Settings sync after saving failed', err.message));
    }, 1500);
  }

  /** The device decides: settings only count as saved if it reports them back. */
  async verifyConfig(values) {
    const current = await this.readConfig();
    const same = (a, b) => (typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) < 0.005 : a === b);
    const rejected = Object.keys(values).filter(key => !same(current[key], values[key]));
    if (rejected.length) throw new Error(this.homey.__('tpwgzba.not_applied', { keys: rejected.join(', ') }));
  }

  /**
   * Runs once after pairing. The factory heating thresholds (-2/+2 °C) let
   * the room heat 2 °C beyond the target; the user is told about it. Also
   * tells the user if a newer firmware is shipped with the app.
   */
  async _setupNewDevice() {
    const config = await this.readConfig();
    const name = this.getName();

    if (config.hysteresis_low === FACTORY_THRESHOLDS.hysteresis_low && config.hysteresis_high === FACTORY_THRESHOLDS.hysteresis_high) {
      await this.homey.notifications.createNotification({
        excerpt: this.homey.__('tpwgzba.notification_thresholds_factory', { name }),
      }).catch(this.error);
    }

    const bundled = this._bundledFirmware();
    const installed = parseVersion(config.firmware);
    if (bundled && installed !== null && installed < bundled.fileVersion) {
      await this.homey.notifications.createNotification({
        excerpt: this.homey.__('tpwgzba.notification_firmware_available', { name, installed: config.firmware, version: bundled.version }),
      }).catch(this.error);
    }
  }

  get _custom() {
    const cluster = this.zclNode && this.zclNode.endpoints[1] && this.zclNode.endpoints[1].clusters[SonoffSpecificCluster.NAME];
    if (!cluster) throw new Error('SONOFF cluster is not available on this device');
    return cluster;
  }

  /**
   * Read the radar/display/heating settings and the firmware version from
   * the device. Attributes the device does not answer are left out.
   */
  async readConfig() {
    const opts = { timeout: READ_TIMEOUT_MS };
    const [radar, control, basic] = await Promise.all([
      this._custom.readAttributes([
        'radar_enable', 'radar_sensitivity', 'radar_do_not_disturb', 'radar_do_not_disturb_period',
        'screen_working_brightness', 'screen_standby_brightness',
      ], opts).catch(err => { this.error('read radar settings failed', err.message); return {}; }),
      this._custom.readAttributes(['temperature_control_threshold', 'open_window'], opts)
        .catch(err => { this.error('read heating settings failed', err.message); return {}; }),
      this.zclNode.endpoints[1].clusters[CLUSTER.BASIC.NAME].readAttributes(['swBuildId', 'dateCode'], opts)
        .catch(err => { this.error('read firmware version failed', err.message); return {}; }),
    ]);

    const config = {};
    if (typeof radar.radar_enable === 'boolean') config.radar_detection = radar.radar_enable;
    if (sensitivityName(radar.radar_sensitivity)) config.radar_sensitivity = sensitivityName(radar.radar_sensitivity);
    if (typeof radar.radar_do_not_disturb === 'boolean') config.radar_do_not_disturb = radar.radar_do_not_disturb;
    const period = radar.radar_do_not_disturb_period;
    if (Array.isArray(period) && period.length === 2 && period.every(element => element.type === ELEMENT.UINT16 && element.value < 1440)) {
      config.radar_do_not_disturb_period = `${minutesToTime(period[0].value)}-${minutesToTime(period[1].value)}`;
    }
    if (typeof radar.screen_working_brightness === 'number') config.active_brightness = radar.screen_working_brightness;
    if (typeof radar.screen_standby_brightness === 'number') config.standby_brightness = radar.screen_standby_brightness;
    const threshold = control.temperature_control_threshold;
    if (Array.isArray(threshold) && threshold.length === 2 && threshold.every(element => element.type === ELEMENT.INT16)) {
      config.hysteresis_low = threshold[0].value / 100;
      config.hysteresis_high = threshold[1].value / 100;
    }
    if (typeof control.open_window === 'boolean') config.open_window = control.open_window;
    if (typeof basic.swBuildId === 'string') config.firmware = basic.swBuildId;
    if (typeof basic.dateCode === 'string') config.firmware_date_code = basic.dateCode;
    return config;
  }

  /**
   * Write settings to the device. Every value is validated before the first
   * write. Returns the keys that were written.
   */
  async writeConfig(values) {
    const attributes = {};

    for (const [key, value] of Object.entries(values)) {
      switch (key) {
        case 'radar_detection':
        case 'radar_do_not_disturb':
        case 'open_window':
          if (typeof value !== 'boolean') throw new Error(`Invalid ${key}: expected true or false`);
          attributes[{ radar_detection: 'radar_enable', radar_do_not_disturb: 'radar_do_not_disturb', open_window: 'open_window' }[key]] = value;
          break;
        case 'radar_sensitivity':
          if (!Object.prototype.hasOwnProperty.call(SENSITIVITY, value)) throw new Error(`Invalid ${key}`);
          attributes.radar_sensitivity = SENSITIVITY[value];
          break;
        case 'radar_do_not_disturb_period': {
          const [start, end] = parsePeriod(value, key);
          attributes.radar_do_not_disturb_period = [{ type: ELEMENT.UINT16, value: start }, { type: ELEMENT.UINT16, value: end }];
          break;
        }
        case 'active_brightness':
        case 'standby_brightness':
          if (!Number.isInteger(value) || value < BRIGHTNESS_RANGE.min || value > BRIGHTNESS_RANGE.max) {
            throw new Error(`Invalid ${key}: expected an integer between ${BRIGHTNESS_RANGE.min} and ${BRIGHTNESS_RANGE.max}`);
          }
          attributes[key === 'active_brightness' ? 'screen_working_brightness' : 'screen_standby_brightness'] = value;
          break;
        case 'hysteresis_low':
          assertHysteresis(key, value, HYSTERESIS_LOW);
          break;
        case 'hysteresis_high':
          assertHysteresis(key, value, HYSTERESIS_HIGH);
          break;
        default:
          throw new Error(`Unknown setting: ${key}`);
      }
    }

    // Both thresholds live in one struct, so the other one is kept as read from the device.
    if (values.hysteresis_low !== undefined || values.hysteresis_high !== undefined) {
      let { hysteresis_low: low, hysteresis_high: high } = values;
      if (low === undefined || high === undefined) {
        const current = await this.readConfig();
        if (typeof current.hysteresis_low !== 'number' || typeof current.hysteresis_high !== 'number') {
          throw new Error('Could not read the current thresholds from the device');
        }
        if (low === undefined) low = current.hysteresis_low;
        if (high === undefined) high = current.hysteresis_high;
      }
      attributes.temperature_control_threshold = [
        { type: ELEMENT.INT16, value: Math.round(low * 100) },
        { type: ELEMENT.INT16, value: Math.round(high * 100) },
      ];
    }

    // One attribute per frame keeps a rejected value from affecting the others.
    for (const [name, value] of Object.entries(attributes)) {
      this.log(`write ${name}=${JSON.stringify(value)}`);
      const response = await this._custom.writeAttributes({ [name]: value });
      const failed = ((response && response.attributes) || []).find(record => record.status && record.status !== 'SUCCESS');
      if (failed) throw new Error(`The thermostat rejected ${name} (${failed.status})`);
    }
    return Object.keys(values);
  }

}

module.exports = TPWGZBADevice;
